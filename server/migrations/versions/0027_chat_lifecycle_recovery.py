"""Record chat connection invalidations and account restrictions for DAT-03 restore replay."""

from alembic import op

revision = "0027_chat_lifecycle_recovery"
down_revision = "0026_optional_chat_connections"


def upgrade():
    op.execute("""
        DO $$
        DECLARE
            entry record;
        BEGIN
            FOR entry IN
                SELECT c.conname AS constraint_name
                FROM pg_constraint c
                JOIN pg_namespace n ON n.oid = c.connamespace
                WHERE n.nspname = 'rafiq_fixture'
                  AND c.conrelid = 'rafiq_fixture.lifecycle_events'::regclass
                  AND c.contype = 'c'
                  AND pg_get_constraintdef(c.oid) LIKE '%emergency_destination%'
            LOOP
                EXECUTE format(
                    'ALTER TABLE rafiq_fixture.lifecycle_events DROP CONSTRAINT %I',
                    entry.constraint_name
                );
            END LOOP;
        END
        $$;

        ALTER TABLE rafiq_fixture.lifecycle_events
            ADD CONSTRAINT lifecycle_events_kind_check CHECK (kind IN (
                'account',
                'session',
                'session_expiry',
                'clip',
                'identity',
                'withdrawal',
                'link',
                'emergency_destination',
                'chat_connection',
                'account_restriction'
            ));

        CREATE FUNCTION rafiq_fixture.capture_chat_lifecycle_event() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF session_user = current_user AND current_setting('rafiq.lifecycle_replay', true) = 'on' THEN
                RETURN NEW;
            END IF;

            IF TG_TABLE_NAME = 'driver_accounts' THEN
                IF NEW.restricted IS DISTINCT FROM OLD.restricted THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                    VALUES (
                        'account_restriction',
                        NEW.id::text,
                        NEW.clerk_subject,
                        NEW.id,
                        jsonb_build_object('restricted', NEW.restricted)
                    );
                END IF;
                RETURN NEW;
            END IF;

            IF TG_TABLE_NAME = 'chat_connections' THEN
                IF NEW.connection_status = 'disconnected' AND OLD.connection_status IS DISTINCT FROM 'disconnected' THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                    SELECT
                        'chat_connection',
                        NEW.driver_id::text || ':' || NEW.provider,
                        a.clerk_subject,
                        NEW.driver_id,
                        jsonb_build_object(
                            'provider', NEW.provider,
                            'action', 'disconnect',
                            'generation', NEW.credential_generation
                        )
                    FROM rafiq_fixture.driver_accounts AS a
                    WHERE a.id = NEW.driver_id;
                    RETURN NEW;
                END IF;

                IF NEW.connection_status = 'expired' AND OLD.connection_status IS DISTINCT FROM 'expired' THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                    SELECT
                        'chat_connection',
                        NEW.driver_id::text || ':' || NEW.provider,
                        a.clerk_subject,
                        NEW.driver_id,
                        jsonb_build_object(
                            'provider', NEW.provider,
                            'action', 'expire',
                            'generation', NEW.credential_generation
                        )
                    FROM rafiq_fixture.driver_accounts AS a
                    WHERE a.id = NEW.driver_id;
                END IF;

                IF NEW.consent_decision = 'revoked' AND OLD.consent_decision IS DISTINCT FROM 'revoked' THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                    SELECT
                        'chat_connection',
                        NEW.driver_id::text || ':' || NEW.provider,
                        a.clerk_subject,
                        NEW.driver_id,
                        jsonb_build_object(
                            'provider', NEW.provider,
                            'action', 'revoke',
                            'generation', NEW.credential_generation
                        )
                    FROM rafiq_fixture.driver_accounts AS a
                    WHERE a.id = NEW.driver_id;
                END IF;
            END IF;
            RETURN NEW;
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.capture_chat_lifecycle_event() FROM PUBLIC;

        CREATE TRIGGER lifecycle_account_restriction
            AFTER UPDATE OF restricted ON rafiq_fixture.driver_accounts
            FOR EACH ROW
            WHEN (OLD.restricted IS DISTINCT FROM NEW.restricted)
            EXECUTE FUNCTION rafiq_fixture.capture_chat_lifecycle_event();

        CREATE TRIGGER lifecycle_chat_connection
            AFTER UPDATE OF connection_status, consent_decision ON rafiq_fixture.chat_connections
            FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.capture_chat_lifecycle_event();

        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
            SELECT 'account_restriction', id::text, clerk_subject, id, jsonb_build_object('restricted', restricted)
            FROM rafiq_fixture.driver_accounts
            WHERE restricted;

        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
            SELECT
                'chat_connection',
                c.driver_id::text || ':' || c.provider,
                a.clerk_subject,
                c.driver_id,
                jsonb_build_object(
                    'provider', c.provider,
                    'action', CASE
                        WHEN c.connection_status = 'disconnected' THEN 'disconnect'
                        WHEN c.connection_status = 'expired' THEN 'expire'
                        ELSE 'revoke'
                    END,
                    'generation', c.credential_generation
                )
            FROM rafiq_fixture.chat_connections AS c
            JOIN rafiq_fixture.driver_accounts AS a ON a.id = c.driver_id
            WHERE c.connection_status IN ('disconnected', 'expired') OR c.consent_decision = 'revoked';

        GRANT DELETE ON rafiq_fixture.chat_link_states TO rafiq_api;
    """)


def downgrade():
    raise RuntimeError("Preserve chat lifecycle receipts and repair forward")
