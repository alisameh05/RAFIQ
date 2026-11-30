from alembic import op

revision = "0010_sessions"
down_revision = "0009_recording_consent"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.sessions (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id),
            device_id uuid NOT NULL,
            started_at timestamptz NOT NULL,
            ended_at timestamptz,
            state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'syncing', 'ended')),
            analytics_state text NOT NULL DEFAULT 'pending'
                CHECK (analytics_state IN ('pending', 'ready', 'unavailable')),
            last_durable_observation_ms bigint CHECK (last_durable_observation_ms >= 0),
            versions jsonb NOT NULL,
            readiness jsonb NOT NULL,
            consent_revision text NOT NULL CHECK (length(consent_revision) BETWEEN 1 AND 64),
            monitoring_tab_id uuid NOT NULL,
            admission_fingerprint text NOT NULL,
            finalization_kind text CHECK (finalization_kind IN ('normal', 'interrupted')),
            finalization_fingerprint text,
            elapsed_ms bigint CHECK (elapsed_ms >= 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
            CHECK (finalization_fingerprint IS NULL OR state = 'ended')
        )
    """)
    op.execute("""
        CREATE INDEX sessions_driver_started_idx ON rafiq_fixture.sessions (driver_id, started_at DESC, id DESC)
    """)
    op.execute("ALTER TABLE rafiq_fixture.sessions ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE rafiq_fixture.sessions FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY session_read ON rafiq_fixture.sessions FOR SELECT TO rafiq_api
        USING (driver_id IN (
            SELECT id FROM rafiq_fixture.driver_accounts
            WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
        ))
    """)
    op.execute("""
        CREATE POLICY session_create ON rafiq_fixture.sessions FOR INSERT TO rafiq_api
        WITH CHECK (driver_id IN (
            SELECT id FROM rafiq_fixture.driver_accounts
            WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
        ))
    """)
    op.execute("""
        CREATE POLICY session_finalize ON rafiq_fixture.sessions FOR UPDATE TO rafiq_api
        USING (driver_id IN (
            SELECT id FROM rafiq_fixture.driver_accounts
            WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
        ))
        WITH CHECK (driver_id IN (
            SELECT id FROM rafiq_fixture.driver_accounts
            WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
        ))
    """)
    op.execute("""
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.sessions TO rafiq_api
    """)


def downgrade():
    op.drop_table("sessions", schema="rafiq_fixture")
