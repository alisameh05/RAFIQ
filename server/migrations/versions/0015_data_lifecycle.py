"""Keep DAT-03 authority and purge receipts outside application data restores."""

from alembic import op

revision = "0015_data_lifecycle"
down_revision = "0014_clip_playback"

MANAGED = (
    "driver_accounts", "driver_identity_lifecycle", "clerk_callback_receipts", "workspace_links",
    "sessions", "session_incidents", "clips", "device_keys", "session_items", "sync_receipts",
    "analytics_results",
)


def upgrade():
    op.execute("ALTER TABLE rafiq_fixture.sessions ADD COLUMN deleted_at timestamptz")
    op.execute("""
        CREATE TABLE rafiq_fixture.lifecycle_recovery (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            closed boolean NOT NULL DEFAULT false,
            replayed_through bigint NOT NULL DEFAULT 0
        );
        INSERT INTO rafiq_fixture.lifecycle_recovery DEFAULT VALUES;
        GRANT SELECT ON rafiq_fixture.lifecycle_recovery TO rafiq_api, rafiq_callback;
        CREATE TABLE rafiq_fixture.lifecycle_events (
            sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            kind text NOT NULL CHECK (kind IN ('account', 'session', 'session_expiry', 'clip', 'identity', 'withdrawal', 'link')),
            reference text NOT NULL,
            actor text NOT NULL,
            owner_id uuid,
            source_id uuid,
            reason text CHECK (reason IN ('deleted', 'expired', 'withdrawn')),
            effective_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            state jsonb,
            purge_attempts integer NOT NULL DEFAULT 0,
            active_purged_at timestamptz,
            active_purge_failed_at timestamptz,
            deadline timestamptz GENERATED ALWAYS AS
                (CASE WHEN reason IS NOT NULL THEN (effective_at AT TIME ZONE 'UTC' + interval '30 days')
                    AT TIME ZONE 'UTC' END) STORED
        );
        CREATE UNIQUE INDEX lifecycle_receipt ON rafiq_fixture.lifecycle_events (kind, reference, actor)
            WHERE kind IN ('account', 'session', 'clip');
        CREATE INDEX lifecycle_clip_source ON rafiq_fixture.lifecycle_events (actor, source_id)
            WHERE kind = 'clip';
        CREATE INDEX lifecycle_session_expiry ON rafiq_fixture.lifecycle_events (reference, effective_at)
            WHERE kind = 'session_expiry';
        CREATE INDEX lifecycle_purge_pending ON rafiq_fixture.lifecycle_events (deadline, sequence)
            WHERE deadline IS NOT NULL AND active_purged_at IS NULL;
        ALTER TABLE rafiq_fixture.lifecycle_events ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own_lifecycle ON rafiq_fixture.lifecycle_events FOR ALL TO rafiq_api
            USING (actor = current_setting('rafiq.driver_subject', true))
            WITH CHECK (actor = current_setting('rafiq.driver_subject', true)
                AND reason = 'deleted'
                AND EXISTS (SELECT 1 FROM rafiq_fixture.driver_accounts AS a
                    WHERE a.id = owner_id AND a.clerk_subject = actor AND NOT a.restricted)
                AND CASE kind
                    WHEN 'account' THEN reference = actor AND source_id IS NULL
                    WHEN 'session' THEN source_id IS NULL AND EXISTS (
                        SELECT 1 FROM rafiq_fixture.sessions AS s WHERE s.id::text = reference
                            AND s.driver_id = owner_id AND s.deleted_at IS NOT NULL)
                    WHEN 'clip' THEN EXISTS (
                        SELECT 1 FROM rafiq_fixture.clips AS c WHERE c.id::text = reference
                            AND c.driver_id = owner_id AND c.incident_id = source_id AND c.deleted_at IS NOT NULL)
                    ELSE false
                END);
        GRANT SELECT ON rafiq_fixture.lifecycle_events TO rafiq_api;
        GRANT INSERT (kind, reference, actor, owner_id, source_id, reason, effective_at)
            ON rafiq_fixture.lifecycle_events TO rafiq_api;
        CREATE INDEX sessions_retention_idx ON rafiq_fixture.sessions (ended_at)
            WHERE ended_at IS NOT NULL AND deleted_at IS NULL;
        CREATE INDEX clips_retention_idx ON rafiq_fixture.clips (expires_at) WHERE deleted_at IS NULL;
    """)
    for table in MANAGED:
        # The migration principal can run the isolated recovery and disposal operator.
        op.execute(f"""
            CREATE POLICY lifecycle_operator ON rafiq_fixture.{table}
            FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true)
        """)
    op.execute("""
        UPDATE rafiq_fixture.clips
        SET expires_at = captured_at + interval '168 hours'
        WHERE deleted_at IS NULL AND published_at IS NOT NULL
          AND expires_at <> captured_at + interval '168 hours';
        CREATE FUNCTION rafiq_fixture.capture_lifecycle_event() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
        BEGIN
            IF session_user = current_user AND current_setting('rafiq.lifecycle_replay', true) = 'on' THEN
                RETURN NEW;
            END IF;
            IF TG_TABLE_NAME = 'driver_identity_lifecycle' THEN
                INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, state)
                VALUES ('identity', NEW.clerk_subject, NEW.clerk_subject, to_jsonb(NEW));
                IF NEW.state = 'deleted' THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason)
                    SELECT 'account', NEW.clerk_subject, NEW.clerk_subject, id, 'deleted'
                    FROM rafiq_fixture.driver_accounts WHERE clerk_subject = NEW.clerk_subject
                    ON CONFLICT DO NOTHING;
                END IF;
            ELSIF TG_TABLE_NAME = 'driver_accounts' THEN
                IF NEW.recording_withdrawal_revision > OLD.recording_withdrawal_revision THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                    VALUES ('withdrawal', NEW.id::text, NEW.clerk_subject, NEW.id,
                        jsonb_build_object('revision', NEW.recording_withdrawal_revision));
                END IF;
            ELSIF TG_TABLE_NAME = 'sessions' THEN
                IF NEW.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at THEN
                    INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, effective_at)
                    SELECT 'session_expiry', NEW.id::text, clerk_subject, id, NEW.ended_at + interval '2160 hours'
                    FROM rafiq_fixture.driver_accounts WHERE id = NEW.driver_id;
                END IF;
            ELSIF NEW.deleted_at IS NOT NULL THEN
                INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason, effective_at)
                SELECT 'link', NEW.id::text, clerk_subject, NEW.driver_id, 'deleted', NEW.deleted_at
                FROM rafiq_fixture.driver_accounts WHERE id = NEW.driver_id;
            END IF;
            RETURN NEW;
        END
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.capture_lifecycle_event() FROM PUBLIC;
        CREATE TRIGGER lifecycle_identity AFTER INSERT OR UPDATE ON rafiq_fixture.driver_identity_lifecycle
            FOR EACH ROW EXECUTE FUNCTION rafiq_fixture.capture_lifecycle_event();
        CREATE TRIGGER lifecycle_withdrawal AFTER UPDATE OF recording_withdrawal_revision
            ON rafiq_fixture.driver_accounts FOR EACH ROW
            EXECUTE FUNCTION rafiq_fixture.capture_lifecycle_event();
        CREATE TRIGGER lifecycle_link AFTER INSERT OR UPDATE OF deleted_at ON rafiq_fixture.workspace_links
            FOR EACH ROW EXECUTE FUNCTION rafiq_fixture.capture_lifecycle_event();
        CREATE TRIGGER lifecycle_session_end AFTER UPDATE OF ended_at ON rafiq_fixture.sessions
            FOR EACH ROW EXECUTE FUNCTION rafiq_fixture.capture_lifecycle_event();
        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, state)
            SELECT 'identity', clerk_subject, clerk_subject, to_jsonb(identity)
            FROM rafiq_fixture.driver_identity_lifecycle AS identity;
        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason)
            SELECT 'account', a.clerk_subject, a.clerk_subject, a.id, 'deleted'
            FROM rafiq_fixture.driver_accounts AS a
            JOIN rafiq_fixture.driver_identity_lifecycle AS i USING (clerk_subject)
            WHERE i.state = 'deleted';
        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, source_id, reason, effective_at)
            SELECT 'clip', clips.id::text, clerk_subject, driver_id, incident_id, 'deleted', deleted_at
            FROM rafiq_fixture.clips JOIN rafiq_fixture.driver_accounts AS account ON account.id = driver_id
            WHERE deleted_at IS NOT NULL;
        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason, effective_at)
            SELECT 'link', link.id::text, clerk_subject, driver_id, 'deleted', deleted_at
            FROM rafiq_fixture.workspace_links AS link
            JOIN rafiq_fixture.driver_accounts AS account ON account.id = driver_id
            WHERE deleted_at IS NOT NULL;
        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, effective_at)
            SELECT 'session_expiry', s.id::text, clerk_subject, driver_id, ended_at + interval '2160 hours'
            FROM rafiq_fixture.sessions AS s
            JOIN rafiq_fixture.driver_accounts AS account ON account.id = driver_id WHERE ended_at IS NOT NULL;
    """)


def downgrade():
    raise RuntimeError("Preserve DAT-03 authority and repair forward with the account gateway closed")
