"""Bind Resend message identities to their durable email attempts."""

from alembic import op

revision = "0019_resend_alert"
down_revision = "0018_emergency_outcomes"


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.emergency_attempts
            ADD COLUMN uses_resend boolean NOT NULL DEFAULT false,
            ADD COLUMN resend_message_id uuid UNIQUE,
            ADD COLUMN resend_rejected_at timestamptz,
            ADD CONSTRAINT emergency_resend_email_only
                CHECK (NOT uses_resend OR channel = 'email');
        GRANT UPDATE (uses_resend, resend_message_id, resend_rejected_at)
            ON rafiq_fixture.emergency_attempts TO rafiq_api;

        CREATE FUNCTION rafiq_fixture.apply_emergency_event(
            receipt_channel text, receipt_id text, receipt_attempt uuid, receipt_session uuid,
            receipt_state text, receipt_at timestamptz, from_resend boolean
        ) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        DECLARE
            attempt rafiq_fixture.emergency_attempts%ROWTYPE;
            clock_skew interval := CASE WHEN from_resend THEN interval '5 seconds' ELSE interval '0 seconds' END;
        BEGIN
            -- Use the same session fence as dispatch and respect deletion and retention.
            PERFORM s.id FROM rafiq_fixture.sessions s
                WHERE s.id = receipt_session AND s.deleted_at IS NULL
                    AND (s.ended_at IS NULL OR s.ended_at + interval '2160 hours' > clock_timestamp())
                    AND NOT EXISTS (
                        SELECT 1 FROM rafiq_fixture.lifecycle_events e
                        WHERE (e.owner_id = s.driver_id AND e.kind = 'account' AND e.reason = 'deleted')
                            OR (e.reference = s.id::text AND e.kind = 'session_expiry'
                                AND e.owner_id = s.driver_id AND e.effective_at <= clock_timestamp())
                    )
                FOR UPDATE;
            IF NOT FOUND THEN
                RETURN 'unrelated';
            END IF;
            SELECT * INTO attempt FROM rafiq_fixture.emergency_attempts
                WHERE id = receipt_attempt AND session_id = receipt_session AND channel = receipt_channel
                    AND uses_resend = from_resend;
            IF NOT FOUND OR receipt_at < attempt.claimed_at - clock_skew THEN
                RETURN 'unrelated';
            END IF;

            INSERT INTO rafiq_fixture.emergency_provider_events
                (channel, event_id, attempt_id, state, occurred_at)
            VALUES (receipt_channel, receipt_id, receipt_attempt, receipt_state, receipt_at)
            ON CONFLICT (channel, event_id) DO NOTHING;
            IF NOT FOUND THEN
                IF EXISTS (
                    SELECT 1 FROM rafiq_fixture.emergency_provider_events
                    WHERE channel = receipt_channel AND event_id = receipt_id AND attempt_id = receipt_attempt
                        AND state = receipt_state AND occurred_at = receipt_at
                ) THEN
                    RETURN 'stored';
                END IF;
                RETURN 'conflict';
            END IF;

            IF receipt_state = 'accepted' THEN
                UPDATE rafiq_fixture.emergency_attempts SET accepted_at = LEAST(accepted_at, receipt_at)
                    WHERE id = receipt_attempt;
            ELSIF attempt.terminal_at IS NULL OR receipt_at > attempt.terminal_at
                OR (receipt_at = attempt.terminal_at AND receipt_state = 'delivered') THEN
                UPDATE rafiq_fixture.emergency_attempts SET terminal_state = receipt_state, terminal_at = receipt_at
                    WHERE id = receipt_attempt;
            END IF;
            IF receipt_state = 'delivered' THEN
                UPDATE rafiq_fixture.emergency_sequences SET closed_at = clock_timestamp()
                    WHERE session_id = receipt_session AND id = attempt.sequence_id AND closed_at IS NULL;
            END IF;
            RETURN 'stored';
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.apply_emergency_event(text, text, uuid, uuid, text, timestamptz, boolean)
            FROM PUBLIC;

        CREATE OR REPLACE FUNCTION rafiq_fixture.record_emergency_event(
            receipt_channel text, receipt_id text, receipt_attempt uuid, receipt_session uuid,
            receipt_state text, receipt_at timestamptz
        ) RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
            SELECT rafiq_fixture.apply_emergency_event(
                receipt_channel, receipt_id, receipt_attempt, receipt_session, receipt_state, receipt_at, false
            )
        $$;

        CREATE FUNCTION rafiq_fixture.record_resend_event(
            receipt_id text, receipt_attempt uuid, message_id uuid,
            receipt_state text, receipt_at timestamptz
        ) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        DECLARE
            session_ref uuid;
            result text;
        BEGIN
            SELECT session_id INTO session_ref FROM rafiq_fixture.emergency_attempts
                WHERE id = receipt_attempt AND uses_resend;
            IF NOT FOUND THEN
                RETURN 'unrelated';
            END IF;
            result := rafiq_fixture.apply_emergency_event(
                'email', 'resend:' || receipt_id, receipt_attempt, session_ref, receipt_state, receipt_at, true
            );
            IF result <> 'stored' THEN
                RETURN result;
            END IF;
            UPDATE rafiq_fixture.emergency_attempts SET resend_message_id = message_id
                WHERE id = receipt_attempt AND (resend_message_id IS NULL OR resend_message_id = message_id);
            IF NOT FOUND THEN
                RAISE unique_violation USING MESSAGE = 'Conflicting Resend message ID';
            END IF;
            RETURN 'stored';
        EXCEPTION WHEN unique_violation THEN
            -- Roll back the event and any attempt transition when correlation conflicts.
            RETURN 'conflict';
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.record_resend_event(text, uuid, uuid, text, timestamptz)
            FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.record_resend_event(text, uuid, uuid, text, timestamptz)
            TO rafiq_callback;
    """)


def downgrade():
    raise RuntimeError("Preserve provider evidence and repair forward")
