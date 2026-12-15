-- Idempotent bootstrap for cloud Supabase PostgreSQL (`local-live` mode).
-- Run once as the Supabase `postgres` role in the Supabase SQL Editor or via psql,
-- replacing each `REPLACE_WITH_*` password placeholder before executing.
-- Safe to run on Supabase (skips Supabase-only storage/role steps on vanilla PostgreSQL).

BEGIN;

DO $$
DECLARE
    group_role text;
    login_role text;
BEGIN
    IF current_setting('server_version_num')::integer < 160000 THEN
        RAISE EXCEPTION 'PostgreSQL 16 or newer is required for per-membership options';
    END IF;

    -- Refuse a schema left by another environment (for example hosted validation): its objects
    -- belong to another migration role, so `rafiq_local_migration` could never migrate them.
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'rafiq_fixture'
          AND c.relowner IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = 'rafiq_local_migration')
    ) THEN
        RAISE EXCEPTION 'rafiq_fixture already holds objects owned by another role'
            USING HINT = 'Use a dedicated Supabase project for local-live; do not reuse a hosted-validation database.';
    END IF;

    FOREACH group_role IN ARRAY ARRAY[
        'rafiq_migrate',
        'rafiq_api',
        'rafiq_worker',
        'rafiq_callback',
        'rafiq_admin_auth',
        'rafiq_admin_support',
        'rafiq_admin_metrics'
    ] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
            EXECUTE format(
                'CREATE ROLE %I NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
                group_role
            );
        END IF;
    END LOOP;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_migration') THEN
        CREATE ROLE rafiq_local_migration LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_MIGRATION_PASSWORD';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_api') THEN
        CREATE ROLE rafiq_local_api LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_API_PASSWORD';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_worker') THEN
        CREATE ROLE rafiq_local_worker LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_WORKER_PASSWORD';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_callback') THEN
        CREATE ROLE rafiq_local_callback LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_CALLBACK_PASSWORD';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_admin_auth') THEN
        CREATE ROLE rafiq_local_admin_auth LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_ADMIN_AUTH_PASSWORD';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_admin_support') THEN
        CREATE ROLE rafiq_local_admin_support LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_ADMIN_SUPPORT_PASSWORD';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rafiq_local_admin_metrics') THEN
        CREATE ROLE rafiq_local_admin_metrics LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
            PASSWORD 'REPLACE_WITH_ADMIN_METRICS_PASSWORD';
    END IF;

    FOREACH login_role IN ARRAY ARRAY[
        'rafiq_local_migration',
        'rafiq_local_api',
        'rafiq_local_worker',
        'rafiq_local_callback',
        'rafiq_local_admin_auth',
        'rafiq_local_admin_support',
        'rafiq_local_admin_metrics'
    ] LOOP
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), login_role);
    END LOOP;
END $$;

GRANT rafiq_migrate TO rafiq_local_migration WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT rafiq_api TO rafiq_local_api WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT rafiq_worker TO rafiq_local_worker WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT rafiq_callback TO rafiq_local_callback WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT rafiq_admin_auth TO rafiq_local_admin_auth WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT rafiq_admin_support TO rafiq_local_admin_support WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT rafiq_admin_metrics TO rafiq_local_admin_metrics WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;

-- Supavisor session pooler ignores startup -c options, so bind statement_timeout per role.
-- `fixture.database.engine_for` raises api and callback to 15 seconds on each connection, and ends their
-- transactions after 60 idle seconds.
ALTER ROLE rafiq_local_api SET statement_timeout = '5000';
ALTER ROLE rafiq_local_worker SET statement_timeout = '10000';
ALTER ROLE rafiq_local_callback SET statement_timeout = '5000';
ALTER ROLE rafiq_local_admin_auth SET statement_timeout = '5000';
ALTER ROLE rafiq_local_admin_support SET statement_timeout = '5000';
ALTER ROLE rafiq_local_admin_metrics SET statement_timeout = '5000';

CREATE SCHEMA IF NOT EXISTS rafiq_fixture;
REVOKE ALL ON SCHEMA rafiq_fixture FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA rafiq_fixture TO rafiq_local_migration;
GRANT USAGE ON SCHEMA rafiq_fixture TO
    rafiq_migrate,
    rafiq_api,
    rafiq_worker,
    rafiq_callback,
    rafiq_admin_auth,
    rafiq_admin_support,
    rafiq_admin_metrics;

-- Keep PostgREST browser roles (`anon`, `authenticated`) out of application tables and private clips.
DO $$
DECLARE
    supabase_role text;
BEGIN
    FOREACH supabase_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = supabase_role) THEN
            EXECUTE format('REVOKE ALL ON SCHEMA rafiq_fixture FROM %I', supabase_role);
        END IF;
    END LOOP;

    IF to_regclass('storage.buckets') IS NOT NULL THEN
        INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
        VALUES ('rafiq-clips', 'rafiq-clips', false, 20000000, ARRAY['video/webm'])
        ON CONFLICT (id) DO UPDATE SET
            public = false,
            file_size_limit = 20000000,
            allowed_mime_types = ARRAY['video/webm'];
    END IF;
END $$;

COMMIT;
