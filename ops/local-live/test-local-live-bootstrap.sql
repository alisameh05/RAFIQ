\set ON_ERROR_STOP on
-- Verify least-privilege `local-live` role bootstrap on a disposable PostgreSQL 16+ instance.
\ir bootstrap-supabase.sql

DO $$
DECLARE
    expected_count integer;
BEGIN
    IF (
        SELECT count(*) FROM pg_roles
        WHERE rolname IN (
            'rafiq_migrate', 'rafiq_api', 'rafiq_worker', 'rafiq_callback',
            'rafiq_admin_auth', 'rafiq_admin_support', 'rafiq_admin_metrics',
            'rafiq_local_migration', 'rafiq_local_api', 'rafiq_local_worker', 'rafiq_local_callback',
            'rafiq_local_admin_auth', 'rafiq_local_admin_support', 'rafiq_local_admin_metrics'
        )
        AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT rolbypassrls
    ) <> 14 THEN
        RAISE EXCEPTION 'One or more local-live roles have unexpected privileges';
    END IF;

    SELECT count(*) INTO expected_count
    FROM pg_auth_members m
    JOIN pg_roles parent ON parent.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE (parent.rolname, member.rolname) IN (
        ('rafiq_migrate', 'rafiq_local_migration'),
        ('rafiq_api', 'rafiq_local_api'),
        ('rafiq_worker', 'rafiq_local_worker'),
        ('rafiq_callback', 'rafiq_local_callback'),
        ('rafiq_admin_auth', 'rafiq_local_admin_auth'),
        ('rafiq_admin_support', 'rafiq_local_admin_support'),
        ('rafiq_admin_metrics', 'rafiq_local_admin_metrics')
    )
      AND m.inherit_option AND NOT m.set_option AND NOT m.admin_option;

    IF expected_count <> 7 THEN
        RAISE EXCEPTION 'local-live role membership options are incorrect (%)', expected_count;
    END IF;

    IF has_schema_privilege('rafiq_local_api', 'rafiq_fixture', 'CREATE')
       OR has_schema_privilege('rafiq_local_worker', 'rafiq_fixture', 'CREATE')
       OR has_schema_privilege('rafiq_local_callback', 'rafiq_fixture', 'CREATE')
       OR has_schema_privilege('rafiq_local_admin_auth', 'rafiq_fixture', 'CREATE')
       OR NOT has_schema_privilege('rafiq_local_migration', 'rafiq_fixture', 'CREATE') THEN
        RAISE EXCEPTION 'local-live schema privileges are incorrect';
    END IF;
END $$;

-- Exercise the inherited role/RLS pattern before migrations run.
SET ROLE rafiq_local_migration;
CREATE TABLE rafiq_fixture.role_probe (owner_id text NOT NULL, sample integer NOT NULL);
ALTER TABLE rafiq_fixture.role_probe ENABLE ROW LEVEL SECURITY;
ALTER TABLE rafiq_fixture.role_probe FORCE ROW LEVEL SECURITY;
CREATE POLICY api_probe ON rafiq_fixture.role_probe FOR SELECT TO rafiq_api
    USING (owner_id = current_setting('rafiq.driver_subject', true));
CREATE POLICY worker_probe ON rafiq_fixture.role_probe FOR SELECT TO rafiq_worker USING (true);
GRANT SELECT (owner_id, sample) ON rafiq_fixture.role_probe TO rafiq_api;
GRANT SELECT (sample) ON rafiq_fixture.role_probe TO rafiq_worker;
RESET ROLE;

INSERT INTO rafiq_fixture.role_probe VALUES ('user_driver_a', 2), ('user_driver_b', 4);

SET SESSION AUTHORIZATION rafiq_local_api;
DO $$ BEGIN
    IF (SELECT count(*) FROM rafiq_fixture.role_probe) <> 0 THEN
        RAISE EXCEPTION 'unscoped local-live API read succeeded';
    END IF;
END $$;
SELECT set_config('rafiq.driver_subject', 'user_driver_a', false);
DO $$ BEGIN
    IF (SELECT count(*) FROM rafiq_fixture.role_probe) <> 1
       OR (SELECT min(owner_id) FROM rafiq_fixture.role_probe) <> 'user_driver_a' THEN
        RAISE EXCEPTION 'local-live API owner isolation failed';
    END IF;
    BEGIN
        EXECUTE 'SET ROLE rafiq_api';
        RAISE EXCEPTION 'local-live API could SET ROLE to group role';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION rafiq_local_worker;
DO $$ BEGIN
    IF (SELECT count(sample) FROM rafiq_fixture.role_probe) <> 2 THEN
        RAISE EXCEPTION 'local-live worker read failed';
    END IF;
    BEGIN
        PERFORM owner_id FROM rafiq_fixture.role_probe;
        RAISE EXCEPTION 'local-live worker could read owner_id column';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
END $$;
RESET SESSION AUTHORIZATION;

-- Re-running the bootstrap after migrations created `rafiq_local_migration` objects stays idempotent.
\ir bootstrap-supabase.sql

DROP TABLE rafiq_fixture.role_probe;
