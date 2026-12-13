"""Mount live PostgreSQL tables, RLS policies, worker routines, and triggers for MCP & reports."""

from alembic import op

revision = "0036_live_mcp_and_reports"
down_revision = "0035_dataset_rows"

OWNER = """
    driver_id IN (
        SELECT id FROM rafiq_fixture.driver_accounts
        WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
          AND NOT restricted
    )
"""

OWNER_TABLES = (
    "mcp_grants",
    "mcp_report_jobs",
    "mcp_report_submissions",
    "mcp_report_snapshots",
    "mcp_report_exports",
    "mcp_report_export_requests",
)


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.mcp_clients (
            client_id text PRIMARY KEY CHECK (length(client_id) BETWEEN 1 AND 512),
            client_name text NOT NULL CHECK (length(client_name) BETWEEN 1 AND 160),
            redirect_uris jsonb NOT NULL,
            is_dynamic boolean NOT NULL DEFAULT false,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        INSERT INTO rafiq_fixture.mcp_clients (client_id, client_name, redirect_uris, is_dynamic) VALUES
            (
                'https://reference-client.example/metadata.json',
                'RAFIQ Reference Client',
                '["http://127.0.0.1:8766/callback"]'::jsonb,
                false
            ),
            (
                'https://second-client.example/metadata.json',
                'Second Reference Client',
                '["http://127.0.0.1:8767/callback"]'::jsonb,
                false
            );
        GRANT SELECT ON rafiq_fixture.mcp_clients TO rafiq_api;

        CREATE TABLE rafiq_fixture.mcp_oauth_requests (
            ticket text PRIMARY KEY CHECK (length(ticket) BETWEEN 16 AND 128),
            driver_id uuid REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            clerk_session_id text CHECK (clerk_session_id IS NULL OR length(clerk_session_id) BETWEEN 1 AND 160),
            client_id text NOT NULL REFERENCES rafiq_fixture.mcp_clients(client_id) ON DELETE CASCADE,
            redirect_uri text NOT NULL CHECK (length(redirect_uri) BETWEEN 1 AND 1024),
            state text NOT NULL CHECK (length(state) BETWEEN 1 AND 512),
            code_challenge text NOT NULL CHECK (length(code_challenge) = 43),
            requested_scopes text[] NOT NULL,
            issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 512),
            resource text NOT NULL CHECK (length(resource) BETWEEN 1 AND 512),
            attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
            decision text CHECK (decision IS NULL OR decision IN ('allow', 'decline')),
            confirmed_grants jsonb,
            code_hash text UNIQUE CHECK (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$'),
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX mcp_oauth_requests_expires_idx ON rafiq_fixture.mcp_oauth_requests (expires_at);

        CREATE TABLE rafiq_fixture.mcp_grants (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            client_id text NOT NULL REFERENCES rafiq_fixture.mcp_clients(client_id) ON DELETE CASCADE,
            scope text NOT NULL CHECK (scope IN ('driving:read', 'reports:author')),
            granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (driver_id, client_id, scope)
        );
        CREATE INDEX mcp_grants_driver_client_idx ON rafiq_fixture.mcp_grants (driver_id, client_id);

        CREATE TABLE rafiq_fixture.mcp_tokens (
            token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
            kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            client_id text NOT NULL REFERENCES rafiq_fixture.mcp_clients(client_id) ON DELETE CASCADE,
            issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 512),
            resource text NOT NULL CHECK (length(resource) BETWEEN 1 AND 512),
            grants jsonb NOT NULL,
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX mcp_tokens_driver_idx ON rafiq_fixture.mcp_tokens (driver_id, kind);
        CREATE INDEX mcp_tokens_expires_idx ON rafiq_fixture.mcp_tokens (expires_at);

        CREATE TABLE rafiq_fixture.mcp_report_jobs (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 512),
            grant_id uuid NOT NULL,
            request_id uuid NOT NULL,
            request_body text NOT NULL,
            kind text NOT NULL CHECK (kind IN ('session', 'personalTrend')),
            source_session_ids uuid[] NOT NULL,
            plan jsonb NOT NULL,
            expires_at timestamptz NOT NULL,
            state text NOT NULL CHECK (state IN (
                'queued', 'processing', 'ready', 'revisionRequired',
                'publicationQueued', 'publishing', 'blocked', 'failed',
                'expired', 'withdrawn'
            )),
            terminal_reason text,
            generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 3),
            lease_until timestamptz,
            result jsonb,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (driver_id, client_id, grant_id, request_id)
        );
        CREATE INDEX mcp_report_jobs_claim_idx
            ON rafiq_fixture.mcp_report_jobs (state, lease_until, created_at, id);
        CREATE INDEX mcp_report_jobs_owner_order_idx
            ON rafiq_fixture.mcp_report_jobs (driver_id, created_at DESC, id DESC);
        CREATE INDEX mcp_report_jobs_sources_gin_idx
            ON rafiq_fixture.mcp_report_jobs USING gin (source_session_ids);

        CREATE TABLE rafiq_fixture.mcp_report_submissions (
            job_id uuid NOT NULL REFERENCES rafiq_fixture.mcp_report_jobs(id) ON DELETE CASCADE,
            submission_id uuid NOT NULL,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
            errors jsonb,
            draft jsonb,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (job_id, submission_id)
        );
        CREATE UNIQUE INDEX accepted_mcp_report_draft
            ON rafiq_fixture.mcp_report_submissions (job_id)
            WHERE draft IS NOT NULL;

        CREATE TABLE rafiq_fixture.mcp_report_snapshots (
            job_id uuid PRIMARY KEY REFERENCES rafiq_fixture.mcp_report_jobs(id) ON DELETE CASCADE,
            id uuid NOT NULL UNIQUE,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            expires_at timestamptz NOT NULL,
            snapshot jsonb,
            fingerprint text,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX mcp_report_snapshots_driver_idx
            ON rafiq_fixture.mcp_report_snapshots (driver_id, id);

        CREATE TABLE rafiq_fixture.mcp_report_exports (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            report_id uuid NOT NULL,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            format text NOT NULL CHECK (format IN ('pdf', 'docx')),
            fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
            state text NOT NULL CHECK (state IN ('queued', 'processing', 'ready', 'failed')),
            generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 3),
            lease_until timestamptz,
            content bytea,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX mcp_report_exports_lookup_idx
            ON rafiq_fixture.mcp_report_exports (driver_id, report_id, format, fingerprint, updated_at DESC);
        CREATE INDEX mcp_report_exports_claim_idx
            ON rafiq_fixture.mcp_report_exports (state, lease_until, updated_at);

        CREATE TABLE rafiq_fixture.mcp_report_export_requests (
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            clerk_session_id text NOT NULL CHECK (length(clerk_session_id) BETWEEN 1 AND 160),
            request_key uuid NOT NULL,
            export_id uuid NOT NULL REFERENCES rafiq_fixture.mcp_report_exports(id) ON DELETE CASCADE,
            download_id text UNIQUE,
            expires_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (driver_id, clerk_session_id, request_key)
        );
        CREATE INDEX mcp_report_export_requests_export_idx
            ON rafiq_fixture.mcp_report_export_requests (export_id);
    """)

    for table in OWNER_TABLES:
        op.execute(f"""
            ALTER TABLE rafiq_fixture.{table} ENABLE ROW LEVEL SECURITY;
            ALTER TABLE rafiq_fixture.{table} FORCE ROW LEVEL SECURITY;
            CREATE POLICY own_{table} ON rafiq_fixture.{table}
                FOR ALL TO rafiq_api
                USING ({OWNER})
                WITH CHECK ({OWNER});
            CREATE POLICY lifecycle_operator ON rafiq_fixture.{table}
                FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
            GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.{table} TO rafiq_api;
        """)

    op.execute("""
        CREATE FUNCTION rafiq_fixture.mcp_driver_eligible(p_driver_id uuid)
        RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN false;
            END IF;
            RETURN EXISTS (
                SELECT 1
                FROM rafiq_fixture.driver_accounts AS a
                JOIN rafiq_fixture.controlled_use_publication AS p
                    ON p.singleton AND p.version = a.accepted_version
                LEFT JOIN rafiq_fixture.driver_identity_lifecycle AS l
                    ON l.clerk_subject = a.clerk_subject
                WHERE a.id = p_driver_id
                  AND NOT a.restricted
                  AND coalesce(l.state, 'active') = 'active'
                  AND NOT EXISTS (
                      SELECT 1 FROM rafiq_fixture.lifecycle_events AS e
                      WHERE e.kind = 'account' AND e.reference = a.clerk_subject AND e.reason = 'deleted'
                  )
            );
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_sources_eligible(p_driver_id uuid, p_session_ids uuid[])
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
            SELECT count(*)::integer, min(s.ended_at + interval '2160 hours')
            INTO matched_count, earliest
            FROM rafiq_fixture.sessions AS s
            WHERE s.driver_id = p_driver_id
              AND s.id = ANY(p_session_ids)
              AND s.state = 'ended'
              AND s.deleted_at IS NULL
              AND s.ended_at IS NOT NULL
              AND s.ended_at + interval '2160 hours' > clock_timestamp()
              AND NOT EXISTS (
                  SELECT 1 FROM rafiq_fixture.lifecycle_events AS e
                  WHERE e.kind = 'session_expiry'
                    AND e.owner_id = p_driver_id
                    AND e.reference = s.id::text
                    AND e.effective_at <= clock_timestamp()
              );
            RETURN QUERY SELECT (matched_count = expected_count), earliest;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_register_dynamic_client(
            p_client_id text,
            p_client_name text,
            p_redirect_uris jsonb
        ) RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            INSERT INTO rafiq_fixture.mcp_clients (client_id, client_name, redirect_uris, is_dynamic)
            VALUES (p_client_id, p_client_name, p_redirect_uris, true)
            ON CONFLICT (client_id) DO NOTHING;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_create_oauth_request(
            p_ticket text,
            p_client_id text,
            p_redirect_uri text,
            p_state text,
            p_code_challenge text,
            p_requested_scopes text[],
            p_issuer text,
            p_resource text,
            p_expires_at timestamptz
        ) RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            valid_client boolean;
        BEGIN
            DELETE FROM rafiq_fixture.mcp_oauth_requests WHERE expires_at <= clock_timestamp();
            SELECT EXISTS (
                SELECT 1 FROM rafiq_fixture.mcp_clients AS c
                WHERE c.client_id = p_client_id
                  AND c.redirect_uris ? p_redirect_uri
            ) INTO valid_client;
            IF NOT valid_client THEN
                RETURN false;
            END IF;
            INSERT INTO rafiq_fixture.mcp_oauth_requests (
                ticket, client_id, redirect_uri, state, code_challenge,
                requested_scopes, issuer, resource, expires_at
            ) VALUES (
                p_ticket, p_client_id, p_redirect_uri, p_state, p_code_challenge,
                p_requested_scopes, p_issuer, p_resource, p_expires_at
            );
            RETURN true;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_bind_oauth_request(
            p_ticket text,
            p_driver_id uuid,
            p_clerk_session_id text
        ) RETURNS TABLE (
            ticket text,
            driver_id uuid,
            clerk_session_id text,
            client_id text,
            client_name text,
            redirect_uri text,
            state text,
            requested_scopes text[],
            issuer text,
            resource text,
            attempt integer,
            decision text,
            confirmed_grants jsonb,
            has_code boolean,
            expires_at timestamptz
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            IF NOT rafiq_fixture.mcp_driver_eligible(p_driver_id) THEN
                RETURN;
            END IF;
            UPDATE rafiq_fixture.mcp_oauth_requests AS r
            SET driver_id = p_driver_id,
                clerk_session_id = p_clerk_session_id
            WHERE r.ticket = p_ticket
              AND r.expires_at > clock_timestamp()
              AND r.driver_id IS NULL;

            RETURN QUERY
            SELECT r.ticket, r.driver_id, r.clerk_session_id, r.client_id, c.client_name,
                   r.redirect_uri, r.state, r.requested_scopes, r.issuer, r.resource,
                   r.attempt, r.decision, r.confirmed_grants, (r.code_hash IS NOT NULL), r.expires_at
            FROM rafiq_fixture.mcp_oauth_requests AS r
            JOIN rafiq_fixture.mcp_clients AS c ON c.client_id = r.client_id
            WHERE r.ticket = p_ticket
              AND r.expires_at > clock_timestamp()
              AND r.driver_id = p_driver_id
              AND r.clerk_session_id = p_clerk_session_id;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_bump_oauth_attempt(
            p_ticket text,
            p_driver_id uuid,
            p_clerk_session_id text,
            p_expected_attempt integer
        ) RETURNS TABLE (outcome text, attempt integer)
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            rec rafiq_fixture.mcp_oauth_requests%ROWTYPE;
        BEGIN
            IF NOT rafiq_fixture.mcp_driver_eligible(p_driver_id) THEN
                RETURN QUERY SELECT 'unavailable'::text, 0;
                RETURN;
            END IF;
            SELECT * INTO rec
            FROM rafiq_fixture.mcp_oauth_requests AS r
            WHERE r.ticket = p_ticket
              AND r.driver_id = p_driver_id
              AND r.clerk_session_id = p_clerk_session_id
              AND r.expires_at > clock_timestamp()
            FOR UPDATE;
            IF NOT FOUND THEN
                RETURN QUERY SELECT 'unavailable'::text, 0;
                RETURN;
            END IF;
            IF rec.decision IS NOT NULL THEN
                RETURN QUERY SELECT 'decided'::text, rec.attempt;
                RETURN;
            END IF;
            IF p_expected_attempt = rec.attempt THEN
                UPDATE rafiq_fixture.mcp_oauth_requests
                SET attempt = rec.attempt + 1
                WHERE ticket = p_ticket;
                RETURN QUERY SELECT 'ok'::text, rec.attempt + 1;
                RETURN;
            ELSIF rec.attempt > 0 AND p_expected_attempt = rec.attempt - 1 THEN
                RETURN QUERY SELECT 'ok'::text, rec.attempt;
                RETURN;
            END IF;
            RETURN QUERY SELECT 'conflict'::text, rec.attempt;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_decide_oauth_request(
            p_ticket text,
            p_driver_id uuid,
            p_clerk_session_id text,
            p_expected_attempt integer,
            p_decision text,
            p_confirmed_grants jsonb,
            p_code_hash text
        ) RETURNS text
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            rec rafiq_fixture.mcp_oauth_requests%ROWTYPE;
        BEGIN
            IF NOT rafiq_fixture.mcp_driver_eligible(p_driver_id) THEN
                RETURN 'unavailable';
            END IF;
            SELECT * INTO rec
            FROM rafiq_fixture.mcp_oauth_requests AS r
            WHERE r.ticket = p_ticket
              AND r.driver_id = p_driver_id
              AND r.clerk_session_id = p_clerk_session_id
              AND r.expires_at > clock_timestamp()
            FOR UPDATE;
            IF NOT FOUND THEN
                RETURN 'unavailable';
            END IF;
            IF rec.decision IS NOT NULL THEN
                RETURN 'already_decided';
            END IF;
            IF rec.attempt <> p_expected_attempt THEN
                RETURN 'conflict';
            END IF;
            UPDATE rafiq_fixture.mcp_oauth_requests
            SET decision = p_decision,
                confirmed_grants = p_confirmed_grants,
                code_hash = p_code_hash
            WHERE ticket = p_ticket;
            RETURN 'ok';
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_lookup_oauth_code(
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
              AND rafiq_fixture.mcp_driver_eligible(r.driver_id);
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_consume_oauth_code(p_ticket text)
        RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            UPDATE rafiq_fixture.mcp_oauth_requests
            SET code_hash = NULL
            WHERE ticket = p_ticket;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_store_tokens(
            p_access_hash text,
            p_access_expires timestamptz,
            p_refresh_hash text,
            p_refresh_expires timestamptz,
            p_driver_id uuid,
            p_client_id text,
            p_issuer text,
            p_resource text,
            p_grants jsonb
        ) RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            DELETE FROM rafiq_fixture.mcp_tokens WHERE expires_at <= clock_timestamp();
            INSERT INTO rafiq_fixture.mcp_tokens (
                token_hash, kind, driver_id, client_id, issuer, resource, grants, expires_at
            ) VALUES
                (p_access_hash, 'access', p_driver_id, p_client_id, p_issuer, p_resource, p_grants, p_access_expires),
                (p_refresh_hash, 'refresh', p_driver_id, p_client_id, p_issuer, p_resource, p_grants, p_refresh_expires);
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_lookup_token(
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
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_consume_refresh_token(p_token_hash text)
        RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            DELETE FROM rafiq_fixture.mcp_tokens
            WHERE token_hash = p_token_hash AND kind = 'refresh';
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_clear_driver_state(p_driver_id uuid)
        RETURNS void
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            DELETE FROM rafiq_fixture.mcp_tokens WHERE driver_id = p_driver_id;
            DELETE FROM rafiq_fixture.mcp_oauth_requests WHERE driver_id = p_driver_id;
            DELETE FROM rafiq_fixture.mcp_grants WHERE driver_id = p_driver_id;
            DELETE FROM rafiq_fixture.mcp_report_export_requests WHERE driver_id = p_driver_id;
            DELETE FROM rafiq_fixture.mcp_report_exports WHERE driver_id = p_driver_id;
            DELETE FROM rafiq_fixture.mcp_report_submissions WHERE driver_id = p_driver_id;
            UPDATE rafiq_fixture.mcp_report_snapshots
            SET snapshot = NULL, fingerprint = NULL
            WHERE driver_id = p_driver_id;
            UPDATE rafiq_fixture.mcp_report_jobs
            SET state = 'withdrawn',
                terminal_reason = 'sourceUnavailable',
                lease_until = NULL,
                result = NULL,
                request_body = '',
                updated_at = clock_timestamp()
            WHERE driver_id = p_driver_id AND terminal_reason IS NULL;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_claim_report_job()
        RETURNS TABLE (
            job_id uuid,
            lease_generation integer,
            driver_id uuid,
            kind text,
            plan jsonb,
            draft jsonb,
            inputs jsonb,
            request_body text,
            created_at timestamptz,
            expires_at timestamptz,
            report_expires timestamptz
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            rec rafiq_fixture.mcp_report_jobs%ROWTYPE;
            has_snap boolean;
            src_ok boolean;
            src_exp timestamptz;
            grant_ok boolean;
            publishing boolean;
            next_state text;
            next_gen integer;
            accepted_draft jsonb;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;

            LOOP
                SELECT j.* INTO rec
                FROM rafiq_fixture.mcp_report_jobs AS j
                WHERE j.terminal_reason IS NULL
                  AND (
                      j.state IN ('queued', 'publicationQueued')
                      OR (j.state IN ('processing', 'publishing') AND j.lease_until <= clock_timestamp())
                  )
                ORDER BY j.created_at, j.id
                LIMIT 1
                FOR UPDATE OF j SKIP LOCKED;

                IF NOT FOUND THEN
                    RETURN;
                END IF;

                SELECT EXISTS (
                    SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = rec.id
                ) INTO has_snap;
                SELECT se.eligible, se.min_source_expiry
                INTO src_ok, src_exp
                FROM rafiq_fixture.mcp_sources_eligible(rec.driver_id, rec.source_session_ids) AS se;
                SELECT EXISTS (
                    SELECT 1 FROM rafiq_fixture.mcp_grants AS g
                    WHERE g.driver_id = rec.driver_id
                      AND g.client_id = rec.client_id
                      AND g.id = rec.grant_id
                      AND g.scope = 'reports:author'
                ) INTO grant_ok;

                IF rec.expires_at <= clock_timestamp() OR (src_exp IS NOT NULL AND src_exp <= clock_timestamp()) THEN
                    UPDATE rafiq_fixture.mcp_report_jobs
                    SET state = 'expired', terminal_reason = 'expired', lease_until = NULL,
                        result = NULL, request_body = '', updated_at = clock_timestamp()
                    WHERE id = rec.id;
                    DELETE FROM rafiq_fixture.mcp_report_submissions WHERE mcp_report_submissions.job_id = rec.id;
                ELSIF NOT rafiq_fixture.mcp_driver_eligible(rec.driver_id) OR (NOT has_snap AND NOT grant_ok) THEN
                    UPDATE rafiq_fixture.mcp_report_jobs
                    SET state = 'blocked', terminal_reason = 'revoked', lease_until = NULL,
                        result = NULL, request_body = '', updated_at = clock_timestamp()
                    WHERE id = rec.id;
                    DELETE FROM rafiq_fixture.mcp_report_submissions WHERE mcp_report_submissions.job_id = rec.id;
                ELSIF NOT src_ok THEN
                    UPDATE rafiq_fixture.mcp_report_jobs
                    SET state = CASE WHEN has_snap THEN 'withdrawn' ELSE 'blocked' END,
                        terminal_reason = 'sourceUnavailable',
                        lease_until = NULL, result = NULL, request_body = '', updated_at = clock_timestamp()
                    WHERE id = rec.id;
                    DELETE FROM rafiq_fixture.mcp_report_submissions WHERE mcp_report_submissions.job_id = rec.id;
                ELSIF rec.generation >= 3 THEN
                    UPDATE rafiq_fixture.mcp_report_jobs
                    SET state = 'failed', lease_until = NULL, updated_at = clock_timestamp()
                    WHERE id = rec.id;
                ELSE
                    publishing := rec.state IN ('publicationQueued', 'publishing');
                    next_state := CASE WHEN publishing THEN 'publishing' ELSE 'processing' END;
                    next_gen := rec.generation + 1;
                    UPDATE rafiq_fixture.mcp_report_jobs
                    SET state = next_state,
                        generation = next_gen,
                        lease_until = clock_timestamp() + interval '15 seconds',
                        updated_at = clock_timestamp()
                    WHERE id = rec.id;
                    accepted_draft := NULL;
                    IF publishing THEN
                        SELECT s.draft INTO accepted_draft
                        FROM rafiq_fixture.mcp_report_submissions AS s
                        WHERE s.job_id = rec.id AND s.draft IS NOT NULL
                        LIMIT 1;
                    END IF;
                    RETURN QUERY SELECT
                        rec.id, next_gen, rec.driver_id, rec.kind, rec.plan,
                        accepted_draft, CASE WHEN publishing THEN rec.result ELSE NULL::jsonb END,
                        rec.request_body, rec.created_at, rec.expires_at, LEAST(rec.expires_at, src_exp);
                    RETURN;
                END IF;
            END LOOP;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_complete_report_job(
            p_job_id uuid,
            p_generation integer,
            p_state text,
            p_result jsonb,
            p_snapshot_id uuid,
            p_snapshot jsonb,
            p_fingerprint text,
            p_report_expires timestamptz
        ) RETURNS boolean
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            rec rafiq_fixture.mcp_report_jobs%ROWTYPE;
            acct_subject text;
            src_ok boolean;
            src_exp timestamptz;
            grant_ok boolean;
            report_exp timestamptz;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN false;
            END IF;
            SELECT * INTO rec
            FROM rafiq_fixture.mcp_report_jobs
            WHERE id = p_job_id
            FOR UPDATE;
            IF NOT FOUND OR rec.terminal_reason IS NOT NULL OR rec.generation <> p_generation
               OR rec.state NOT IN ('processing', 'publishing')
               OR rec.lease_until IS NULL OR rec.lease_until <= clock_timestamp() THEN
                RETURN false;
            END IF;

            SELECT clerk_subject INTO acct_subject
            FROM rafiq_fixture.driver_accounts WHERE id = rec.driver_id;
            IF NOT FOUND THEN
                RETURN false;
            END IF;
            PERFORM pg_advisory_xact_lock_shared(hashtextextended(acct_subject, 6140));
            PERFORM pg_advisory_xact_lock_shared(27001);

            SELECT se.eligible, se.min_source_expiry
            INTO src_ok, src_exp
            FROM rafiq_fixture.mcp_sources_eligible(rec.driver_id, rec.source_session_ids) AS se;
            SELECT EXISTS (
                SELECT 1 FROM rafiq_fixture.mcp_grants AS g
                WHERE g.driver_id = rec.driver_id
                  AND g.client_id = rec.client_id
                  AND g.id = rec.grant_id
                  AND g.scope = 'reports:author'
            ) INTO grant_ok;

            IF rec.expires_at <= clock_timestamp() OR (src_exp IS NOT NULL AND src_exp <= clock_timestamp()) THEN
                UPDATE rafiq_fixture.mcp_report_jobs
                SET state = 'expired', terminal_reason = 'expired', lease_until = NULL,
                    result = NULL, request_body = '', updated_at = clock_timestamp()
                WHERE id = rec.id;
                DELETE FROM rafiq_fixture.mcp_report_submissions WHERE job_id = rec.id;
                RETURN false;
            ELSIF NOT rafiq_fixture.mcp_driver_eligible(rec.driver_id) OR NOT grant_ok THEN
                UPDATE rafiq_fixture.mcp_report_jobs
                SET state = 'blocked', terminal_reason = 'revoked', lease_until = NULL,
                    result = NULL, request_body = '', updated_at = clock_timestamp()
                WHERE id = rec.id;
                DELETE FROM rafiq_fixture.mcp_report_submissions WHERE job_id = rec.id;
                RETURN false;
            ELSIF NOT src_ok THEN
                UPDATE rafiq_fixture.mcp_report_jobs
                SET state = 'blocked', terminal_reason = 'sourceUnavailable', lease_until = NULL,
                    result = NULL, request_body = '', updated_at = clock_timestamp()
                WHERE id = rec.id;
                DELETE FROM rafiq_fixture.mcp_report_submissions WHERE job_id = rec.id;
                RETURN false;
            END IF;

            IF p_state = 'ready' AND p_snapshot IS NOT NULL THEN
                report_exp := LEAST(rec.expires_at, src_exp);
                IF report_exp <= clock_timestamp() OR p_report_expires IS NULL OR p_report_expires > report_exp THEN
                    UPDATE rafiq_fixture.mcp_report_jobs
                    SET state = 'expired', terminal_reason = 'expired', lease_until = NULL,
                        result = NULL, request_body = '', updated_at = clock_timestamp()
                    WHERE id = rec.id;
                    DELETE FROM rafiq_fixture.mcp_report_submissions WHERE job_id = rec.id;
                    RETURN false;
                END IF;
                INSERT INTO rafiq_fixture.mcp_report_snapshots (
                    job_id, id, driver_id, expires_at, snapshot, fingerprint
                ) VALUES (
                    rec.id, p_snapshot_id, rec.driver_id, p_report_expires, p_snapshot, p_fingerprint
                );
            END IF;

            UPDATE rafiq_fixture.mcp_report_jobs
            SET state = p_state,
                result = p_result,
                lease_until = NULL,
                updated_at = clock_timestamp()
            WHERE id = rec.id;
            RETURN p_state = 'ready';
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_claim_report_export()
        RETURNS TABLE (
            export_id uuid,
            report_id uuid,
            driver_id uuid,
            format text,
            fingerprint text,
            generation integer,
            snapshot jsonb,
            report_expires timestamptz
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            exp_row rafiq_fixture.mcp_report_exports%ROWTYPE;
            snap_row rafiq_fixture.mcp_report_snapshots%ROWTYPE;
            job_row rafiq_fixture.mcp_report_jobs%ROWTYPE;
            src_ok boolean;
            src_exp timestamptz;
            next_gen integer;
        BEGIN
            IF NOT rafiq_fixture.session_analysis_recovery_open() THEN
                RETURN;
            END IF;
            LOOP
                SELECT e.* INTO exp_row
                FROM rafiq_fixture.mcp_report_exports AS e
                WHERE e.state = 'queued'
                   OR (e.state = 'processing' AND e.lease_until <= clock_timestamp())
                ORDER BY e.updated_at, e.id
                LIMIT 1
                FOR UPDATE OF e SKIP LOCKED;
                IF NOT FOUND THEN
                    RETURN;
                END IF;

                SELECT s.* INTO snap_row
                FROM rafiq_fixture.mcp_report_snapshots AS s
                WHERE s.id = exp_row.report_id AND s.driver_id = exp_row.driver_id;
                IF NOT FOUND OR snap_row.snapshot IS NULL OR snap_row.fingerprint IS NULL THEN
                    DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                    CONTINUE;
                END IF;

                SELECT j.* INTO job_row
                FROM rafiq_fixture.mcp_report_jobs AS j
                WHERE j.id = snap_row.job_id AND j.driver_id = exp_row.driver_id;
                SELECT se.eligible, se.min_source_expiry
                INTO src_ok, src_exp
                FROM rafiq_fixture.mcp_sources_eligible(job_row.driver_id, job_row.source_session_ids) AS se;

                IF NOT FOUND OR job_row.terminal_reason IS NOT NULL OR job_row.state <> 'ready'
                   OR NOT rafiq_fixture.mcp_driver_eligible(exp_row.driver_id)
                   OR NOT src_ok
                   OR LEAST(job_row.expires_at, snap_row.expires_at, src_exp) <= clock_timestamp() THEN
                    DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                    CONTINUE;
                END IF;

                IF exp_row.generation >= 3 THEN
                    UPDATE rafiq_fixture.mcp_report_exports
                    SET state = 'failed', lease_until = NULL, updated_at = clock_timestamp()
                    WHERE id = exp_row.id;
                    CONTINUE;
                END IF;

                next_gen := exp_row.generation + 1;
                UPDATE rafiq_fixture.mcp_report_exports
                SET state = 'processing',
                    generation = next_gen,
                    lease_until = clock_timestamp() + interval '60 seconds',
                    updated_at = clock_timestamp()
                WHERE id = exp_row.id;

                RETURN QUERY SELECT
                    exp_row.id, exp_row.report_id, exp_row.driver_id, exp_row.format,
                    exp_row.fingerprint, next_gen, snap_row.snapshot,
                    LEAST(job_row.expires_at, snap_row.expires_at, src_exp);
                RETURN;
            END LOOP;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_complete_report_export(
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

            SELECT * INTO snap_row
            FROM rafiq_fixture.mcp_report_snapshots
            WHERE id = exp_row.report_id AND driver_id = exp_row.driver_id;
            IF NOT FOUND OR snap_row.snapshot IS NULL OR snap_row.fingerprint IS NULL THEN
                DELETE FROM rafiq_fixture.mcp_report_exports WHERE id = exp_row.id;
                RETURN false;
            END IF;
            SELECT * INTO job_row
            FROM rafiq_fixture.mcp_report_jobs
            WHERE id = snap_row.job_id AND driver_id = exp_row.driver_id;
            SELECT se.eligible, se.min_source_expiry
            INTO src_ok, src_exp
            FROM rafiq_fixture.mcp_sources_eligible(job_row.driver_id, job_row.source_session_ids) AS se;
            report_exp := LEAST(job_row.expires_at, snap_row.expires_at, src_exp);

            IF NOT FOUND OR job_row.terminal_reason IS NOT NULL OR job_row.state <> 'ready'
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

        CREATE FUNCTION rafiq_fixture.mcp_purge_expired_reports()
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
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_on_account_lifecycle_change()
        RETURNS trigger
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            target_driver_id uuid;
            is_deleted boolean := false;
        BEGIN
            IF TG_TABLE_NAME = 'driver_accounts' THEN
                IF NEW.restricted IS NOT TRUE THEN
                    RETURN NEW;
                END IF;
                target_driver_id := NEW.id;
            ELSIF TG_TABLE_NAME = 'driver_identity_lifecycle' THEN
                IF NEW.state NOT IN ('restricted', 'deleted') THEN
                    RETURN NEW;
                END IF;
                is_deleted := (NEW.state = 'deleted');
                SELECT id INTO target_driver_id
                FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = NEW.clerk_subject;
                IF NOT FOUND THEN
                    RETURN NEW;
                END IF;
            ELSE
                RETURN NEW;
            END IF;

            DELETE FROM rafiq_fixture.mcp_tokens WHERE driver_id = target_driver_id;
            DELETE FROM rafiq_fixture.mcp_oauth_requests WHERE driver_id = target_driver_id;
            DELETE FROM rafiq_fixture.mcp_grants WHERE driver_id = target_driver_id;
            DELETE FROM rafiq_fixture.mcp_report_submissions
            WHERE job_id IN (
                SELECT j.id FROM rafiq_fixture.mcp_report_jobs AS j
                WHERE j.driver_id = target_driver_id
                  AND j.terminal_reason IS NULL
                  AND (is_deleted OR NOT EXISTS (
                      SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id
                  ))
            );
            UPDATE rafiq_fixture.mcp_report_jobs AS j
            SET state = CASE WHEN is_deleted AND EXISTS (
                                SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id
                            ) THEN 'withdrawn' ELSE 'blocked' END,
                terminal_reason = CASE WHEN is_deleted THEN 'sourceUnavailable' ELSE 'revoked' END,
                lease_until = NULL,
                result = NULL,
                request_body = '',
                updated_at = clock_timestamp()
            WHERE j.driver_id = target_driver_id
              AND j.terminal_reason IS NULL
              AND (is_deleted OR NOT EXISTS (
                  SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id
              ));
            IF is_deleted THEN
                DELETE FROM rafiq_fixture.mcp_report_export_requests WHERE driver_id = target_driver_id;
                DELETE FROM rafiq_fixture.mcp_report_exports WHERE driver_id = target_driver_id;
                UPDATE rafiq_fixture.mcp_report_snapshots
                SET snapshot = NULL, fingerprint = NULL
                WHERE driver_id = target_driver_id;
            END IF;
            RETURN NEW;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_on_grant_deleted()
        RETURNS trigger
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            IF OLD.scope = 'reports:author' THEN
                DELETE FROM rafiq_fixture.mcp_report_submissions
                WHERE job_id IN (
                    SELECT j.id FROM rafiq_fixture.mcp_report_jobs AS j
                    WHERE j.driver_id = OLD.driver_id
                      AND j.grant_id = OLD.id
                      AND j.terminal_reason IS NULL
                      AND NOT EXISTS (
                          SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id
                      )
                );
                UPDATE rafiq_fixture.mcp_report_jobs AS j
                SET state = 'blocked',
                    terminal_reason = 'revoked',
                    lease_until = NULL,
                    result = NULL,
                    request_body = '',
                    updated_at = clock_timestamp()
                WHERE j.driver_id = OLD.driver_id
                  AND j.grant_id = OLD.id
                  AND j.terminal_reason IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id
                  );
            END IF;
            RETURN OLD;
        END
        $$;

        CREATE FUNCTION rafiq_fixture.mcp_on_session_deleted()
        RETURNS trigger
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            affected_job_ids uuid[];
            affected_report_ids uuid[];
        BEGIN
            IF NEW.deleted_at IS NULL OR OLD.deleted_at IS NOT NULL THEN
                RETURN NEW;
            END IF;
            SELECT array_agg(j.id) INTO affected_job_ids
            FROM rafiq_fixture.mcp_report_jobs AS j
            WHERE j.driver_id = NEW.driver_id
              AND NEW.id = ANY(j.source_session_ids)
              AND j.terminal_reason IS NULL;
            IF affected_job_ids IS NULL THEN
                RETURN NEW;
            END IF;
            SELECT array_agg(s.id) INTO affected_report_ids
            FROM rafiq_fixture.mcp_report_snapshots AS s
            WHERE s.job_id = ANY(affected_job_ids);

            DELETE FROM rafiq_fixture.mcp_report_submissions
            WHERE job_id = ANY(affected_job_ids);
            IF affected_report_ids IS NOT NULL THEN
                DELETE FROM rafiq_fixture.mcp_report_exports
                WHERE report_id = ANY(affected_report_ids);
                UPDATE rafiq_fixture.mcp_report_snapshots
                SET snapshot = NULL, fingerprint = NULL
                WHERE id = ANY(affected_report_ids);
            END IF;
            UPDATE rafiq_fixture.mcp_report_jobs AS j
            SET state = CASE WHEN EXISTS (
                                SELECT 1 FROM rafiq_fixture.mcp_report_snapshots AS s WHERE s.job_id = j.id
                            ) THEN 'withdrawn' ELSE 'blocked' END,
                terminal_reason = 'sourceUnavailable',
                lease_until = NULL,
                result = NULL,
                request_body = '',
                updated_at = clock_timestamp()
            WHERE j.id = ANY(affected_job_ids);
            RETURN NEW;
        END
        $$;

        CREATE TRIGGER mcp_account_restricted
            AFTER UPDATE OF restricted ON rafiq_fixture.driver_accounts
            FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.mcp_on_account_lifecycle_change();
        CREATE TRIGGER mcp_identity_lifecycle
            AFTER INSERT OR UPDATE ON rafiq_fixture.driver_identity_lifecycle
            FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.mcp_on_account_lifecycle_change();
        CREATE TRIGGER mcp_grant_deleted
            AFTER DELETE ON rafiq_fixture.mcp_grants
            FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.mcp_on_grant_deleted();
        CREATE TRIGGER mcp_session_deleted
            AFTER UPDATE OF deleted_at ON rafiq_fixture.sessions
            FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.mcp_on_session_deleted();

        REVOKE ALL ON FUNCTION
            rafiq_fixture.mcp_driver_eligible(uuid),
            rafiq_fixture.mcp_sources_eligible(uuid, uuid[]),
            rafiq_fixture.mcp_register_dynamic_client(text, text, jsonb),
            rafiq_fixture.mcp_create_oauth_request(text, text, text, text, text, text[], text, text, timestamptz),
            rafiq_fixture.mcp_bind_oauth_request(text, uuid, text),
            rafiq_fixture.mcp_bump_oauth_attempt(text, uuid, text, integer),
            rafiq_fixture.mcp_decide_oauth_request(text, uuid, text, integer, text, jsonb, text),
            rafiq_fixture.mcp_lookup_oauth_code(text, text, text, text),
            rafiq_fixture.mcp_consume_oauth_code(text),
            rafiq_fixture.mcp_store_tokens(text, timestamptz, text, timestamptz, uuid, text, text, text, jsonb),
            rafiq_fixture.mcp_lookup_token(text, text, text, text),
            rafiq_fixture.mcp_consume_refresh_token(text),
            rafiq_fixture.mcp_clear_driver_state(uuid),
            rafiq_fixture.mcp_claim_report_job(),
            rafiq_fixture.mcp_complete_report_job(uuid, integer, text, jsonb, uuid, jsonb, text, timestamptz),
            rafiq_fixture.mcp_claim_report_export(),
            rafiq_fixture.mcp_complete_report_export(uuid, integer, text, bytea),
            rafiq_fixture.mcp_purge_expired_reports(),
            rafiq_fixture.mcp_on_account_lifecycle_change(),
            rafiq_fixture.mcp_on_grant_deleted(),
            rafiq_fixture.mcp_on_session_deleted()
        FROM PUBLIC;

        GRANT EXECUTE ON FUNCTION
            rafiq_fixture.mcp_driver_eligible(uuid),
            rafiq_fixture.mcp_sources_eligible(uuid, uuid[]),
            rafiq_fixture.mcp_register_dynamic_client(text, text, jsonb),
            rafiq_fixture.mcp_create_oauth_request(text, text, text, text, text, text[], text, text, timestamptz),
            rafiq_fixture.mcp_bind_oauth_request(text, uuid, text),
            rafiq_fixture.mcp_bump_oauth_attempt(text, uuid, text, integer),
            rafiq_fixture.mcp_decide_oauth_request(text, uuid, text, integer, text, jsonb, text),
            rafiq_fixture.mcp_lookup_oauth_code(text, text, text, text),
            rafiq_fixture.mcp_consume_oauth_code(text),
            rafiq_fixture.mcp_store_tokens(text, timestamptz, text, timestamptz, uuid, text, text, text, jsonb),
            rafiq_fixture.mcp_lookup_token(text, text, text, text),
            rafiq_fixture.mcp_consume_refresh_token(text),
            rafiq_fixture.mcp_clear_driver_state(uuid)
        TO rafiq_api;

        GRANT EXECUTE ON FUNCTION
            rafiq_fixture.mcp_claim_report_job(),
            rafiq_fixture.mcp_complete_report_job(uuid, integer, text, jsonb, uuid, jsonb, text, timestamptz),
            rafiq_fixture.mcp_claim_report_export(),
            rafiq_fixture.mcp_complete_report_export(uuid, integer, text, bytea),
            rafiq_fixture.mcp_purge_expired_reports()
        TO rafiq_worker;
    """)


def downgrade():
    op.execute("""
        DROP TRIGGER IF EXISTS mcp_session_deleted ON rafiq_fixture.sessions;
        DROP TRIGGER IF EXISTS mcp_grant_deleted ON rafiq_fixture.mcp_grants;
        DROP TRIGGER IF EXISTS mcp_identity_lifecycle ON rafiq_fixture.driver_identity_lifecycle;
        DROP TRIGGER IF EXISTS mcp_account_restricted ON rafiq_fixture.driver_accounts;
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_on_session_deleted();
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_on_grant_deleted();
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_on_account_lifecycle_change();
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_purge_expired_reports();
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_complete_report_export(uuid, integer, text, bytea);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_claim_report_export();
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_complete_report_job(uuid, integer, text, jsonb, uuid, jsonb, text, timestamptz);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_claim_report_job();
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_clear_driver_state(uuid);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_consume_refresh_token(text);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_lookup_token(text, text, text, text);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_store_tokens(text, timestamptz, text, timestamptz, uuid, text, text, text, jsonb);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_consume_oauth_code(text);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_lookup_oauth_code(text, text, text, text);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_decide_oauth_request(text, uuid, text, integer, text, jsonb, text);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_bump_oauth_attempt(text, uuid, text, integer);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_bind_oauth_request(text, uuid, text);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_create_oauth_request(text, text, text, text, text, text[], text, text, timestamptz);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_register_dynamic_client(text, text, jsonb);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_sources_eligible(uuid, uuid[]);
        DROP FUNCTION IF EXISTS rafiq_fixture.mcp_driver_eligible(uuid);
        DROP TABLE IF EXISTS rafiq_fixture.mcp_report_export_requests;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_report_exports;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_report_snapshots;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_report_submissions;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_report_jobs;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_tokens;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_grants;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_oauth_requests;
        DROP TABLE IF EXISTS rafiq_fixture.mcp_clients;
    """)
