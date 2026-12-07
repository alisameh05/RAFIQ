"""Persist private fixture analytics requests and fence worker publication."""

from alembic import op

revision = "0020_session_analytics"
down_revision = "0019_resend_alert"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.session_analysis_jobs (
            id uuid PRIMARY KEY,
            session_id uuid NOT NULL,
            driver_id uuid NOT NULL,
            source_finalization text NOT NULL,
            input_revision text NOT NULL,
            authority_revision bigint NOT NULL,
            request_version integer NOT NULL DEFAULT 1 CHECK (request_version = 1),
            method_version text NOT NULL CHECK (method_version = 'session-summary-v1'),
            scope jsonb NOT NULL,
            snapshot jsonb NOT NULL,
            state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','processing','ready','failed')),
            generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 3),
            lease_until timestamptz,
            reason text CHECK (reason IN ('attempts_exhausted','invalid_output','runtime_failure',
                                          'runtime_timeout','source_unavailable')),
            result jsonb,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (id, driver_id),
            UNIQUE (session_id, input_revision, authority_revision),
            FOREIGN KEY (session_id, driver_id) REFERENCES rafiq_fixture.sessions(id, driver_id) ON DELETE CASCADE,
            CHECK ((state = 'processing') = (lease_until IS NOT NULL)),
            CHECK ((state = 'ready') = (result IS NOT NULL))
        );
        CREATE INDEX session_analysis_queue ON rafiq_fixture.session_analysis_jobs(updated_at, id)
            WHERE state IN ('queued', 'processing');
        CREATE TABLE rafiq_fixture.session_analysis_requests (
            driver_id uuid NOT NULL,
            request_key uuid NOT NULL,
            job_id uuid NOT NULL,
            PRIMARY KEY (driver_id, request_key),
            FOREIGN KEY (job_id, driver_id)
                REFERENCES rafiq_fixture.session_analysis_jobs(id, driver_id) ON DELETE CASCADE
        );
        ALTER TABLE rafiq_fixture.session_analysis_jobs ENABLE ROW LEVEL SECURITY;
        ALTER TABLE rafiq_fixture.session_analysis_requests ENABLE ROW LEVEL SECURITY;
        CREATE POLICY owned_analysis_jobs ON rafiq_fixture.session_analysis_jobs TO rafiq_api
            USING (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)))
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        CREATE POLICY owned_analysis_requests ON rafiq_fixture.session_analysis_requests TO rafiq_api
            USING (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)))
            WITH CHECK (driver_id IN (SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true)));
        GRANT SELECT (id, session_id, driver_id, input_revision, authority_revision, source_finalization,
                      state, reason, result, updated_at),
              INSERT (id, session_id, driver_id, input_revision, authority_revision, source_finalization,
                      method_version, scope, snapshot)
            ON rafiq_fixture.session_analysis_jobs TO rafiq_api;
        GRANT SELECT, INSERT ON rafiq_fixture.session_analysis_requests TO rafiq_api;
    """)
    op.execute("""
        CREATE FUNCTION rafiq_fixture.session_analysis_recovery_open()
        RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        BEGIN
            PERFORM pg_advisory_xact_lock_shared(8427150002); -- DAT-03 recovery gate
            RETURN EXISTS (SELECT 1 FROM rafiq_fixture.lifecycle_recovery WHERE singleton AND NOT closed);
        END
        $$;

        CREATE FUNCTION rafiq_fixture.claim_session_analysis()
        RETURNS TABLE (job_id uuid, lease_generation integer, lease_until timestamptz)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;
            WITH expired AS (
                SELECT j.id FROM rafiq_fixture.session_analysis_jobs j
                WHERE j.state = 'processing' AND j.generation = 3 AND j.lease_until <= clock_timestamp()
                ORDER BY j.updated_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.session_analysis_jobs j
            SET state = 'failed', lease_until = NULL, reason = 'attempts_exhausted',
                updated_at = clock_timestamp()
            FROM expired WHERE j.id = expired.id;

            RETURN QUERY
            WITH candidate AS (
                SELECT j.id FROM rafiq_fixture.session_analysis_jobs j
                WHERE j.generation < 3 AND (j.state = 'queued' OR
                    (j.state = 'processing' AND j.lease_until <= clock_timestamp()))
                ORDER BY j.updated_at, j.id LIMIT 1 FOR UPDATE SKIP LOCKED
            )
            UPDATE rafiq_fixture.session_analysis_jobs j
            SET state = 'processing', generation = j.generation + 1, reason = NULL,
                lease_until = clock_timestamp() + interval '30 seconds', updated_at = clock_timestamp()
            FROM candidate WHERE j.id = candidate.id
            RETURNING j.id, j.generation, j.lease_until;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.session_analysis_eligible(job_ref uuid)
        RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        DECLARE
            job rafiq_fixture.session_analysis_jobs%ROWTYPE;
            subject text;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN false;
            END IF;
            SELECT * INTO job FROM rafiq_fixture.session_analysis_jobs WHERE id = job_ref;
            IF NOT FOUND THEN
                RETURN false;
            END IF;
            SELECT clerk_subject INTO subject FROM rafiq_fixture.driver_accounts WHERE id = job.driver_id;
            IF NOT FOUND THEN
                RETURN false;
            END IF;
            PERFORM pg_advisory_xact_lock_shared(hashtextextended(subject, 6140)); -- account lifecycle
            PERFORM pg_advisory_xact_lock_shared(27001); -- controlled-use publication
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
                    AND s.state = 'ended' AND s.finalization_fingerprint = job.source_finalization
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

        CREATE FUNCTION rafiq_fixture.read_session_analysis(job_ref uuid, holder integer)
        RETURNS TABLE (snapshot jsonb, input_revision text, scope jsonb, method_version text)
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF rafiq_fixture.session_analysis_eligible(job_ref) THEN
                RETURN QUERY SELECT j.snapshot, j.input_revision, j.scope, j.method_version
                FROM rafiq_fixture.session_analysis_jobs j WHERE j.id = job_ref AND j.generation = holder
                    AND j.state = 'processing' AND j.lease_until > clock_timestamp();
            END IF;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.finish_session_analysis(
            job_ref uuid, holder integer, payload jsonb, failure text, retryable boolean
        ) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        DECLARE outcome text;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN NULL;
            END IF;
            IF NOT rafiq_fixture.session_analysis_eligible(job_ref) THEN
                payload := NULL;
                failure := 'source_unavailable';
                retryable := false;
            ELSIF failure = 'source_unavailable' THEN
                -- If reads reopened after the worker attempted to load input,
                -- leave the lease for recovery instead of terminalizing the job.
                RETURN NULL;
            END IF;
            UPDATE rafiq_fixture.session_analysis_jobs j
            SET state = CASE WHEN payload IS NOT NULL THEN 'ready'
                             WHEN retryable AND j.generation < 3 THEN 'queued'
                             ELSE 'failed' END,
                result = payload, reason = failure, lease_until = NULL, updated_at = clock_timestamp()
            WHERE j.id = job_ref AND j.generation = holder AND j.state = 'processing'
                AND j.lease_until > clock_timestamp()
            RETURNING j.state INTO outcome;
            RETURN outcome;
        END
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.session_analysis_recovery_open() FROM PUBLIC;
        REVOKE ALL ON FUNCTION rafiq_fixture.session_analysis_eligible(uuid) FROM PUBLIC;
        REVOKE ALL ON FUNCTION rafiq_fixture.claim_session_analysis() FROM PUBLIC;
        REVOKE ALL ON FUNCTION rafiq_fixture.read_session_analysis(uuid, integer) FROM PUBLIC;
        REVOKE ALL ON FUNCTION rafiq_fixture.finish_session_analysis(uuid, integer, jsonb, text, boolean) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.claim_session_analysis(),
            rafiq_fixture.read_session_analysis(uuid, integer),
            rafiq_fixture.finish_session_analysis(uuid, integer, jsonb, text, boolean) TO rafiq_worker;
    """)


def downgrade():
    op.execute("""
        DROP FUNCTION rafiq_fixture.finish_session_analysis(uuid, integer, jsonb, text, boolean);
        DROP FUNCTION rafiq_fixture.read_session_analysis(uuid, integer);
        DROP FUNCTION rafiq_fixture.session_analysis_eligible(uuid);
        DROP FUNCTION rafiq_fixture.claim_session_analysis();
        DROP FUNCTION IF EXISTS rafiq_fixture.session_analysis_recovery_open();
        DROP TABLE rafiq_fixture.session_analysis_requests;
        DROP TABLE rafiq_fixture.session_analysis_jobs;
    """)
