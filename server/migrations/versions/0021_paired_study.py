"""Store owner-scoped local study requests and fence publication by lease and authority."""

from alembic import op

revision = "0021_paired_study"
down_revision = "0020_session_analytics"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.paired_study_jobs (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            request_key uuid NOT NULL,
            authority_revision bigint NOT NULL,
            accepted jsonb NOT NULL,
            input_revision text NOT NULL CHECK (input_revision ~ '^[a-f0-9]{64}$'),
            state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','ready','failed')),
            generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 6),
            attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
            retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 1),
            lease_until timestamptz,
            reason text CHECK (reason IN ('runtime_error','invalid_result','source_unavailable','lease_expired')),
            result jsonb,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (driver_id, request_key),
            CHECK ((state = 'processing') = (lease_until IS NOT NULL)),
            CHECK ((state = 'ready') = (result IS NOT NULL)),
            CHECK ((state = 'failed') = (reason IS NOT NULL))
        );
        CREATE INDEX paired_study_queue ON rafiq_fixture.paired_study_jobs(created_at, id)
            WHERE state IN ('queued','processing');
        CREATE INDEX paired_study_history ON rafiq_fixture.paired_study_jobs
            (driver_id, authority_revision, created_at DESC, id DESC);
        ALTER TABLE rafiq_fixture.paired_study_jobs ENABLE ROW LEVEL SECURITY;
        CREATE POLICY owned_paired_studies ON rafiq_fixture.paired_study_jobs TO rafiq_api
            USING (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)))
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        GRANT SELECT (id, driver_id, request_key, authority_revision, accepted, input_revision,
                      state, reason, result, attempts, retry_count, created_at, updated_at),
              INSERT (id, driver_id, request_key, authority_revision, accepted, input_revision)
            ON rafiq_fixture.paired_study_jobs TO rafiq_api;
    """)
    op.execute("""
        CREATE FUNCTION rafiq_fixture.claim_paired_study()
        RETURNS TABLE (job_id uuid, lease_generation integer)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;
            WITH expired AS (
                SELECT j.id FROM rafiq_fixture.paired_study_jobs j
                WHERE j.state = 'processing' AND j.attempts = 3 AND j.lease_until <= clock_timestamp()
                ORDER BY j.created_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.paired_study_jobs j
            SET state = 'failed', lease_until = NULL, reason = 'lease_expired', updated_at = clock_timestamp()
            FROM expired WHERE j.id = expired.id;

            RETURN QUERY
            WITH candidate AS (
                SELECT j.id FROM rafiq_fixture.paired_study_jobs j
                WHERE j.attempts < 3 AND (j.state = 'queued' OR
                    (j.state = 'processing' AND j.lease_until <= clock_timestamp()))
                ORDER BY j.created_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.paired_study_jobs j
            SET state = 'processing', generation = j.generation + 1, attempts = j.attempts + 1,
                lease_until = clock_timestamp() + interval '30 seconds', updated_at = clock_timestamp()
            FROM candidate WHERE j.id = candidate.id
            RETURNING j.id, j.generation;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.paired_study_eligible(job_ref uuid)
        RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        DECLARE
            job rafiq_fixture.paired_study_jobs%ROWTYPE;
            subject text;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN false;
            END IF;
            SELECT * INTO job FROM rafiq_fixture.paired_study_jobs WHERE id = job_ref;
            IF NOT FOUND THEN
                RETURN false;
            END IF;
            SELECT clerk_subject INTO subject FROM rafiq_fixture.driver_accounts WHERE id = job.driver_id;
            IF NOT FOUND THEN
                RETURN false;
            END IF;
            PERFORM pg_advisory_xact_lock_shared(hashtextextended(subject, 6140)); -- account lifecycle
            PERFORM pg_advisory_xact_lock_shared(27001); -- controlled-use publication
            RETURN EXISTS (
                SELECT 1 FROM rafiq_fixture.driver_accounts a
                JOIN rafiq_fixture.controlled_use_publication p ON p.singleton AND p.version = a.accepted_version
                LEFT JOIN rafiq_fixture.driver_identity_lifecycle l ON l.clerk_subject = a.clerk_subject
                WHERE a.id = job.driver_id AND NOT a.restricted
                    AND coalesce(l.state, 'active') = 'active'
                    AND coalesce(l.restriction_revision, 0) = job.authority_revision
                    AND NOT EXISTS (
                        SELECT 1 FROM rafiq_fixture.lifecycle_events e
                        WHERE e.kind = 'account' AND e.reason = 'deleted' AND e.owner_id = a.id
                    )
            );
        END
        $$;

        CREATE FUNCTION rafiq_fixture.read_paired_study(job_ref uuid, holder integer)
        RETURNS TABLE (accepted jsonb, input_revision text)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF rafiq_fixture.paired_study_eligible(job_ref) THEN
                RETURN QUERY SELECT j.accepted, j.input_revision
                FROM rafiq_fixture.paired_study_jobs j WHERE j.id = job_ref AND j.generation = holder
                    AND j.state = 'processing' AND j.lease_until > clock_timestamp();
            END IF;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.finish_paired_study(job_ref uuid, holder integer, payload jsonb, failure text)
        RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        DECLARE
            outcome text;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN NULL;
            END IF;
            IF NOT rafiq_fixture.paired_study_eligible(job_ref) THEN
                payload := NULL;
                failure := 'source_unavailable';
            ELSIF failure = 'claim_unavailable' THEN
                -- If recovery reopened after the read, leave the existing lease for reclamation.
                RETURN NULL;
            END IF;
            UPDATE rafiq_fixture.paired_study_jobs j
            SET state = CASE WHEN payload IS NOT NULL THEN 'ready' ELSE 'failed' END,
                result = payload, reason = failure, lease_until = NULL, updated_at = clock_timestamp()
            WHERE j.id = job_ref AND j.generation = holder AND j.state = 'processing'
                AND j.lease_until > clock_timestamp()
            RETURNING j.state INTO outcome;
            RETURN outcome;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.retry_paired_study(job_ref uuid, authority bigint)
        RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN false;
            END IF;
            UPDATE rafiq_fixture.paired_study_jobs j
            SET state = 'queued', reason = NULL, updated_at = clock_timestamp(),
                attempts = 0, retry_count = j.retry_count + 1
            FROM rafiq_fixture.driver_accounts a
            WHERE j.id = job_ref AND a.id = j.driver_id
                AND a.clerk_subject = current_setting('rafiq.driver_subject', true)
                AND j.authority_revision = authority AND j.retry_count = 0
                AND j.state = 'failed' AND j.reason IN ('runtime_error','lease_expired');
            RETURN FOUND;
        END
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.claim_paired_study(),
            rafiq_fixture.paired_study_eligible(uuid), rafiq_fixture.read_paired_study(uuid, integer),
            rafiq_fixture.finish_paired_study(uuid, integer, jsonb, text),
            rafiq_fixture.retry_paired_study(uuid, bigint) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.claim_paired_study(), rafiq_fixture.read_paired_study(uuid, integer),
            rafiq_fixture.finish_paired_study(uuid, integer, jsonb, text) TO rafiq_worker;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.retry_paired_study(uuid, bigint) TO rafiq_api;
    """)


def downgrade():
    op.execute("""
        DROP FUNCTION rafiq_fixture.retry_paired_study(uuid, bigint);
        DROP FUNCTION rafiq_fixture.finish_paired_study(uuid, integer, jsonb, text);
        DROP FUNCTION rafiq_fixture.read_paired_study(uuid, integer);
        DROP FUNCTION rafiq_fixture.paired_study_eligible(uuid);
        DROP FUNCTION rafiq_fixture.claim_paired_study();
        DROP TABLE rafiq_fixture.paired_study_jobs;
    """)
