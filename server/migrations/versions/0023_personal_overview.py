
"""Store versioned Personal Overview jobs and reference their eligible session jobs."""

from alembic import op

revision = "0023_personal_overview"
down_revision = "0022_emergency_review"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.overview_jobs (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts (id) ON DELETE CASCADE,
            input_revision text NOT NULL,
            scope jsonb NOT NULL,
            state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','ready','failed')),
            generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
            attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
            lease_until timestamptz,
            result jsonb,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (id, driver_id),
            UNIQUE (driver_id, input_revision),
            CHECK ((state = 'processing') = (lease_until IS NOT NULL)),
            CHECK ((state = 'ready') = (result IS NOT NULL))
        );
        CREATE INDEX overview_queue ON rafiq_fixture.overview_jobs (updated_at, id)
            WHERE state IN ('queued','processing');
        CREATE TABLE rafiq_fixture.overview_sources (
            overview_id uuid NOT NULL,
            driver_id uuid NOT NULL,
            source_id uuid NOT NULL,
            position integer NOT NULL,
            local_day date NOT NULL,
            PRIMARY KEY (overview_id, position),
            UNIQUE (overview_id, source_id),
            FOREIGN KEY (overview_id, driver_id)
                REFERENCES rafiq_fixture.overview_jobs (id, driver_id) ON DELETE CASCADE,
            FOREIGN KEY (source_id, driver_id)
                REFERENCES rafiq_fixture.session_analysis_jobs (id, driver_id) ON DELETE CASCADE
        );
        CREATE INDEX overview_source_job ON rafiq_fixture.overview_sources (source_id);
        ALTER TABLE rafiq_fixture.overview_jobs ENABLE ROW LEVEL SECURITY;
        ALTER TABLE rafiq_fixture.overview_sources ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_overview_jobs ON rafiq_fixture.overview_jobs TO rafiq_api
            USING (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)))
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        CREATE POLICY own_overview_sources ON rafiq_fixture.overview_sources TO rafiq_api
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        GRANT SELECT (id, driver_id, input_revision, state, result),
              INSERT (id, driver_id, input_revision, scope), UPDATE (state, attempts, updated_at)
            ON rafiq_fixture.overview_jobs TO rafiq_api;
        GRANT INSERT ON rafiq_fixture.overview_sources TO rafiq_api;
    """)
    op.execute("""
        CREATE FUNCTION rafiq_fixture.claim_overview()
        RETURNS TABLE (job_id uuid, holder bigint)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;
            WITH expired AS (
                SELECT id FROM rafiq_fixture.overview_jobs
                WHERE state = 'processing' AND attempts = 3 AND lease_until <= clock_timestamp()
                ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.overview_jobs j SET state = 'failed', lease_until = NULL
            FROM expired WHERE j.id = expired.id;

            RETURN QUERY
            WITH candidate AS (
                SELECT id FROM rafiq_fixture.overview_jobs
                WHERE attempts < 3 AND (state = 'queued' OR
                    (state = 'processing' AND lease_until <= clock_timestamp()))
                ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.overview_jobs j
            SET state = 'processing', generation = j.generation + 1, attempts = j.attempts + 1,
                lease_until = clock_timestamp() + interval '30 seconds', updated_at = clock_timestamp()
            FROM candidate WHERE j.id = candidate.id
            RETURNING j.id, j.generation;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.overview_eligible(job_ref uuid)
        RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        DECLARE
            source record;
            has_sources boolean := false;
        BEGIN
            FOR source IN
                SELECT source_id FROM rafiq_fixture.overview_sources
                WHERE overview_id = job_ref ORDER BY source_id
            LOOP
                has_sources := true;
                IF NOT rafiq_fixture.session_analysis_eligible(source.source_id) THEN
                    RETURN false;
                END IF;
            END LOOP;
            RETURN has_sources;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.read_overview(job_ref uuid, holder bigint)
        RETURNS TABLE (overview_revision text, overview_scope jsonb, local_day date,
                       snapshot jsonb, input_revision text, scope jsonb)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open()
                OR NOT rafiq_fixture.overview_eligible(job_ref) THEN
                RETURN;
            END IF;
            RETURN QUERY
            SELECT o.input_revision, o.scope, os.local_day, s.snapshot, s.input_revision, s.scope
            FROM rafiq_fixture.overview_jobs o
            JOIN rafiq_fixture.overview_sources os ON os.overview_id = o.id AND os.driver_id = o.driver_id
            JOIN rafiq_fixture.session_analysis_jobs s ON s.id = os.source_id AND s.driver_id = os.driver_id
            WHERE o.id = job_ref AND o.generation = holder AND o.state = 'processing'
                AND o.lease_until > clock_timestamp() AND s.state = 'ready'
            ORDER BY os.position;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.finish_overview(job_ref uuid, holder bigint, payload jsonb, retryable boolean)
        RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        DECLARE outcome text;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN NULL;
            END IF;
            IF NOT rafiq_fixture.overview_eligible(job_ref) THEN
                payload := NULL;
                retryable := false;
            END IF;
            UPDATE rafiq_fixture.overview_jobs j
            SET state = CASE WHEN payload IS NOT NULL THEN 'ready'
                             WHEN retryable AND j.attempts < 3 THEN 'queued'
                             ELSE 'failed' END,
                result = payload, lease_until = NULL, updated_at = clock_timestamp()
            WHERE j.id = job_ref AND j.generation = holder AND j.state = 'processing'
                AND j.lease_until > clock_timestamp()
            RETURNING j.state INTO outcome;
            RETURN outcome;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.withdraw_session_overviews()
        RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            DELETE FROM rafiq_fixture.overview_jobs o
            USING rafiq_fixture.overview_sources os, rafiq_fixture.session_analysis_jobs s
            WHERE o.id = os.overview_id AND os.source_id = s.id
                AND s.session_id = OLD.id AND s.driver_id = OLD.driver_id;
            RETURN OLD;
        END
        $$;

        CREATE TRIGGER withdraw_deleted_session_overviews BEFORE DELETE ON rafiq_fixture.sessions
            FOR EACH ROW EXECUTE FUNCTION rafiq_fixture.withdraw_session_overviews();
        CREATE TRIGGER withdraw_tombstoned_session_overviews AFTER UPDATE OF deleted_at ON rafiq_fixture.sessions
            FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
            EXECUTE FUNCTION rafiq_fixture.withdraw_session_overviews();

        REVOKE ALL ON FUNCTION rafiq_fixture.claim_overview(), rafiq_fixture.overview_eligible(uuid),
            rafiq_fixture.read_overview(uuid, bigint), rafiq_fixture.finish_overview(uuid, bigint, jsonb, boolean),
            rafiq_fixture.withdraw_session_overviews() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.claim_overview(), rafiq_fixture.read_overview(uuid, bigint),
            rafiq_fixture.finish_overview(uuid, bigint, jsonb, boolean) TO rafiq_worker;
    """)


def downgrade():
    op.execute("""
        DROP TRIGGER withdraw_tombstoned_session_overviews ON rafiq_fixture.sessions;
        DROP TRIGGER withdraw_deleted_session_overviews ON rafiq_fixture.sessions;
        DROP FUNCTION rafiq_fixture.withdraw_session_overviews();
        DROP FUNCTION rafiq_fixture.finish_overview(uuid, bigint, jsonb, boolean);
        DROP FUNCTION rafiq_fixture.read_overview(uuid, bigint);
        DROP FUNCTION rafiq_fixture.overview_eligible(uuid);
        DROP FUNCTION rafiq_fixture.claim_overview();
        DROP TABLE rafiq_fixture.overview_sources;
        DROP TABLE rafiq_fixture.overview_jobs;
    """)
