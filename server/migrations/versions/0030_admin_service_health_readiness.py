"""Add bounded M10 telemetry projections, release readiness registry, and read-only metrics role grants."""

from alembic import op

revision = "0030_admin_service_health_readiness"
down_revision = "0029_admin_workspace"


def upgrade():
    op.execute("""
        GRANT SELECT ON rafiq_fixture.alembic_version TO rafiq_admin_metrics;

        CREATE TABLE rafiq_fixture.admin_health_signals (
            signal text PRIMARY KEY CHECK (signal IN (
                'frontendAvailability', 'apiAvailability', 'apiLatencyP95', 'apiErrorRate',
                'queueDepth', 'oldestPendingJob', 'uploadOutcomes', 'syncOutcomes',
                'storageUsed', 'storageLimit', 'backupLag', 'purgeOverdue',
                'reportQueueDepth', 'lastSuccessfulBackup', 'workerAvailability'
            )),
            last_sample_at timestamptz,
            as_of timestamptz,
            reading_status text NOT NULL CHECK (reading_status IN ('available', 'unavailable', 'suppressed', 'incomplete')),
            reading_value double precision,
            reading_unit text NOT NULL CHECK (length(reading_unit) BETWEEN 1 AND 50),
            reading_denominator double precision CHECK (reading_denominator IS NULL OR reading_denominator >= 0),
            reading_sample_size integer CHECK (reading_sample_size IS NULL OR reading_sample_size >= 0),
            reading_reason text CHECK (reading_reason IS NULL OR reading_reason IN (
                'expired', 'deleted', 'revoked', 'ineligible', 'storageLimit', 'transferInterrupted',
                'sourceUnavailable', 'insufficientData', 'incompatibleVersions', 'lowCoverage',
                'suppressed', 'incomplete', 'dependencyUnavailable', 'notQualified'
            )),
            source_outage_confirmed boolean NOT NULL DEFAULT false,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE TABLE rafiq_fixture.admin_health_series (
            signal text NOT NULL REFERENCES rafiq_fixture.admin_health_signals(signal) ON DELETE CASCADE,
            bucket_at timestamptz NOT NULL,
            reading_status text NOT NULL CHECK (reading_status IN ('available', 'unavailable', 'suppressed', 'incomplete')),
            reading_value double precision,
            reading_unit text NOT NULL CHECK (length(reading_unit) BETWEEN 1 AND 50),
            reading_denominator double precision CHECK (reading_denominator IS NULL OR reading_denominator >= 0),
            reading_sample_size integer CHECK (reading_sample_size IS NULL OR reading_sample_size >= 0),
            reading_reason text CHECK (reading_reason IS NULL OR reading_reason IN (
                'expired', 'deleted', 'revoked', 'ineligible', 'storageLimit', 'transferInterrupted',
                'sourceUnavailable', 'insufficientData', 'incompatibleVersions', 'lowCoverage',
                'suppressed', 'incomplete', 'dependencyUnavailable', 'notQualified'
            )),
            PRIMARY KEY (signal, bucket_at)
        );

        CREATE INDEX admin_health_series_lookup_idx
            ON rafiq_fixture.admin_health_series (signal, bucket_at DESC);

        CREATE TABLE rafiq_fixture.admin_emergency_channel_state (
            channel text PRIMARY KEY CHECK (channel IN ('email')),
            qualification text NOT NULL CHECK (qualification IN ('qualified', 'notQualified')),
            telemetry_complete boolean NOT NULL DEFAULT true,
            last_sample_at timestamptz,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE TABLE rafiq_fixture.admin_emergency_delivery_events (
            channel text NOT NULL CHECK (channel IN ('email')),
            attempt_id uuid NOT NULL,
            created_at timestamptz NOT NULL,
            accepted_at timestamptz,
            terminal_state text CHECK (terminal_state IN ('delivered', 'failed')),
            terminal_at timestamptz,
            last_event_id text,
            PRIMARY KEY (channel, attempt_id)
        );

        CREATE INDEX admin_emergency_delivery_window_idx
            ON rafiq_fixture.admin_emergency_delivery_events (channel, created_at DESC);

        CREATE TABLE rafiq_fixture.admin_emergency_callback_dedup (
            channel text NOT NULL CHECK (channel IN ('email')),
            event_id text NOT NULL,
            attempt_id uuid NOT NULL,
            state text NOT NULL CHECK (state IN ('accepted', 'delivered', 'failed')),
            occurred_at timestamptz NOT NULL,
            PRIMARY KEY (channel, event_id)
        );

        CREATE TABLE rafiq_fixture.admin_release_gates (
            gate_id text PRIMARY KEY CHECK (length(gate_id) BETWEEN 1 AND 128),
            display_order integer NOT NULL CHECK (display_order >= 0),
            status text NOT NULL CHECK (status IN ('passed', 'failed', 'pending')),
            last_verified_at timestamptz,
            evidence_reference text CHECK (
                evidence_reference IS NULL OR (
                    length(evidence_reference) BETWEEN 1 AND 300
                    AND evidence_reference ~ '^(https://|/)'
                )
            ),
            supporting_detail text CHECK (supporting_detail IS NULL OR length(supporting_detail) BETWEEN 1 AND 500),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE INDEX admin_release_gates_order_idx
            ON rafiq_fixture.admin_release_gates (display_order ASC, gate_id ASC);

        GRANT SELECT ON
            rafiq_fixture.admin_health_signals,
            rafiq_fixture.admin_health_series,
            rafiq_fixture.admin_emergency_channel_state,
            rafiq_fixture.admin_emergency_delivery_events,
            rafiq_fixture.admin_release_gates
        TO rafiq_admin_metrics;
    """)


def downgrade():
    raise RuntimeError("Preserve administration telemetry and release readiness schema and repair forward")
