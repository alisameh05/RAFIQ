"""Grant least-privilege M10 telemetry writers and a bounded operational queue snapshot.

`rafiq_worker` maintains the health signals, their series and the email channel state.
`rafiq_api` and `rafiq_callback` project emergency delivery attempts and provider receipts.
`rafiq_admin_metrics` stays read-only. The worker reads queue and purge backlogs only as
aggregate counts through `m10_operational_snapshot()`, never as job rows.
"""

from alembic import op

# Alembic stores revision IDs in varchar(32).
revision = "0038_admin_telemetry_writers"
down_revision = "0037_harden_mcp_and_reports"


def upgrade():
    op.execute("""
        GRANT SELECT, INSERT, UPDATE, DELETE ON
            rafiq_fixture.admin_health_signals,
            rafiq_fixture.admin_health_series,
            rafiq_fixture.admin_emergency_channel_state
        TO rafiq_worker;

        GRANT SELECT, INSERT, UPDATE ON
            rafiq_fixture.admin_emergency_delivery_events,
            rafiq_fixture.admin_emergency_callback_dedup
        TO rafiq_api, rafiq_callback;

        CREATE FUNCTION rafiq_fixture.m10_operational_snapshot()
        RETURNS TABLE (
            queue_depth bigint,
            oldest_pending_at timestamptz,
            report_queue_depth bigint,
            purge_overdue bigint,
            email_qualified boolean
        )
        LANGUAGE sql
        STABLE
        SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
            WITH analysis AS (
                SELECT state, updated_at AS since FROM rafiq_fixture.session_analysis_jobs
                WHERE state IN ('queued', 'processing')
                UNION ALL
                SELECT state, created_at FROM rafiq_fixture.paired_study_jobs
                WHERE state IN ('queued', 'processing')
                UNION ALL
                SELECT state, updated_at FROM rafiq_fixture.overview_jobs
                WHERE state IN ('queued', 'processing')
                UNION ALL
                SELECT state, created_at FROM rafiq_fixture.what_if_runs
                WHERE state IN ('queued', 'processing')
            ), reports AS (
                SELECT CASE WHEN state IN ('queued', 'publicationQueued') THEN 'queued' ELSE 'processing' END AS state,
                       created_at AS since
                FROM rafiq_fixture.mcp_report_jobs
                WHERE terminal_reason IS NULL
                  AND state IN ('queued', 'processing', 'publicationQueued', 'publishing')
                UNION ALL
                SELECT state, updated_at FROM rafiq_fixture.mcp_report_exports
                WHERE state IN ('queued', 'processing')
            )
            SELECT
                (SELECT count(*) FROM analysis),
                (SELECT min(since) FROM (
                    SELECT since FROM analysis WHERE state = 'queued'
                    UNION ALL
                    SELECT since FROM reports WHERE state = 'queued'
                ) AS waiting),
                (SELECT count(*) FROM reports),
                (SELECT count(*) FROM rafiq_fixture.lifecycle_events
                 WHERE active_purged_at IS NULL AND deadline <= clock_timestamp()),
                EXISTS (
                    SELECT 1 FROM rafiq_fixture.emergency_channel_qualification
                    WHERE channel = 'email' AND status = 'eligible'
                )
        $$;
        REVOKE ALL ON FUNCTION rafiq_fixture.m10_operational_snapshot() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION rafiq_fixture.m10_operational_snapshot() TO rafiq_worker;

        -- Project Resend attempts made before this revision once, so A04 counts start complete.
        INSERT INTO rafiq_fixture.admin_emergency_delivery_events
            (channel, attempt_id, created_at, accepted_at, terminal_state, terminal_at, last_event_id)
        SELECT 'email', a.id, a.claimed_at, a.accepted_at,
               COALESCE(a.terminal_state, CASE WHEN a.resend_rejected_at IS NOT NULL THEN 'failed' END),
               COALESCE(a.terminal_at, a.resend_rejected_at),
               'backfill:0038'
        FROM rafiq_fixture.emergency_attempts AS a
        WHERE a.uses_resend AND a.channel = 'email'
        ON CONFLICT (channel, attempt_id) DO NOTHING;
    """)


def downgrade():
    raise RuntimeError("Preserve administration telemetry grants and repair forward")
