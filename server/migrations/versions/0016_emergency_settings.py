"""Store private emergency contacts and independent location consent."""

from alembic import op

revision = "0016_emergency_settings"
down_revision = "0015_data_lifecycle"


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.driver_accounts
            ADD COLUMN share_precise_location boolean NOT NULL DEFAULT false;
        GRANT SELECT (share_precise_location), UPDATE (share_precise_location)
            ON rafiq_fixture.driver_accounts TO rafiq_api;

        CREATE TABLE rafiq_fixture.emergency_contacts (
            id uuid PRIMARY KEY,
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            position smallint CHECK (position BETWEEN 1 AND 2),
            name text CHECK (length(name) BETWEEN 1 AND 100),
            email text,
            whatsapp_number text,
            destination_version uuid NOT NULL,
            UNIQUE (driver_id, position) DEFERRABLE INITIALLY DEFERRED,
            CHECK (CASE WHEN position IS NULL THEN
                name IS NULL AND email IS NULL AND whatsapp_number IS NULL
            ELSE name IS NOT NULL AND (email IS NOT NULL OR whatsapp_number IS NOT NULL) END)
        );

        CREATE TABLE rafiq_fixture.emergency_channel_qualification (
            channel text PRIMARY KEY CHECK (channel IN ('email', 'whatsapp')),
            status text NOT NULL CHECK (status IN ('eligible', 'notQualified', 'unavailable'))
        );
        INSERT INTO rafiq_fixture.emergency_channel_qualification VALUES
            ('email', 'notQualified'), ('whatsapp', 'notQualified');

        CREATE TABLE rafiq_fixture.emergency_whatsapp_permissions (
            driver_id uuid NOT NULL REFERENCES rafiq_fixture.driver_accounts(id) ON DELETE CASCADE,
            whatsapp_number text NOT NULL CHECK (whatsapp_number ~ '^[+][1-9][0-9]{1,14}$'),
            opted_in boolean NOT NULL,
            PRIMARY KEY (driver_id, whatsapp_number)
        );

        GRANT SELECT, INSERT, UPDATE (position, name, email, whatsapp_number, destination_version)
            ON rafiq_fixture.emergency_contacts TO rafiq_api;
        GRANT SELECT ON rafiq_fixture.emergency_channel_qualification,
            rafiq_fixture.emergency_whatsapp_permissions TO rafiq_api;

        ALTER TABLE rafiq_fixture.lifecycle_events DROP CONSTRAINT lifecycle_events_kind_check;
        ALTER TABLE rafiq_fixture.lifecycle_events ADD CHECK (kind IN
            ('account', 'session', 'session_expiry', 'clip', 'identity', 'withdrawal', 'link', 'emergency_destination'));

        CREATE FUNCTION rafiq_fixture.capture_emergency_destination() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF session_user = current_user AND current_setting('rafiq.lifecycle_replay', true) = 'on' THEN
                RETURN NEW;
            END IF;
            INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
            SELECT 'emergency_destination', NEW.id::text, clerk_subject, NEW.driver_id,
                jsonb_build_object('previousVersion', OLD.destination_version,
                    'invalidatingVersion', NEW.destination_version, 'removed', NEW.position IS NULL)
            FROM rafiq_fixture.driver_accounts WHERE id = NEW.driver_id;
            RETURN NEW;
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.capture_emergency_destination() FROM PUBLIC;
        CREATE TRIGGER lifecycle_emergency_destination AFTER UPDATE OF destination_version
            ON rafiq_fixture.emergency_contacts FOR EACH ROW
            WHEN (OLD.destination_version IS DISTINCT FROM NEW.destination_version)
            EXECUTE FUNCTION rafiq_fixture.capture_emergency_destination();
    """)
    for table, actions in (("emergency_contacts", "ALL"), ("emergency_whatsapp_permissions", "SELECT")):
        op.execute(f"""
            ALTER TABLE rafiq_fixture.{table} ENABLE ROW LEVEL SECURITY;
            CREATE POLICY own_driver ON rafiq_fixture.{table} FOR {actions} TO rafiq_api
                USING (driver_id IN (
                    SELECT id FROM rafiq_fixture.driver_accounts
                    WHERE clerk_subject = current_setting('rafiq.driver_subject', true) AND NOT restricted
                ));
        """)


def downgrade():
    op.execute("""
        DROP TABLE rafiq_fixture.emergency_whatsapp_permissions,
            rafiq_fixture.emergency_channel_qualification, rafiq_fixture.emergency_contacts;
        DROP FUNCTION rafiq_fixture.capture_emergency_destination();
        DELETE FROM rafiq_fixture.lifecycle_events WHERE kind = 'emergency_destination';
        ALTER TABLE rafiq_fixture.lifecycle_events DROP CONSTRAINT lifecycle_events_kind_check;
        ALTER TABLE rafiq_fixture.lifecycle_events ADD CHECK (kind IN
            ('account', 'session', 'session_expiry', 'clip', 'identity', 'withdrawal', 'link'));
        ALTER TABLE rafiq_fixture.driver_accounts DROP COLUMN share_precise_location;
    """)
