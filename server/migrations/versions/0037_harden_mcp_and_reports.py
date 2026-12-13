"""Harden live MCP & reports grants, composite FKs, OAuth atomic replay locks, export locks, and retention."""

revision = "0037_harden_mcp_and_reports"
down_revision = "0036_live_mcp_and_reports"
branch_labels = None
depends_on = None

from alembic import op


def upgrade() -> None:
    # 1. Tighten rafiq_api privileges to least-privilege operations matching actual API queries.
    op.execute("""
        REVOKE ALL ON
            rafiq_fixture.mcp_oauth_requests,
            rafiq_fixture.mcp_tokens,
            rafiq_fixture.mcp_grants,
            rafiq_fixture.mcp_report_jobs,
            rafiq_fixture.mcp_report_submissions,
            rafiq_fixture.mcp_report_snapshots,
            rafiq_fixture.mcp_report_exports,
            rafiq_fixture.mcp_report_export_requests
        FROM rafiq_api;

        GRANT SELECT, INSERT, DELETE ON rafiq_fixture.mcp_grants TO rafiq_api;
        GRANT SELECT, INSERT ON rafiq_fixture.mcp_report_jobs TO rafiq_api;
        GRANT UPDATE (state, generation, updated_at) ON rafiq_fixture.mcp_report_jobs TO rafiq_api;
        GRANT SELECT, INSERT ON rafiq_fixture.mcp_report_submissions TO rafiq_api;
        GRANT SELECT ON rafiq_fixture.mcp_report_snapshots TO rafiq_api;
        GRANT SELECT, INSERT ON rafiq_fixture.mcp_report_exports TO rafiq_api;
        GRANT SELECT, INSERT ON rafiq_fixture.mcp_report_export_requests TO rafiq_api;
    """)

    # 2. Enforce owner-scoped composite foreign keys across nested report tables.
    op.execute("""
        ALTER TABLE rafiq_fixture.mcp_report_jobs
            ADD CONSTRAINT mcp_report_jobs_id_driver_key UNIQUE (id, driver_id);
        ALTER TABLE rafiq_fixture.mcp_report_snapshots
            ADD CONSTRAINT mcp_report_snapshots_id_driver_key UNIQUE (id, driver_id);
        ALTER TABLE rafiq_fixture.mcp_report_exports
            ADD CONSTRAINT mcp_report_exports_id_driver_key UNIQUE (id, driver_id);

        ALTER TABLE rafiq_fixture.mcp_report_submissions
            ADD CONSTRAINT mcp_report_submissions_job_owner_fk
            FOREIGN KEY (job_id, driver_id)
            REFERENCES rafiq_fixture.mcp_report_jobs(id, driver_id) ON DELETE CASCADE;
        ALTER TABLE rafiq_fixture.mcp_report_snapshots
            ADD CONSTRAINT mcp_report_snapshots_job_owner_fk
            FOREIGN KEY (job_id, driver_id)
            REFERENCES rafiq_fixture.mcp_report_jobs(id, driver_id) ON DELETE CASCADE;
        ALTER TABLE rafiq_fixture.mcp_report_exports
            ADD CONSTRAINT mcp_report_exports_report_owner_fk
            FOREIGN KEY (report_id, driver_id)
            REFERENCES rafiq_fixture.mcp_report_snapshots(id, driver_id) ON DELETE CASCADE;
        ALTER TABLE rafiq_fixture.mcp_report_export_requests
            ADD CONSTRAINT mcp_report_export_requests_export_owner_fk
            FOREIGN KEY (export_id, driver_id)
            REFERENCES rafiq_fixture.mcp_report_exports(id, driver_id) ON DELETE CASCADE;
    """)

    # 3. Lock & atomically consume single-use OAuth codes and rotating refresh tokens.
    op.execute("""
        CREATE OR REPLACE FUNCTION rafiq_fixture.mcp_lookup_oauth_code(
            p_code_hash text,
            p_client_id text,
            p_issuer text,
            p_resource text
        ) RETURNS TABLE (
            ticket text,
            driver_id uuid,
            clerk_subject text,
            redirect_uri text,
            code_challenge text,
            confirmed_grants jsonb
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            RETURN QUERY
            SELECT r.ticket, r.driver_id, a.clerk_subject, r.redirect_uri, r.code_challenge, r.confirmed_grants
            FROM rafiq_fixture.mcp_oauth_requests AS r
            JOIN rafiq_fixture.driver_accounts AS a ON a.id = r.driver_id
            WHERE r.code_hash = p_code_hash
              AND r.client_id = p_client_id
              AND r.issuer = p_issuer
              AND r.resource = p_resource
              AND r.expires_at > clock_timestamp()
              AND r.decision = 'allow'
              AND rafiq_fixture.mcp_driver_eligible(r.driver_id)
            FOR UPDATE OF r;
        END
        $$;

        DROP FUNCTION rafiq_fixture.mcp_consume_oauth_code(text);
        CREATE FUNCTION rafiq_fixture.mcp_consume_oauth_code(p_ticket text)
        RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            consumed boolean := false;
        BEGIN
            UPDATE rafiq_fixture.mcp_oauth_requests
            SET code_hash = NULL
            WHERE ticket = p_ticket
              AND code_hash IS NOT NULL
            RETURNING true INTO consumed;
            RETURN coalesce(consumed, false);
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.mcp_consume_oauth_code(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.mcp_consume_oauth_code(text) TO rafiq_api;

        CREATE FUNCTION rafiq_fixture.mcp_bind_confirmed_grants(
            p_ticket text,
            p_driver_id uuid,
            p_grants jsonb
        ) RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            UPDATE rafiq_fixture.mcp_oauth_requests
            SET confirmed_grants = p_grants
            WHERE ticket = p_ticket AND driver_id = p_driver_id;
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.mcp_bind_confirmed_grants(text, uuid, jsonb) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.mcp_bind_confirmed_grants(text, uuid, jsonb) TO rafiq_api;

        CREATE OR REPLACE FUNCTION rafiq_fixture.mcp_lookup_token(
            p_token_hash text,
            p_kind text,
            p_issuer text,
            p_resource text
        ) RETURNS TABLE (
            driver_id uuid,
            clerk_subject text,
            client_id text,
            grants jsonb,
            expires_at timestamptz
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            IF p_kind = 'refresh' THEN
                RETURN QUERY
                SELECT t.driver_id, a.clerk_subject, t.client_id, t.grants, t.expires_at
                FROM rafiq_fixture.mcp_tokens AS t
                JOIN rafiq_fixture.driver_accounts AS a ON a.id = t.driver_id
                WHERE t.token_hash = p_token_hash
                  AND t.kind = p_kind
                  AND t.issuer = p_issuer
                  AND t.resource = p_resource
                  AND t.expires_at > clock_timestamp()
                  AND rafiq_fixture.mcp_driver_eligible(t.driver_id)
                FOR UPDATE OF t;
            ELSE
                RETURN QUERY
                SELECT t.driver_id, a.clerk_subject, t.client_id, t.grants, t.expires_at
                FROM rafiq_fixture.mcp_tokens AS t
                JOIN rafiq_fixture.driver_accounts AS a ON a.id = t.driver_id
                WHERE t.token_hash = p_token_hash
                  AND t.kind = p_kind
                  AND t.issuer = p_issuer
                  AND t.resource = p_resource
                  AND t.expires_at > clock_timestamp()
                  AND rafiq_fixture.mcp_driver_eligible(t.driver_id);
            END IF;
        END
        $$;

        DROP FUNCTION rafiq_fixture.mcp_consume_refresh_token(text);
        CREATE FUNCTION rafiq_fixture.mcp_consume_refresh_token(p_token_hash text)
        RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            consumed boolean := false;
        BEGIN
            DELETE FROM rafiq_fixture.mcp_tokens
            WHERE token_hash = p_token_hash
              AND kind = 'refresh'
              AND expires_at > clock_timestamp()
            RETURNING true INTO consumed;
            RETURN coalesce(consumed, false);
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.mcp_consume_refresh_token(text) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.mcp_consume_refresh_token(text) TO rafiq_api;
    """)

    # 4. Preserve expired-source timestamps in mcp_sources_eligible, add advisory/row locks to
    #    mcp_complete_report_export, and purge terminal report artifacts past 30-day retention.
    op.execute("""
        CREATE OR REPLACE FUNCTION rafiq_fixture.mcp_sources_eligible(p_driver_id uuid, p_session_ids uuid[])
        RETURNS TABLE (eligible boolean, min_source_expiry timestamptz)
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            expected_count integer;
            matched_count integer;
            earliest timestamptz;
        BEGIN
            expected_count := coalesce(array_length(p_session_ids, 1), 0);
            IF expected_count = 0 THEN
                RETURN QUERY SELECT false, NULL::timestamptz;
                RETURN;
            END IF;
            WITH targets AS (
                SELECT
                    s.id,
                    s.state,
                    s.deleted_at,
                    s.ended_at,
                    LEAST(
                        s.ended_at + interval '2160 hours',
                        coalesce((
                            SELECT min(e.effective_at)
                            FROM rafiq_fixture.lifecycle_events AS e
                            WHERE e.kind = 'session_expiry'
                              AND e.owner_id = p_driver_id
                              AND e.reference = s.id::text
                        ), 'infinity'::timestamptz)
                    ) AS eff_expiry
                FROM rafiq_fixture.sessions AS s
                WHERE s.driver_id = p_driver_id
                  AND s.id = ANY(p_session_ids)
                  AND s.deleted_at IS NULL
            )
            SELECT
                count(*) FILTER (
                    WHERE t.state = 'ended'
                      AND t.ended_at IS NOT NULL
                      AND t.eff_expiry > clock_timestamp()
                )::integer,
                min(t.eff_expiry)
            INTO matched_count, earliest
            FROM targets AS t;
            RETURN QUERY SELECT (matched_count = expected_count), earliest;
        END
        $$;

        CREATE OR REPLACE FUNCTION rafiq_fixture.mcp_complete_report_export(
            p_export_id uuid,
            p_generation integer,
            p_state text,
            p_content bytea
        ) RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            exp_row rafiq_fixture.mcp_report_exports%ROWTYPE;
            snap_row rafiq_fixture.mcp_report_snapshots%ROWTYPE;
            job_row rafiq_fixture.mcp_report_jobs%ROWTYPE;
            acct_subject text;
            src_ok boolean;
            src_exp timestamptz;
            report_exp timestamptz;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN false;
            END IF;
            SELECT * INTO exp_row
            FROM rafiq_fixture.mcp_report_exports
            WHERE id = p_export_id
            FOR UPDATE;
            IF NOT FOUND OR exp_row.state <> 'processing' OR exp_row.generation <> p_generation
               OR exp_row.lease_until IS NULL OR exp_row.lease_until <= clock_timestamp() THEN
                RETURN false;
            END IF;

            SELECT clerk_subject INTO acct_subject
            FROM rafiq_fixture.driver_accounts
            WHERE id = exp_row.driver_id;
            IF NOT FOUND THEN
                DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                RETURN false;
            END IF;
            PERFORM pg_advisory_xact_lock_shared(hashtextextended(acct_subject, 6140));
            PERFORM pg_advisory_xact_lock_shared(27001);

            SELECT * INTO snap_row
            FROM rafiq_fixture.mcp_report_snapshots
            WHERE id = exp_row.report_id AND driver_id = exp_row.driver_id
            FOR SHARE;
            IF NOT FOUND OR snap_row.snapshot IS NULL OR snap_row.fingerprint IS NULL THEN
                DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                RETURN false;
            END IF;
            SELECT * INTO job_row
            FROM rafiq_fixture.mcp_report_jobs
            WHERE id = snap_row.job_id AND driver_id = exp_row.driver_id
            FOR SHARE;
            IF NOT FOUND THEN
                DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                RETURN false;
            END IF;

            SELECT se.eligible, se.min_source_expiry
            INTO src_ok, src_exp
            FROM rafiq_fixture.mcp_sources_eligible(job_row.driver_id, job_row.source_session_ids) AS se;
            report_exp := LEAST(job_row.expires_at, snap_row.expires_at, src_exp);

            IF job_row.terminal_reason IS NOT NULL OR job_row.state <> 'ready'
               OR NOT rafiq_fixture.mcp_driver_eligible(exp_row.driver_id)
               OR NOT src_ok OR report_exp <= clock_timestamp() THEN
                DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                RETURN false;
            END IF;

            UPDATE rafiq_fixture.mcp_report_exports
            SET state = p_state,
                content = CASE WHEN p_state = 'ready' THEN p_content ELSE NULL END,
                lease_until = NULL,
                updated_at = clock_timestamp()
            WHERE id = exp_row.id;
            IF p_state = 'ready' AND p_content IS NOT NULL THEN
                UPDATE rafiq_fixture.mcp_report_export_requests
                SET expires_at = LEAST(clock_timestamp() + interval '300 seconds', report_exp)
                WHERE export_id = exp_row.id AND download_id IS NOT NULL AND expires_at IS NULL;
            END IF;
            RETURN true;
        END
        $$;

        CREATE OR REPLACE FUNCTION rafiq_fixture.mcp_purge_expired_reports()
        RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;
            DELETE FROM rafiq_fixture.mcp_tokens WHERE expires_at <= clock_timestamp();
            DELETE FROM rafiq_fixture.mcp_oauth_requests WHERE expires_at <= clock_timestamp();
            UPDATE rafiq_fixture.mcp_report_export_requests
            SET download_id = NULL, expires_at = NULL
            WHERE download_id IS NOT NULL AND expires_at <= clock_timestamp();

            DELETE FROM rafiq_fixture.mcp_report_exports AS e
            WHERE NOT EXISTS (
                SELECT 1
                FROM rafiq_fixture.mcp_report_snapshots AS s
                JOIN rafiq_fixture.mcp_report_jobs AS j ON j.id = s.job_id
                WHERE s.id = e.report_id
                  AND s.driver_id = e.driver_id
                  AND s.snapshot IS NOT NULL
                  AND j.terminal_reason IS NULL
                  AND j.state = 'ready'
                  AND LEAST(j.expires_at, s.expires_at) > clock_timestamp()
                  AND rafiq_fixture.mcp_driver_eligible(e.driver_id)
                  AND (SELECT se.eligible FROM rafiq_fixture.mcp_sources_eligible(j.driver_id, j.source_session_ids) AS se)
            );

            DELETE FROM rafiq_fixture.mcp_report_jobs AS j
            WHERE LEAST(
                j.expires_at,
                coalesce((SELECT s.expires_at FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id), 'infinity'::timestamptz),
                CASE WHEN j.terminal_reason IS NOT NULL THEN j.updated_at ELSE 'infinity'::timestamptz END
            ) + interval '2592000 seconds' <= clock_timestamp();
        END
        $$;
    """)


