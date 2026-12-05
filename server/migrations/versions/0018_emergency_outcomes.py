"""Persist ordered dispatch and signed synthetic delivery evidence."""

from alembic import op

revision = "0018_emergency_outcomes"
down_revision = "0017_emergency_dispatch"


def upgrade():
    op.execute("""
        ALTER TABLE rafiq_fixture.emergency_sequences
            ADD COLUMN targets jsonb,
            ADD COLUMN closed_at timestamptz;
        UPDATE rafiq_fixture.emergency_sequences SET closed_at = clock_timestamp()
            WHERE invalidated_at IS NULL;
        GRANT UPDATE (targets) ON rafiq_fixture.emergency_sequences TO rafiq_api;

        ALTER TABLE rafiq_fixture.emergency_attempts
            ADD COLUMN terminal_state text CHECK (terminal_state IN ('delivered', 'failed')),
            ADD COLUMN terminal_at timestamptz;
        CREATE TABLE rafiq_fixture.emergency_provider_events (
            channel text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
            event_id text NOT NULL,
            attempt_id uuid NOT NULL REFERENCES rafiq_fixture.emergency_attempts(id) ON DELETE CASCADE,
            state text NOT NULL CHECK (state IN ('accepted', 'delivered', 'failed')),
            occurred_at timestamptz NOT NULL,
            PRIMARY KEY (channel, event_id)
        );
        CREATE INDEX emergency_provider_events_attempt ON rafiq_fixture.emergency_provider_events (attempt_id);
        ALTER TABLE rafiq_fixture.emergency_provider_events ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_attempt ON rafiq_fixture.emergency_provider_events TO rafiq_api
            USING (attempt_id IN (SELECT id FROM rafiq_fixture.emergency_attempts));
        GRANT SELECT ON rafiq_fixture.emergency_provider_events TO rafiq_api;

        CREATE FUNCTION rafiq_fixture.record_emergency_event(
            receipt_channel text, receipt_id text, receipt_attempt uuid, receipt_session uuid,
            receipt_state text, receipt_at timestamptz
        ) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        DECLARE
            attempt rafiq_fixture.emergency_attempts%ROWTYPE;
        BEGIN
            -- Share the dispatch transaction's session fence. A receipt can stop
            -- the next provider call even after its claim was committed.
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
                WHERE id = receipt_attempt AND session_id = receipt_session AND channel = receipt_channel;
            IF NOT FOUND OR receipt_at < attempt.claimed_at THEN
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
        REVOKE ALL ON FUNCTION rafiq_fixture.record_emergency_event(text, text, uuid, uuid, text, timestamptz) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.record_emergency_event(text, text, uuid, uuid, text, timestamptz)
            TO rafiq_callback;
    """)


def downgrade():
    raise RuntimeError("Preserve provider evidence and repair forward")
