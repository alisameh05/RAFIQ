-- Verify `bootstrap-supabase.sql` refuses a `rafiq_fixture` schema that already holds objects
-- owned by another environment's role (for example a hosted-validation project) and rolls back.
-- Run on a fresh disposable PostgreSQL 16+ instance as a superuser:
--   psql -X -U postgres -d rafiq -f test-local-live-bootstrap-foreign-schema.sql
\set ON_ERROR_STOP on

CREATE ROLE rafiq_foreign_migration NOLOGIN;
CREATE SCHEMA rafiq_fixture;
CREATE TABLE rafiq_fixture.alembic_version (version_num varchar(32) PRIMARY KEY);
ALTER TABLE rafiq_fixture.alembic_version OWNER TO rafiq_foreign_migration;

-- The bootstrap is expected to fail here; keep going so the assertions below can run.
\set ON_ERROR_STOP off
\ir bootstrap-supabase.sql
ROLLBACK;
\set ON_ERROR_STOP on

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname LIKE 'rafiq_local_%') THEN
        RAISE EXCEPTION 'bootstrap accepted a rafiq_fixture schema owned by another environment';
    END IF;
    IF (SELECT relowner::regrole::text FROM pg_class WHERE oid = 'rafiq_fixture.alembic_version'::regclass)
       <> 'rafiq_foreign_migration' THEN
        RAISE EXCEPTION 'bootstrap changed objects owned by another environment';
    END IF;
END $$;

\echo 'local-live bootstrap foreign-schema refusal verified'