def downgrade() -> None:
    op.execute("""
        ALTER TABLE rafiq_fixture.mcp_report_export_requests
            DROP CONSTRAINT IF EXISTS mcp_report_export_requests_export_owner_fk;
        ALTER TABLE rafiq_fixture.mcp_report_exports
            DROP CONSTRAINT IF EXISTS mcp_report_exports_report_owner_fk,
            DROP CONSTRAINT IF EXISTS mcp_report_exports_id_driver_key;
        ALTER TABLE rafiq_fixture.mcp_report_snapshots
            DROP CONSTRAINT IF EXISTS mcp_report_snapshots_job_owner_fk,
            DROP CONSTRAINT IF EXISTS mcp_report_snapshots_id_driver_key;
        ALTER TABLE rafiq_fixture.mcp_report_submissions
            DROP CONSTRAINT IF EXISTS mcp_report_submissions_job_owner_fk;
        ALTER TABLE rafiq_fixture.mcp_report_jobs
            DROP CONSTRAINT IF EXISTS mcp_report_jobs_id_driver_key;

        GRANT SELECT, INSERT, UPDATE, DELETE ON
            rafiq_fixture.mcp_oauth_requests,
            rafiq_fixture.mcp_tokens,
            rafiq_fixture.mcp_grants,
            rafiq_fixture.mcp_report_jobs,
            rafiq_fixture.mcp_report_submissions,
            rafiq_fixture.mcp_report_snapshots,
            rafiq_fixture.mcp_report_exports,
            rafiq_fixture.mcp_report_export_requests
        TO rafiq_api;
    """)
