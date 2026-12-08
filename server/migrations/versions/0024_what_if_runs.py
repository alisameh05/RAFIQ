"""Durable private What-If jobs with independently fenced replay publication."""

from alembic import op

revision = "0024_what_if_runs"
down_revision = "0023_personal_overview"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.what_if_runs (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL,
            session_id uuid NOT NULL,
            source_finalization text NOT NULL,
            authority_revision bigint NOT NULL,
            input_revision text NOT NULL,
            input jsonb NOT NULL,
            snapshot text NOT NULL,
            state text NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued','processing','ready','retryable','invalid','unavailable')),
            generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
            crashes integer NOT NULL DEFAULT 0 CHECK (crashes BETWEEN 0 AND 3),
            lease_until timestamptz,
            result jsonb,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (id, driver_id),
            UNIQUE (driver_id, authority_revision, input_revision),
            FOREIGN KEY (session_id, driver_id) REFERENCES rafiq_fixture.sessions (id, driver_id) ON DELETE CASCADE,
            CHECK ((state = 'processing') = (lease_until IS NOT NULL)),
            CHECK ((state = 'ready') = (result IS NOT NULL))
        );
        CREATE INDEX what_if_queue ON rafiq_fixture.what_if_runs (updated_at, id)
            WHERE state IN ('queued','processing');
        CREATE INDEX what_if_history ON rafiq_fixture.what_if_runs (driver_id, authority_revision, created_at DESC, id DESC);
        CREATE INDEX what_if_source ON rafiq_fixture.what_if_runs (session_id, driver_id);
        CREATE TABLE rafiq_fixture.what_if_requests (
            driver_id uuid NOT NULL,
            request_key uuid NOT NULL,
            run_id uuid NOT NULL,
            PRIMARY KEY (driver_id, request_key),
            FOREIGN KEY (run_id, driver_id)
                REFERENCES rafiq_fixture.what_if_runs (id, driver_id) ON DELETE CASCADE
        );
        ALTER TABLE rafiq_fixture.what_if_runs ENABLE ROW LEVEL SECURITY;
        ALTER TABLE rafiq_fixture.what_if_requests ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_what_if_runs ON rafiq_fixture.what_if_runs TO rafiq_api
            USING (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)))
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        CREATE POLICY own_what_if_requests ON rafiq_fixture.what_if_requests TO rafiq_api
            USING (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)))
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        GRANT SELECT (id, driver_id, session_id, source_finalization, authority_revision, input_revision,
                      input, state, result, created_at, updated_at),
              INSERT (id, driver_id, session_id, source_finalization, authority_revision, input_revision, input, snapshot),
              UPDATE (state, crashes, updated_at)
            ON rafiq_fixture.what_if_runs TO rafiq_api;
        GRANT SELECT, INSERT ON rafiq_fixture.what_if_requests TO rafiq_api;

        CREATE FUNCTION rafiq_fixture.claim_what_if()
        RETURNS TABLE (job_id uuid, holder bigint, expires timestamptz)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;
            WITH expired AS (
                SELECT j.id FROM rafiq_fixture.what_if_runs j
                WHERE j.state = 'processing' AND j.crashes = 3 AND j.lease_until <= clock_timestamp()
                ORDER BY j.updated_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.what_if_runs j SET state = 'retryable', lease_until = NULL,
                updated_at = clock_timestamp() FROM expired WHERE j.id = expired.id;

            RETURN QUERY
            WITH candidate AS (
                SELECT j.id FROM rafiq_fixture.what_if_runs j
                WHERE j.state = 'queued' OR
                    (j.state = 'processing' AND j.crashes < 3 AND j.lease_until <= clock_timestamp())
                ORDER BY j.updated_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.what_if_runs j SET state = 'processing', generation = j.generation + 1,
                crashes = j.crashes + CASE WHEN j.state = 'processing' THEN 1 ELSE 0 END,
                lease_until = clock_timestamp() + interval '30 seconds', updated_at = clock_timestamp()
            FROM candidate WHERE j.id = candidate.id RETURNING j.id, j.generation, j.lease_until;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.what_if_eligible(run_ref uuid)
        RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        DECLARE
            job rafiq_fixture.what_if_runs%ROWTYPE;
            subject text;
        BEGIN
            SELECT * INTO job FROM rafiq_fixture.what_if_runs WHERE id = run_ref;
            IF NOT FOUND THEN RETURN false; END IF;
            SELECT clerk_subject INTO subject FROM rafiq_fixture.driver_accounts WHERE id = job.driver_id;
            IF NOT FOUND THEN RETURN false; END IF;
            PERFORM pg_advisory_xact_lock_shared(hashtextextended(subject, 6140));
            PERFORM pg_advisory_xact_lock_shared(27001);
            PERFORM id FROM rafiq_fixture.driver_accounts WHERE id = job.driver_id FOR SHARE;
            PERFORM id FROM rafiq_fixture.sessions WHERE id = job.session_id AND driver_id = job.driver_id FOR SHARE;
            RETURN EXISTS (
                SELECT 1 FROM rafiq_fixture.sessions s
                JOIN rafiq_fixture.driver_accounts a ON a.id = s.driver_id
                JOIN rafiq_fixture.controlled_use_publication p ON p.singleton AND p.version = a.accepted_version
                LEFT JOIN rafiq_fixture.driver_identity_lifecycle l ON l.clerk_subject = a.clerk_subject
                WHERE s.id = job.session_id AND a.id = job.driver_id AND NOT a.restricted
                    AND coalesce(l.state, 'active') = 'active'
                    AND coalesce(l.restriction_revision, 0) = job.authority_revision
                    AND s.state = 'ended' AND s.finalization_kind = 'normal'
                    AND s.finalization_fingerprint = job.source_finalization
                    AND s.deleted_at IS NULL AND s.ended_at + interval '2160 hours' > clock_timestamp()
                    AND NOT EXISTS (
                        SELECT 1 FROM rafiq_fixture.lifecycle_events e
                        WHERE e.owner_id = a.id AND (
                            (e.kind = 'account' AND e.reason = 'deleted') OR
                            (e.kind = 'session_expiry' AND e.reference = s.id::text
                             AND e.effective_at <= clock_timestamp())
                        )
                    )
            );
        END
        $$;

        CREATE FUNCTION rafiq_fixture.read_what_if(run_ref uuid, holder bigint)
        RETURNS TABLE (input jsonb, input_revision text, snapshot text)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF rafiq_fixture.session_analysis_recovery_open() AND rafiq_fixture.what_if_eligible(run_ref) THEN
                RETURN QUERY SELECT j.input, j.input_revision, j.snapshot
                FROM rafiq_fixture.what_if_runs j WHERE j.id = run_ref AND j.generation = holder
                    AND j.state = 'processing' AND j.lease_until > clock_timestamp();
            END IF;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.finish_what_if(run_ref uuid, holder bigint, outcome text, payload jsonb)
        RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        DECLARE committed text;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN RETURN NULL; END IF;
            IF NOT rafiq_fixture.what_if_eligible(run_ref) THEN
                outcome := 'unavailable';
                payload := NULL;
            ELSIF outcome = 'unavailable' THEN
                RETURN NULL; -- Input access may have been temporarily blocked by recovery.
            END IF;
            IF outcome NOT IN ('ready', 'unavailable', 'retryable', 'invalid') THEN RETURN NULL; END IF;
            UPDATE rafiq_fixture.what_if_runs j
            SET state = outcome, result = payload, lease_until = NULL, updated_at = clock_timestamp()
            WHERE j.id = run_ref AND j.generation = holder AND j.state = 'processing'
                AND j.lease_until > clock_timestamp()
            RETURNING j.state INTO committed;
            RETURN committed;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.withdraw_what_if()
        RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            DELETE FROM rafiq_fixture.what_if_runs WHERE session_id = NEW.id AND driver_id = NEW.driver_id;
            RETURN NEW;
        END
        $$;
        CREATE TRIGGER withdraw_tombstoned_what_if AFTER UPDATE OF deleted_at ON rafiq_fixture.sessions
            FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
            EXECUTE FUNCTION rafiq_fixture.withdraw_what_if();

        REVOKE ALL ON FUNCTION rafiq_fixture.claim_what_if(), rafiq_fixture.what_if_eligible(uuid),
            rafiq_fixture.read_what_if(uuid, bigint), rafiq_fixture.finish_what_if(uuid, bigint, text, jsonb),
            rafiq_fixture.withdraw_what_if() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.claim_what_if(), rafiq_fixture.read_what_if(uuid, bigint),
            rafiq_fixture.finish_what_if(uuid, bigint, text, jsonb) TO rafiq_worker;
    """)


def downgrade():
    op.execute("""
        DROP TRIGGER withdraw_tombstoned_what_if ON rafiq_fixture.sessions;
        DROP FUNCTION rafiq_fixture.withdraw_what_if();
        DROP FUNCTION rafiq_fixture.finish_what_if(uuid, bigint, text, jsonb);
        DROP FUNCTION rafiq_fixture.read_what_if(uuid, bigint);
        DROP FUNCTION rafiq_fixture.what_if_eligible(uuid);
        DROP FUNCTION rafiq_fixture.claim_what_if();
        DROP TABLE rafiq_fixture.what_if_requests;
        DROP TABLE rafiq_fixture.what_if_runs;
    """)
