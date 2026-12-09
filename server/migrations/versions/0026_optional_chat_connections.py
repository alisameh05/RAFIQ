"""Persist optional chat provider qualification, driver connections, and link states."""

from alembic import op

revision = "0026_optional_chat_connections"
down_revision = "0025_email_only_emergency"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.chat_provider_qualification (
            provider text PRIMARY KEY CHECK (provider IN ('chatgpt', 'claude')),
            qualification text NOT NULL CHECK (qualification IN ('qualified', 'notQualified')),
            adapter_kind text NOT NULL CHECK (adapter_kind IN ('none', 'local_test', 'openai_hosted', 'anthropic_hosted')),
            disclosure_version text CHECK (disclosure_version IS NULL OR length(disclosure_version) BETWEEN 1 AND 64),
            disclosure text CHECK (disclosure IS NULL OR length(disclosure) BETWEEN 1 AND 1000),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            CHECK (CASE WHEN qualification = 'qualified' THEN adapter_kind <> 'none' ELSE adapter_kind = 'none' END)
        );
        INSERT INTO rafiq_fixture.chat_provider_qualification (provider, qualification, adapter_kind) VALUES
            ('chatgpt', 'notQualified', 'none'),
            ('claude', 'notQualified', 'none');
        GRANT SELECT ON rafiq_fixture.chat_provider_qualification TO rafiq_api;

        CREATE TABLE rafiq_fixture.chat_connections (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            provider text NOT NULL CHECK (provider IN ('chatgpt', 'claude')),
            connection_status text NOT NULL CHECK (connection_status IN ('connected', 'disconnected', 'expired', 'unavailable')),
            external_account_digest text,
            encrypted_credentials bytea,
            credential_generation bigint NOT NULL DEFAULT 0 CHECK (credential_generation >= 0),
            consent_decision text NOT NULL DEFAULT 'required' CHECK (consent_decision IN ('required', 'granted', 'revoked')),
            accepted_disclosure_version text CHECK (accepted_disclosure_version IS NULL OR length(accepted_disclosure_version) BETWEEN 1 AND 64),
            linked_at timestamptz,
            consented_at timestamptz,
            revoked_at timestamptz,
            disconnected_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (driver_id, provider),
            CHECK (connection_status <> 'connected' OR (
                encrypted_credentials IS NOT NULL AND external_account_digest IS NOT NULL AND linked_at IS NOT NULL
            )),
            CHECK (consent_decision <> 'granted' OR (
                accepted_disclosure_version IS NOT NULL AND consented_at IS NOT NULL
            ))
        );
        ALTER TABLE rafiq_fixture.chat_connections ENABLE ROW LEVEL SECURITY;
        ALTER TABLE rafiq_fixture.chat_connections FORCE ROW LEVEL SECURITY;
        CREATE POLICY own_chat_connections ON rafiq_fixture.chat_connections FOR ALL TO rafiq_api
            USING (driver_id IN (
                SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true) AND NOT restricted
            ))
            WITH CHECK (driver_id IN (
                SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true) AND NOT restricted
            ));
        CREATE POLICY lifecycle_operator ON rafiq_fixture.chat_connections
            FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
        GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.chat_connections TO rafiq_api;

        CREATE TABLE rafiq_fixture.chat_link_states (
            state_digest text PRIMARY KEY CHECK (state_digest ~ '^[0-9a-f]{64}$'),
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            provider text NOT NULL CHECK (provider IN ('chatgpt', 'claude')),
            clerk_session_id text NOT NULL CHECK (length(clerk_session_id) BETWEEN 1 AND 160),
            expires_at timestamptz NOT NULL,
            consumed_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX chat_link_states_owner_idx
            ON rafiq_fixture.chat_link_states (driver_id, provider, expires_at);
        ALTER TABLE rafiq_fixture.chat_link_states ENABLE ROW LEVEL SECURITY;
        ALTER TABLE rafiq_fixture.chat_link_states FORCE ROW LEVEL SECURITY;
        CREATE POLICY own_chat_link_states ON rafiq_fixture.chat_link_states FOR ALL TO rafiq_api
            USING (driver_id IN (
                SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true) AND NOT restricted
            ))
            WITH CHECK (driver_id IN (
                SELECT id FROM rafiq_fixture.driver_accounts
                WHERE clerk_subject = current_setting('rafiq.driver_subject', true) AND NOT restricted
            ));
        CREATE POLICY lifecycle_operator ON rafiq_fixture.chat_link_states
            FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.chat_link_states TO rafiq_api;
    """)


def downgrade():
    raise RuntimeError("Preserve optional chat connection history and repair forward")
