"""Remove WhatsApp destinations and restrict emergency alerts to email."""

from alembic import op

revision = "0025_email_only_emergency"
down_revision = "0024_what_if_runs"


def upgrade():
    op.execute("""
        DROP TABLE IF EXISTS rafiq_fixture.emergency_whatsapp_permissions;

        UPDATE rafiq_fixture.emergency_contacts
        SET position = NULL, name = NULL, email = NULL, whatsapp_number = NULL,
            destination_version = gen_random_uuid()
        WHERE position IS NOT NULL AND email IS NULL;

        WITH ordered AS (
            SELECT id, row_number() OVER (PARTITION BY driver_id ORDER BY position) AS next_position
            FROM rafiq_fixture.emergency_contacts
            WHERE position IS NOT NULL
        )
        UPDATE rafiq_fixture.emergency_contacts AS c
        SET position = ordered.next_position
        FROM ordered
        WHERE c.id = ordered.id AND c.position IS DISTINCT FROM ordered.next_position;

        ALTER TABLE rafiq_fixture.emergency_contacts DROP COLUMN whatsapp_number;
        ALTER TABLE rafiq_fixture.emergency_contacts
            ADD CONSTRAINT emergency_contacts_email_only_check CHECK (
                CASE WHEN position IS NULL THEN name IS NULL AND email IS NULL
                ELSE name IS NOT NULL AND email IS NOT NULL END
            );
        GRANT SELECT, INSERT, UPDATE (position, name, email, destination_version)
            ON rafiq_fixture.emergency_contacts TO rafiq_api;

        DELETE FROM rafiq_fixture.emergency_provider_events WHERE channel = 'whatsapp';
        DELETE FROM rafiq_fixture.emergency_confirmations WHERE channel = 'whatsapp';
        DELETE FROM rafiq_fixture.emergency_attempts WHERE channel = 'whatsapp';
        DELETE FROM rafiq_fixture.emergency_channel_qualification WHERE channel = 'whatsapp';

        UPDATE rafiq_fixture.emergency_sequences
        SET targets = COALESCE((
            SELECT jsonb_agg(item)
            FROM jsonb_array_elements(targets) AS item
            WHERE item->>'channel' = 'email'
        ), '[]'::jsonb)
        WHERE targets IS NOT NULL;

        DO $$
        DECLARE
            entry record;
        BEGIN
            FOR entry IN
                SELECT c.conrelid::regclass AS table_name, c.conname AS constraint_name
                FROM pg_constraint c
                JOIN pg_namespace n ON n.oid = c.connamespace
                WHERE n.nspname = 'rafiq_fixture' AND c.contype = 'c'
                    AND c.conrelid IN (
                        'rafiq_fixture.emergency_channel_qualification'::regclass,
                        'rafiq_fixture.emergency_confirmations'::regclass,
                        'rafiq_fixture.emergency_attempts'::regclass,
                        'rafiq_fixture.emergency_provider_events'::regclass
                    )
                    AND pg_get_constraintdef(c.oid) LIKE '%whatsapp%'
            LOOP
                EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', entry.table_name, entry.constraint_name);
            END LOOP;
        END
        $$;

        ALTER TABLE rafiq_fixture.emergency_channel_qualification
            ADD CONSTRAINT emergency_channel_qualification_email_only CHECK (channel = 'email');
        ALTER TABLE rafiq_fixture.emergency_confirmations
            ADD CONSTRAINT emergency_confirmations_email_only CHECK (channel = 'email');
        ALTER TABLE rafiq_fixture.emergency_attempts
            ADD CONSTRAINT emergency_attempts_email_only CHECK (channel = 'email');
        ALTER TABLE rafiq_fixture.emergency_provider_events
            ADD CONSTRAINT emergency_provider_events_email_only CHECK (channel = 'email');
    """)


def downgrade():
    raise RuntimeError("Preserve emergency schema history and repair forward")
