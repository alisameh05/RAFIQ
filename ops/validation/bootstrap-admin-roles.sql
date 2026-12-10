-- Run in the isolated validation database before the 0029 migration.
-- Provision the environment-specific login credentials separately.
\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE rafiq_admin_auth NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE rafiq_validation_admin_auth NOLOGIN NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT rafiq_admin_auth TO rafiq_validation_admin_auth WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
DO $$ BEGIN
    EXECUTE format(
        'GRANT CONNECT ON DATABASE %I TO rafiq_validation_admin_auth',
        current_database()
    );
END $$;
GRANT USAGE ON SCHEMA rafiq_fixture TO rafiq_admin_auth;
COMMIT;
