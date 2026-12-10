"""Add core M09 administration tables, least-privilege auth role grants, and append-only audit guard."""

from alembic import op

revision = "0029_admin_workspace"
down_revision = "0028_chatgpt_only_chat"


def upgrade():
    op.execute("""
        GRANT SELECT ON rafiq_fixture.alembic_version TO rafiq_admin_auth;

        CREATE TABLE rafiq_fixture.admin_principals (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            clerk_subject text NOT NULL UNIQUE CHECK (length(clerk_subject) BETWEEN 6 AND 133),
            normalized_email text NOT NULL UNIQUE CHECK (length(normalized_email) BETWEEN 3 AND 320),
            role text NOT NULL CHECK (role IN ('owner', 'staff')),
            state text NOT NULL CHECK (state IN ('enrollmentRequired', 'active', 'revoked')),
            perm_view_metrics boolean NOT NULL DEFAULT false,
            perm_account_support boolean NOT NULL DEFAULT false,
            perm_suspension boolean NOT NULL DEFAULT false,
            version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
            mfa_enrolled_at timestamptz,
            totp_secret_encrypted bytea,
            last_totp_step bigint,
            revoked_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE INDEX admin_principals_roster_idx
            ON rafiq_fixture.admin_principals (created_at ASC, id ASC);

        CREATE TABLE rafiq_fixture.admin_invitations (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
            normalized_email text NOT NULL CHECK (length(normalized_email) BETWEEN 3 AND 320),
            perm_view_metrics boolean NOT NULL DEFAULT false,
            perm_account_support boolean NOT NULL DEFAULT false,
            perm_suspension boolean NOT NULL DEFAULT false,
            invited_by_admin_id uuid NOT NULL REFERENCES rafiq_fixture.admin_principals(id),
            expires_at timestamptz NOT NULL,
            consumed_at timestamptz,
            consumed_by_admin_id uuid REFERENCES rafiq_fixture.admin_principals(id),
            revoked_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE TABLE rafiq_fixture.admin_mfa_enrollments (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            admin_id uuid NOT NULL REFERENCES rafiq_fixture.admin_principals(id) ON DELETE CASCADE,
            totp_secret_encrypted bytea NOT NULL,
            expires_at timestamptz NOT NULL,
            consumed_at timestamptz,
            superseded_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE INDEX admin_mfa_enrollments_active_idx
            ON rafiq_fixture.admin_mfa_enrollments (admin_id, created_at DESC)
            WHERE consumed_at IS NULL AND superseded_at IS NULL;

        CREATE TABLE rafiq_fixture.admin_session_mfa (
            admin_id uuid NOT NULL REFERENCES rafiq_fixture.admin_principals(id) ON DELETE CASCADE,
            clerk_session_id text NOT NULL CHECK (length(clerk_session_id) BETWEEN 1 AND 160),
            mfa_verified_at timestamptz NOT NULL,
            fresh_verified_at timestamptz NOT NULL,
            revoked_at timestamptz,
            PRIMARY KEY (admin_id, clerk_session_id)
        );

        CREATE TABLE rafiq_fixture.admin_recovery_codes (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            admin_id uuid NOT NULL REFERENCES rafiq_fixture.admin_principals(id) ON DELETE CASCADE,
            code_sha256 text NOT NULL CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
            used_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (admin_id, code_sha256)
        );

        CREATE TABLE rafiq_fixture.admin_rate_limits (
            bucket_key text PRIMARY KEY CHECK (length(bucket_key) BETWEEN 1 AND 256),
            window_started_at timestamptz NOT NULL,
            attempts integer NOT NULL CHECK (attempts >= 0)
        );

        CREATE TABLE rafiq_fixture.admin_audit_events (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
            actor_id uuid NOT NULL,
            action text NOT NULL CHECK (length(action) BETWEEN 1 AND 80),
            outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'denied')),
            at timestamptz NOT NULL DEFAULT clock_timestamp(),
            request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
            target_reference text CHECK (target_reference IS NULL OR length(target_reference) BETWEEN 1 AND 128),
            target_account_id uuid,
            reason_code text CHECK (reason_code IS NULL OR length(reason_code) BETWEEN 1 AND 64),
            retention_expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '90 days'),
            scrubbed_at timestamptz
        );

        CREATE INDEX admin_audit_events_order_idx
            ON rafiq_fixture.admin_audit_events (at DESC, id DESC);
        CREATE INDEX admin_audit_events_actor_idx
            ON rafiq_fixture.admin_audit_events (actor_id, at DESC, id DESC);

        CREATE FUNCTION rafiq_fixture.guard_admin_audit_immutability() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        BEGIN
            IF TG_OP = 'UPDATE' THEN
                IF current_setting('rafiq.audit_scrub', true) = 'on'
                   AND NEW.id = OLD.id
                   AND NEW.seq = OLD.seq
                   AND NEW.actor_id = OLD.actor_id
                   AND NEW.action = OLD.action
                   AND NEW.outcome = OLD.outcome
                   AND NEW.at = OLD.at
                   AND NEW.request_id = OLD.request_id
                   AND NEW.reason_code IS NOT DISTINCT FROM OLD.reason_code
                   AND NEW.retention_expires_at = OLD.retention_expires_at
                   AND NEW.target_reference IS NULL
                   AND NEW.target_account_id IS NULL
                   AND NEW.scrubbed_at IS NOT NULL THEN
                    RETURN NEW;
                END IF;
                RAISE EXCEPTION 'admin_audit_events cannot be modified during retention';
            ELSIF TG_OP = 'DELETE' THEN
                IF current_setting('rafiq.audit_purge', true) = 'on'
                   AND OLD.retention_expires_at <= clock_timestamp() THEN
                    RETURN OLD;
                END IF;
                RAISE EXCEPTION 'admin_audit_events cannot be deleted before 90-day retention expiry';
            END IF;
            RETURN NULL;
        END
        $$;

        CREATE TRIGGER admin_audit_immutability
            BEFORE UPDATE OR DELETE ON rafiq_fixture.admin_audit_events
            FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.guard_admin_audit_immutability();

        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.admin_principals TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.admin_invitations TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.admin_mfa_enrollments TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.admin_session_mfa TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.admin_recovery_codes TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.admin_rate_limits TO rafiq_admin_auth;
        GRANT SELECT (id, seq, actor_id, action, outcome, at, request_id, target_reference, reason_code, retention_expires_at, scrubbed_at),
              INSERT (actor_id, action, outcome, at, request_id, target_reference, target_account_id, reason_code, retention_expires_at)
            ON rafiq_fixture.admin_audit_events TO rafiq_admin_auth;
    """)


def downgrade():
    raise RuntimeError("Preserve administration schema and audit history and repair forward")
