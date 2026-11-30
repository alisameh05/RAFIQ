from alembic import op

revision = "0011_session_records"
down_revision = "0010_sessions"


OWNER = """
    driver_id IN (
        SELECT id FROM rafiq_fixture.driver_accounts
        WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
    )
"""


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.sessions
        ADD CONSTRAINT sessions_id_driver_key UNIQUE (id, driver_id)
    """)
    op.execute(f"""
        CREATE TABLE rafiq_fixture.device_keys (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id),
            device_id uuid NOT NULL,
            key_version text NOT NULL CHECK (length(key_version) BETWEEN 1 AND 64),
            algorithm text NOT NULL CHECK (algorithm = 'aes-kw-fixture'),
            wrapped_key text NOT NULL CHECK (length(wrapped_key) BETWEEN 32 AND 2048),
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (driver_id, device_id)
        )
    """)
    op.execute(f"""
        CREATE TABLE rafiq_fixture.session_items (
            item_id uuid PRIMARY KEY,
            session_id uuid NOT NULL,
            driver_id uuid NOT NULL,
            kind text NOT NULL CHECK (kind IN ('observationInterval', 'measurement', 'detection')),
            schema_version text NOT NULL CHECK (schema_version = 'local-item-1'),
            versions jsonb NOT NULL,
            payload text NOT NULL CHECK (length(payload) BETWEEN 1 AND 8192),
            end_ms bigint CHECK (end_ms >= 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (item_id, session_id, driver_id),
            FOREIGN KEY (session_id, driver_id)
                REFERENCES rafiq_fixture.sessions (id, driver_id) ON DELETE CASCADE
        )
    """)
    op.execute(f"""
        CREATE TABLE rafiq_fixture.sync_receipts (
            item_id uuid PRIMARY KEY,
            session_id uuid NOT NULL,
            driver_id uuid NOT NULL,
            status text NOT NULL CHECK (status IN ('committed', 'invalid')),
            detail text,
            durable_at timestamptz NOT NULL DEFAULT now(),
            FOREIGN KEY (item_id, session_id, driver_id)
                REFERENCES rafiq_fixture.session_items (item_id, session_id, driver_id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE rafiq_fixture.analytics_results (
            session_id uuid PRIMARY KEY,
            driver_id uuid NOT NULL,
            versions jsonb NOT NULL,
            provenance jsonb NOT NULL,
            result jsonb NOT NULL,
            validated_at timestamptz NOT NULL DEFAULT now(),
            FOREIGN KEY (session_id, driver_id)
                REFERENCES rafiq_fixture.sessions (id, driver_id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE INDEX session_items_driver_session_idx
            ON rafiq_fixture.session_items (driver_id, session_id, created_at, item_id)
    """)
    op.execute("""
        CREATE INDEX sync_receipts_driver_session_idx
            ON rafiq_fixture.sync_receipts (driver_id, session_id, durable_at, item_id)
    """)
    for table, actions in (
        ("device_keys", ("SELECT", "INSERT")),
        ("session_items", ("SELECT", "INSERT")),
        ("sync_receipts", ("SELECT", "INSERT")),
        ("analytics_results", ("SELECT",)),
    ):
        op.execute(f"ALTER TABLE rafiq_fixture.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE rafiq_fixture.{table} FORCE ROW LEVEL SECURITY")
        for action in actions:
            clause = "USING" if action == "SELECT" else "WITH CHECK"
            op.execute(f"""
                CREATE POLICY {table}_{action.lower()} ON rafiq_fixture.{table}
                FOR {action} TO rafiq_api
                {clause} ({OWNER})
            """)
        op.execute(f"GRANT {', '.join(actions)} ON rafiq_fixture.{table} TO rafiq_api")


def downgrade():
    for table in ("analytics_results", "sync_receipts", "session_items", "device_keys"):
        op.drop_table(table, schema="rafiq_fixture")
    op.execute("ALTER TABLE rafiq_fixture.sessions DROP CONSTRAINT sessions_id_driver_key")
