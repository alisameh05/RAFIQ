"""Add narrow M01 account support view, support DB role grants, and durable support message table."""

from alembic import op

revision = "0030_admin_account_support"
down_revision = "0029_admin_workspace"


def upgrade():
    op.execute("""
        GRANT SELECT ON rafiq_fixture.alembic_version TO rafiq_admin_support;

        ALTER TABLE rafiq_fixture.driver_accounts
            ADD COLUMN registered_email text CHECK (registered_email IS NULL OR length(registered_email) BETWEEN 3 AND 320),
            ADD COLUMN email_verified boolean NOT NULL DEFAULT false;

        CREATE INDEX driver_accounts_registered_email_idx
            ON rafiq_fixture.driver_accounts (lower(registered_email))
            WHERE registered_email IS NOT NULL;

        GRANT UPDATE (registered_email, email_verified)
            ON rafiq_fixture.driver_accounts TO rafiq_api;

        CREATE POLICY driver_account_update ON rafiq_fixture.driver_accounts
            FOR UPDATE TO rafiq_api
            USING (clerk_subject = current_setting('rafiq.driver_subject', true))
            WITH CHECK (clerk_subject = current_setting('rafiq.driver_subject', true));

        CREATE POLICY driver_account_support_read ON rafiq_fixture.driver_accounts
            FOR SELECT TO rafiq_migrate
            USING (true);

        CREATE POLICY lifecycle_support_read ON rafiq_fixture.driver_identity_lifecycle
            FOR SELECT TO rafiq_migrate
            USING (true);

        CREATE VIEW rafiq_fixture.m01_support_accounts AS
        SELECT
            a.id AS account_id,
            a.registered_email AS registered_email,
            CASE WHEN a.email_verified THEN 'verified' ELSE 'unverified' END AS verification_status,
            CASE
                WHEN a.restricted OR l.state = 'restricted' THEN 'restricted'
                ELSE 'active'
            END AS account_status,
            a.created_at AS signed_up_at
        FROM rafiq_fixture.driver_accounts a
        LEFT JOIN rafiq_fixture.driver_identity_lifecycle l
            ON l.clerk_subject = a.clerk_subject
        WHERE l.state IS NULL OR l.state <> 'deleted';

        GRANT SELECT (account_id, registered_email, verification_status, account_status, signed_up_at)
            ON rafiq_fixture.m01_support_accounts TO rafiq_admin_support;

        CREATE TABLE rafiq_fixture.admin_support_messages (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            actor_id uuid NOT NULL REFERENCES rafiq_fixture.admin_principals(id),
            account_id uuid NOT NULL,
            kind text NOT NULL CHECK (kind IN ('verification', 'recovery')),
            idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
            state text NOT NULL CHECK (state IN ('pending', 'accepted', 'failed')),
            request_id text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE (actor_id, idempotency_key)
        );

        CREATE INDEX admin_support_messages_account_idx
            ON rafiq_fixture.admin_support_messages (account_id, kind, created_at DESC);

        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.admin_support_messages TO rafiq_admin_auth;
    """)


def downgrade():
    op.execute("""
        DROP TABLE IF EXISTS rafiq_fixture.admin_support_messages;
        REVOKE SELECT ON rafiq_fixture.m01_support_accounts FROM rafiq_admin_support;
        DROP VIEW IF EXISTS rafiq_fixture.m01_support_accounts;
        DROP POLICY IF EXISTS lifecycle_support_read ON rafiq_fixture.driver_identity_lifecycle;
        DROP POLICY IF EXISTS driver_account_support_read ON rafiq_fixture.driver_accounts;
        DROP POLICY IF EXISTS driver_account_update ON rafiq_fixture.driver_accounts;
        REVOKE UPDATE (registered_email, email_verified) ON rafiq_fixture.driver_accounts FROM rafiq_api;
        DROP INDEX IF EXISTS rafiq_fixture.driver_accounts_registered_email_idx;
        ALTER TABLE rafiq_fixture.driver_accounts
            DROP COLUMN IF EXISTS email_verified,
            DROP COLUMN IF EXISTS registered_email;
        REVOKE SELECT ON rafiq_fixture.alembic_version FROM rafiq_admin_support;
    """)
