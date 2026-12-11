"""Add restricted M09/M10 adoption fact projection, anonymous published buckets, and leased adoption jobs."""

from alembic import op

revision = "0030_admin_adoption"
down_revision = "0029_admin_workspace"


def upgrade():
    op.execute("""
        CREATE TABLE rafiq_fixture.adoption_facts (
            driver_key text PRIMARY KEY CHECK (length(driver_key) BETWEEN 1 AND 128),
            signup_at timestamptz NOT NULL,
            verified_at timestamptz,
            retention_expires_at timestamptz NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE INDEX adoption_facts_signup_idx
            ON rafiq_fixture.adoption_facts (signup_at ASC, driver_key ASC);
        CREATE INDEX adoption_facts_expiry_idx
            ON rafiq_fixture.adoption_facts (retention_expires_at ASC);

        CREATE TABLE rafiq_fixture.adoption_completion_facts (
            session_id uuid PRIMARY KEY,
            driver_key text NOT NULL REFERENCES rafiq_fixture.adoption_facts(driver_key) ON DELETE CASCADE,
            ended_at timestamptz NOT NULL,
            durable_synced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            retention_expires_at timestamptz NOT NULL
        );

        CREATE INDEX adoption_completion_facts_ended_idx
            ON rafiq_fixture.adoption_completion_facts (ended_at ASC, session_id ASC);
        CREATE INDEX adoption_completion_facts_driver_idx
            ON rafiq_fixture.adoption_completion_facts (driver_key, ended_at ASC);

        CREATE TABLE rafiq_fixture.adoption_published_buckets (
            bucket_granularity text NOT NULL CHECK (bucket_granularity IN ('day', 'week')),
            time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 80),
            bucket_from date NOT NULL,
            bucket_through date NOT NULL,
            active_drivers jsonb NOT NULL,
            completed_sessions jsonb NOT NULL,
            publication_revision text NOT NULL CHECK (length(publication_revision) BETWEEN 1 AND 64),
            coverage_through timestamptz,
            published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (bucket_granularity, time_zone, bucket_from, bucket_through)
        );

        CREATE TABLE rafiq_fixture.adoption_jobs (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            request jsonb NOT NULL,
            status text NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed')),
            generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
            lease_until timestamptz,
            input_revision text NOT NULL CHECK (length(input_revision) BETWEEN 1 AND 128),
            result jsonb,
            error jsonb,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE TABLE rafiq_fixture.adoption_publication_revisions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            publication_revision text NOT NULL UNIQUE CHECK (length(publication_revision) BETWEEN 1 AND 64),
            time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 80),
            range_kind text NOT NULL CHECK (range_kind IN ('last7Days', 'last30Days', 'allHistory', 'custom')),
            range_from date,
            range_through date,
            coverage_through timestamptz,
            result jsonb NOT NULL,
            published_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );

        CREATE INDEX adoption_publication_revisions_tz_idx
            ON rafiq_fixture.adoption_publication_revisions (time_zone, published_at DESC);

        GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.adoption_facts TO rafiq_api;
        GRANT SELECT, INSERT, UPDATE, DELETE ON rafiq_fixture.adoption_completion_facts TO rafiq_api;

        GRANT SELECT, DELETE ON rafiq_fixture.adoption_facts TO rafiq_worker;
        GRANT SELECT, DELETE ON rafiq_fixture.adoption_completion_facts TO rafiq_worker;
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.adoption_published_buckets TO rafiq_worker;
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.adoption_jobs TO rafiq_worker;
        GRANT SELECT, INSERT ON rafiq_fixture.adoption_publication_revisions TO rafiq_worker;

        GRANT SELECT, DELETE ON rafiq_fixture.adoption_facts TO rafiq_admin_auth;
        GRANT SELECT, DELETE ON rafiq_fixture.adoption_completion_facts TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.adoption_published_buckets TO rafiq_admin_auth;
        GRANT SELECT, INSERT, UPDATE ON rafiq_fixture.adoption_jobs TO rafiq_admin_auth;
        GRANT SELECT, INSERT ON rafiq_fixture.adoption_publication_revisions TO rafiq_admin_auth;
    """)


def downgrade():
    raise RuntimeError("Preserve adoption schema and published aggregates and repair forward")
