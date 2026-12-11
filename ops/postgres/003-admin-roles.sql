CREATE ROLE rafiq_admin_auth LOGIN PASSWORD 'local-admin-auth-only' NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE rafiq_admin_support LOGIN PASSWORD 'local-admin-support-only' NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE rafiq_admin_metrics LOGIN PASSWORD 'local-admin-metrics-only' NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

GRANT CONNECT ON DATABASE rafiq TO rafiq_admin_auth, rafiq_admin_support, rafiq_admin_metrics;
GRANT USAGE ON SCHEMA rafiq_fixture TO rafiq_admin_auth, rafiq_admin_support, rafiq_admin_metrics;
