"""Store simulator dispatch authority and privacy-safe sequence evidence."""

from alembic import op

revision = "0017_emergency_dispatch"
down_revision = "0016_emergency_settings"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.emergency_admissions (
            session_id uuid PRIMARY KEY REFERENCES rafiq_fixture.sessions(id) ON DELETE CASCADE,
            clerk_session_digest text NOT NULL
        );
        CREATE TABLE rafiq_fixture.emergency_sequences (
            session_id uuid NOT NULL REFERENCES rafiq_fixture.sessions(id) ON DELETE CASCADE,
            id uuid NOT NULL,
            incident_id uuid,
            started_at timestamptz NOT NULL,
            invalidated_at timestamptz,
            PRIMARY KEY (session_id, id)
        );
        CREATE TABLE rafiq_fixture.emergency_confirmations (
            digest text PRIMARY KEY,
            session_id uuid NOT NULL,
            sequence_id uuid NOT NULL,
            contact_id uuid NOT NULL,
            destination_version uuid NOT NULL,
            channel text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
            eligibility_stamp text NOT NULL,
            expires_at timestamptz NOT NULL,
            FOREIGN KEY (session_id, sequence_id) REFERENCES
                rafiq_fixture.emergency_sequences(session_id, id) ON DELETE CASCADE
        );
        CREATE INDEX emergency_confirmations_sequence ON rafiq_fixture.emergency_confirmations
            (session_id, sequence_id);
        CREATE TABLE rafiq_fixture.emergency_attempts (
            id uuid PRIMARY KEY,
            session_id uuid NOT NULL,
            sequence_id uuid NOT NULL,
            contact_id uuid NOT NULL,
            channel text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
            contact_order smallint NOT NULL CHECK (contact_order BETWEEN 1 AND 2),
            claimed_at timestamptz NOT NULL,
            accepted_at timestamptz,
            UNIQUE (session_id, sequence_id, contact_id, channel),
            FOREIGN KEY (session_id, sequence_id) REFERENCES
                rafiq_fixture.emergency_sequences(session_id, id) ON DELETE CASCADE
        );
        GRANT SELECT, INSERT ON rafiq_fixture.emergency_admissions TO rafiq_api;
        GRANT SELECT, INSERT, UPDATE (invalidated_at) ON rafiq_fixture.emergency_sequences TO rafiq_api;
        GRANT SELECT, INSERT, DELETE ON rafiq_fixture.emergency_confirmations TO rafiq_api;
        GRANT SELECT, INSERT, UPDATE (accepted_at) ON rafiq_fixture.emergency_attempts TO rafiq_api;

        CREATE FUNCTION rafiq_fixture.lock_emergency_channel_update() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        BEGIN
            PERFORM pg_advisory_xact_lock(57044090);
            RETURN NULL;
        END
        $$;
        CREATE TRIGGER emergency_qualification_write
            BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON rafiq_fixture.emergency_channel_qualification
            FOR EACH STATEMENT EXECUTE FUNCTION rafiq_fixture.lock_emergency_channel_update();
        CREATE TRIGGER emergency_permission_write
            BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON rafiq_fixture.emergency_whatsapp_permissions
            FOR EACH STATEMENT EXECUTE FUNCTION rafiq_fixture.lock_emergency_channel_update();
    """)
    for table in ("emergency_admissions", "emergency_sequences", "emergency_confirmations", "emergency_attempts"):
        op.execute(f"""
            ALTER TABLE rafiq_fixture.{table} ENABLE ROW LEVEL SECURITY;
            CREATE POLICY own_session ON rafiq_fixture.{table} TO rafiq_api
                USING (session_id IN (SELECT id FROM rafiq_fixture.sessions));
        """)


def downgrade():
    raise RuntimeError("Preserve emergency attempt evidence and repair forward")
