from alembic import op

revision = "0012_clips"
down_revision = "0011_session_records"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.clips (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id),
            session_id uuid NOT NULL REFERENCES rafiq_fixture.sessions(id),
            incident_id uuid NOT NULL,
            captured_at timestamptz NOT NULL,
            expires_at timestamptz NOT NULL,
            duration_ms integer NOT NULL CHECK (duration_ms BETWEEN 1 AND 30000),
            byte_length integer NOT NULL CHECK (byte_length BETWEEN 1 AND 20000000),
            truncated boolean NOT NULL,
            registration jsonb NOT NULL,
            state text NOT NULL CHECK (state IN ('pending', 'available', 'unavailable')),
            unavailable_reason text,
            content bytea,
            content_sha256 bytea,
            published_at timestamptz,
            deleted_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now()
        )
    """)
    op.execute("CREATE INDEX clips_owner_created_idx ON rafiq_fixture.clips (driver_id, created_at)")
    op.execute("ALTER TABLE rafiq_fixture.clips ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE rafiq_fixture.clips FORCE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY clips_owner ON rafiq_fixture.clips
        USING (driver_id = rafiq_fixture.current_driver_id())
        WITH CHECK (driver_id = rafiq_fixture.current_driver_id())
    """)
    op.execute("""
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.clips TO rafiq_api
    """)


def downgrade():
    op.execute("DROP TABLE rafiq_fixture.clips")
