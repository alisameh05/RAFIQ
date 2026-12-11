"""Enforce admin audit truncate guard, indexes, 90-day purge, and deleted-driver scrub routines."""

from alembic import op

revision = "0034_admin_audit"
down_revision = "0033_admin_account_lifecycle"


def upgrade():
    op.execute("""
        CREATE FUNCTION rafiq_fixture.guard_admin_audit_truncate() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog AS $$
        BEGIN
            RAISE EXCEPTION 'admin_audit_events cannot be truncated';
        END
        $$;

        CREATE TRIGGER admin_audit_no_truncate
            BEFORE TRUNCATE ON rafiq_fixture.admin_audit_events
            FOR EACH STATEMENT
            EXECUTE FUNCTION rafiq_fixture.guard_admin_audit_truncate();

        CREATE INDEX admin_audit_events_retention_idx
            ON rafiq_fixture.admin_audit_events (retention_expires_at ASC);

        CREATE INDEX admin_audit_events_target_account_idx
            ON rafiq_fixture.admin_audit_events (target_account_id)
            WHERE target_account_id IS NOT NULL;

        CREATE INDEX admin_audit_events_action_idx
            ON rafiq_fixture.admin_audit_events (action, at DESC, id DESC);

        CREATE INDEX admin_audit_events_outcome_idx
            ON rafiq_fixture.admin_audit_events (outcome, at DESC, id DESC);

        CREATE FUNCTION rafiq_fixture.m09_scrub_deleted_driver_audit(p_account_id uuid)
        RETURNS integer
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            scrubbed_count integer := 0;
        BEGIN
            IF p_account_id IS NULL THEN
                RETURN 0;
            END IF;
            PERFORM set_config('rafiq.audit_scrub', 'on', true);
            UPDATE rafiq_fixture.admin_audit_events
            SET target_reference = NULL,
                target_account_id = NULL,
                scrubbed_at = COALESCE(scrubbed_at, clock_timestamp())
            WHERE (
                target_account_id = p_account_id
                OR target_reference = ('account:' || p_account_id::text)
            )
              AND (
                target_account_id IS NOT NULL
                OR target_reference IS NOT NULL
                OR scrubbed_at IS NULL
            );
            GET DIAGNOSTICS scrubbed_count = ROW_COUNT;
            RETURN scrubbed_count;
        END
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.m09_scrub_deleted_driver_audit(uuid) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.m09_scrub_deleted_driver_audit(uuid) TO rafiq_api;

        CREATE FUNCTION rafiq_fixture.m09_purge_expired_admin_audit(p_limit integer DEFAULT 500)
        RETURNS integer
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        DECLARE
            bounded_limit integer;
            deleted_count integer := 0;
        BEGIN
            bounded_limit := GREATEST(1, LEAST(COALESCE(p_limit, 500), 5000));
            PERFORM set_config('rafiq.audit_purge', 'on', true);
            WITH expired AS (
                SELECT id
                FROM rafiq_fixture.admin_audit_events
                WHERE retention_expires_at <= clock_timestamp()
                ORDER BY retention_expires_at ASC, id ASC
                LIMIT bounded_limit
            )
            DELETE FROM rafiq_fixture.admin_audit_events AS a
            USING expired
            WHERE a.id = expired.id;
            GET DIAGNOSTICS deleted_count = ROW_COUNT;
            RETURN deleted_count;
        END
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.m09_purge_expired_admin_audit(integer) FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.m09_purge_expired_admin_audit(integer) TO rafiq_worker;

        CREATE FUNCTION rafiq_fixture.scrub_audit_on_account_deletion_event() RETURNS trigger
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, rafiq_fixture
        AS $$
        BEGIN
            IF session_user = current_user AND current_setting('rafiq.lifecycle_replay', true) = 'on' THEN
                RETURN NEW;
            END IF;
            PERFORM rafiq_fixture.m09_scrub_deleted_driver_audit(NEW.owner_id);
            RETURN NEW;
        END
        $$;

        REVOKE ALL ON FUNCTION rafiq_fixture.scrub_audit_on_account_deletion_event() FROM PUBLIC;

        CREATE TRIGGER audit_scrub_on_account_deletion
            AFTER INSERT ON rafiq_fixture.lifecycle_events
            FOR EACH ROW
            WHEN (NEW.kind = 'account' AND NEW.reason = 'deleted' AND NEW.owner_id IS NOT NULL)
            EXECUTE FUNCTION rafiq_fixture.scrub_audit_on_account_deletion_event();

        SELECT rafiq_fixture.m09_scrub_deleted_driver_audit(e.owner_id)
        FROM rafiq_fixture.lifecycle_events AS e
        WHERE e.kind = 'account' AND e.reason = 'deleted' AND e.owner_id IS NOT NULL;

        SELECT rafiq_fixture.m09_scrub_deleted_driver_audit(a.id)
        FROM rafiq_fixture.driver_accounts AS a
        JOIN rafiq_fixture.driver_identity_lifecycle AS l ON l.clerk_subject = a.clerk_subject
        WHERE l.state = 'deleted';
    """)


def downgrade():
    op.execute("""
        DROP TRIGGER IF EXISTS audit_scrub_on_account_deletion ON rafiq_fixture.lifecycle_events;
        DROP FUNCTION IF EXISTS rafiq_fixture.scrub_audit_on_account_deletion_event();
        REVOKE EXECUTE ON FUNCTION rafiq_fixture.m09_purge_expired_admin_audit(integer) FROM rafiq_worker;
        DROP FUNCTION IF EXISTS rafiq_fixture.m09_purge_expired_admin_audit(integer);
        REVOKE EXECUTE ON FUNCTION rafiq_fixture.m09_scrub_deleted_driver_audit(uuid) FROM rafiq_api;
        DROP FUNCTION IF EXISTS rafiq_fixture.m09_scrub_deleted_driver_audit(uuid);
        DROP INDEX IF EXISTS rafiq_fixture.admin_audit_events_outcome_idx;
        DROP INDEX IF EXISTS rafiq_fixture.admin_audit_events_action_idx;
        DROP INDEX IF EXISTS rafiq_fixture.admin_audit_events_target_account_idx;
        DROP INDEX IF EXISTS rafiq_fixture.admin_audit_events_retention_idx;
        DROP TRIGGER IF EXISTS admin_audit_no_truncate ON rafiq_fixture.admin_audit_events;
        DROP FUNCTION IF EXISTS rafiq_fixture.guard_admin_audit_truncate();
    """)
