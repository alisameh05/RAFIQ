import os
import sys

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url

PROFILE_SCHEMA_REVISION = "0007_driver_profile"
PREFERENCES_SCHEMA_REVISION = "0008_monitoring_preferences"
RECORDING_SCHEMA_REVISION = "0009_recording_consent"
SESSION_SCHEMA_REVISION = "0010_sessions"
SESSION_RECORDS_SCHEMA_REVISION = "0011_session_records"
SYNC_SCHEMA_REVISION = "0012_phase_2_records"
CLIP_SCHEMA_REVISION = "0013_clips"
CLIP_PLAYBACK_SCHEMA_REVISION = "0014_clip_playback"
DATA_LIFECYCLE_SCHEMA_REVISION = "0015_data_lifecycle"
EMERGENCY_SCHEMA_REVISION = "0016_emergency_settings"
EMERGENCY_DISPATCH_SCHEMA_REVISION = "0017_emergency_dispatch"
EMERGENCY_OUTCOMES_SCHEMA_REVISION = "0018_emergency_outcomes"
RESEND_SCHEMA_REVISION = "0019_resend_alert"
ANALYTICS_SCHEMA_REVISION = "0020_session_analytics"
STUDY_SCHEMA_REVISION = "0021_paired_study"
EMERGENCY_REVIEW_SCHEMA_REVISION = "0022_emergency_review"
OVERVIEW_SCHEMA_REVISION = "0023_personal_overview"
WHAT_IF_SCHEMA_REVISION = "0024_what_if_runs"
EMAIL_ONLY_EMERGENCY_SCHEMA_REVISION = "0025_email_only_emergency"
CHAT_CONNECTIONS_SCHEMA_REVISION = "0026_optional_chat_connections"
CHAT_LIFECYCLE_SCHEMA_REVISION = "0027_chat_lifecycle_recovery"
CHATGPT_ONLY_CHAT_SCHEMA_REVISION = "0028_chatgpt_only_chat"
ADMIN_SCHEMA_REVISION = "0029_admin_workspace"
ADOPTION_SCHEMA_REVISION = "0030_admin_adoption"
ADMIN_SUPPORT_SCHEMA_REVISION = "0031_admin_account_support"
ADMIN_METRICS_SCHEMA_REVISION = "0032_admin_service_health"
ADMIN_LIFECYCLE_SCHEMA_REVISION = "0033_admin_account_lifecycle"
ADMIN_AUDIT_SCHEMA_REVISION = "0034_admin_audit"
DATASET_ROWS_SCHEMA_REVISION = "0035_dataset_rows"
ADMIN_TELEMETRY_SCHEMA_REVISION = "0038_admin_telemetry_writers"
ADMIN_TELEMETRY_SCHEMA_REVISIONS = (ADMIN_TELEMETRY_SCHEMA_REVISION,)
MCP_LIVE_SCHEMA_REVISION = "0037_harden_mcp_and_reports"
MCP_LIVE_SCHEMA_REVISIONS = (MCP_LIVE_SCHEMA_REVISION, "0036_live_mcp_and_reports", *ADMIN_TELEMETRY_SCHEMA_REVISIONS)
DATASET_ROWS_SCHEMA_REVISIONS = (DATASET_ROWS_SCHEMA_REVISION, *MCP_LIVE_SCHEMA_REVISIONS)
ADMIN_AUDIT_SCHEMA_REVISIONS = (ADMIN_AUDIT_SCHEMA_REVISION, *DATASET_ROWS_SCHEMA_REVISIONS)
ADMIN_LIFECYCLE_SCHEMA_REVISIONS = (ADMIN_LIFECYCLE_SCHEMA_REVISION, *ADMIN_AUDIT_SCHEMA_REVISIONS)
ADMIN_METRICS_SCHEMA_REVISIONS = (ADMIN_METRICS_SCHEMA_REVISION, *ADMIN_LIFECYCLE_SCHEMA_REVISIONS)
ADMIN_SUPPORT_SCHEMA_REVISIONS = (ADMIN_SUPPORT_SCHEMA_REVISION, *ADMIN_METRICS_SCHEMA_REVISIONS)
ADOPTION_SCHEMA_REVISIONS = (ADOPTION_SCHEMA_REVISION, *ADMIN_SUPPORT_SCHEMA_REVISIONS)
ADMIN_SCHEMA_REVISIONS = (ADMIN_SCHEMA_REVISION, *ADOPTION_SCHEMA_REVISIONS)
CHATGPT_ONLY_CHAT_SCHEMA_REVISIONS = (CHATGPT_ONLY_CHAT_SCHEMA_REVISION, *ADMIN_SCHEMA_REVISIONS)
CHAT_LIFECYCLE_SCHEMA_REVISIONS = (CHAT_LIFECYCLE_SCHEMA_REVISION, *CHATGPT_ONLY_CHAT_SCHEMA_REVISIONS)
CHAT_CONNECTIONS_SCHEMA_REVISIONS = (CHAT_CONNECTIONS_SCHEMA_REVISION, *CHAT_LIFECYCLE_SCHEMA_REVISIONS)
EMAIL_ONLY_EMERGENCY_SCHEMA_REVISIONS = (EMAIL_ONLY_EMERGENCY_SCHEMA_REVISION, *CHAT_CONNECTIONS_SCHEMA_REVISIONS)
WHAT_IF_SCHEMA_REVISIONS = (WHAT_IF_SCHEMA_REVISION, *EMAIL_ONLY_EMERGENCY_SCHEMA_REVISIONS)
OVERVIEW_SCHEMA_REVISIONS = (OVERVIEW_SCHEMA_REVISION, *WHAT_IF_SCHEMA_REVISIONS)
EMERGENCY_REVIEW_SCHEMA_REVISIONS = (EMERGENCY_REVIEW_SCHEMA_REVISION, *OVERVIEW_SCHEMA_REVISIONS)
STUDY_SCHEMA_REVISIONS = (STUDY_SCHEMA_REVISION, *EMERGENCY_REVIEW_SCHEMA_REVISIONS)
ANALYTICS_SCHEMA_REVISIONS = (ANALYTICS_SCHEMA_REVISION, *STUDY_SCHEMA_REVISIONS)
RESEND_SCHEMA_REVISIONS = (RESEND_SCHEMA_REVISION, *ANALYTICS_SCHEMA_REVISIONS)
EMERGENCY_OUTCOMES_SCHEMA_REVISIONS = (EMERGENCY_OUTCOMES_SCHEMA_REVISION, *RESEND_SCHEMA_REVISIONS)
EMERGENCY_DISPATCH_SCHEMA_REVISIONS = (EMERGENCY_DISPATCH_SCHEMA_REVISION, *EMERGENCY_OUTCOMES_SCHEMA_REVISIONS)
EMERGENCY_SCHEMA_REVISIONS = (EMERGENCY_SCHEMA_REVISION, *EMERGENCY_DISPATCH_SCHEMA_REVISIONS)
DATA_LIFECYCLE_SCHEMA_REVISIONS = (DATA_LIFECYCLE_SCHEMA_REVISION, *EMERGENCY_SCHEMA_REVISIONS)
SYNC_SCHEMA_REVISIONS = (SESSION_RECORDS_SCHEMA_REVISION, SYNC_SCHEMA_REVISION,
                         CLIP_SCHEMA_REVISION, CLIP_PLAYBACK_SCHEMA_REVISION, *DATA_LIFECYCLE_SCHEMA_REVISIONS)
SESSION_SCHEMA_REVISIONS = (
    SESSION_SCHEMA_REVISION, *SYNC_SCHEMA_REVISIONS,
)
RECORDING_SCHEMA_REVISIONS = (RECORDING_SCHEMA_REVISION, *SESSION_SCHEMA_REVISIONS)
PREFERENCES_SCHEMA_REVISIONS = (
    PREFERENCES_SCHEMA_REVISION, *RECORDING_SCHEMA_REVISIONS,
)
PROFILE_SCHEMA_REVISIONS = (PROFILE_SCHEMA_REVISION, *PREFERENCES_SCHEMA_REVISIONS)
ACCOUNT_SCHEMA_REVISIONS = ("0006_private_access", *PROFILE_SCHEMA_REVISIONS)
FIXTURE_SCHEMA_REVISIONS = (
    "0003_validation_callback", "0004_driver_accounts", "0005_controlled_use", *ACCOUNT_SCHEMA_REVISIONS,
)


def database_role(mode: str | None, role: str) -> str:
    names = {
        "local-fixture": {
            "api": "rafiq_api",
            "worker": "rafiq_worker",
            "migrate": "rafiq_migrate",
            "callback": "rafiq_callback",
            "admin_auth": "rafiq_admin_auth",
            "admin_support": "rafiq_admin_support",
            "admin_metrics": "rafiq_admin_metrics",
        },
        "hosted-validation": {
            "api": "rafiq_validation_api",
            "worker": "rafiq_validation_worker",
            "migrate": "rafiq_validation_migration",
            "callback": "rafiq_validation_callback",
            "admin_auth": "rafiq_validation_admin_auth",
            "admin_support": "rafiq_validation_admin_support",
            "admin_metrics": "rafiq_validation_admin_metrics",
        },
        "local-live": {
            "api": "rafiq_local_api",
            "worker": "rafiq_local_worker",
            "migrate": "rafiq_local_migration",
            "callback": "rafiq_local_callback",
            "admin_auth": "rafiq_local_admin_auth",
            "admin_support": "rafiq_local_admin_support",
            "admin_metrics": "rafiq_local_admin_metrics",
        },
    }
    try:
        return names[mode][role]
    except KeyError:
        raise RuntimeError("Invalid fixture mode or database role") from None


def database_url(mode: str | None, raw_url: str):
    if mode not in ("local-fixture", "hosted-validation", "local-live"):
        raise RuntimeError("The synthetic fixture requires an explicit fixture mode")
    url = make_url(raw_url)
    if mode in ("hosted-validation", "local-live"):
        if url.drivername != "postgresql+psycopg" or not url.host:
            raise RuntimeError("Remote database connections require postgresql+psycopg with an explicit host")
        sslmode = url.query.get("sslmode")
        if mode == "hosted-validation" and (sslmode != "verify-full" or not url.query.get("sslrootcert")):
            raise RuntimeError("Hosted fixture database connections require verified PostgreSQL TLS")
        if mode == "local-live" and (
            sslmode not in ("require", "verify-ca", "verify-full")
            or (sslmode in ("verify-ca", "verify-full") and not url.query.get("sslrootcert"))
        ):
            raise RuntimeError("Local-live database connections require TLS PostgreSQL")
    return url


# Emergency dispatch holds a driver's identity lock across a provider call of up to 5 seconds,
# so the roles that wait for that lock need longer than the 5-second default.
IDENTITY_LOCK_ROLES = ("api", "callback")
LOCAL_LIVE_LOCK_TIMEOUT_MS = 15_000
# The pooler keeps a transaction open after the network drops under it, and the database default never ends one.
# The limit leaves room for a clip upload to Storage, which runs inside its transaction.
LOCAL_LIVE_IDLE_TRANSACTION_TIMEOUT_MS = 60_000


def set_local_live_timeouts(dbapi_connection, _record) -> None:
    """Apply the timeouts per connection, because Supavisor drops startup -c options."""
    with dbapi_connection.cursor() as cursor:
        cursor.execute(f"SET statement_timeout = {LOCAL_LIVE_LOCK_TIMEOUT_MS}")
        cursor.execute(f"SET idle_in_transaction_session_timeout = {LOCAL_LIVE_IDLE_TRANSACTION_TIMEOUT_MS}")
    if not dbapi_connection.autocommit:
        dbapi_connection.commit()


def engine_for(role: str):
    mode = os.environ.get("RAFIQ_MODE")
    waits_for_identity = mode == "local-live" and role in IDENTITY_LOCK_ROLES
    connect_args: dict[str, object] = {
        "connect_timeout": 5 if mode == "local-live" else 3,
        "options": f"-c statement_timeout={LOCAL_LIVE_LOCK_TIMEOUT_MS if waits_for_identity else 5000}",
        "keepalives_idle": 2,
        "keepalives_interval": 1,
        "keepalives_count": 3,
    }
    if sys.platform != "win32":
        connect_args["tcp_user_timeout"] = 5000
    engine = create_engine(
        database_url(mode, os.environ[f"RAFIQ_{role.upper()}_DATABASE_URL"]),
        connect_args=connect_args,
        hide_parameters=True,
        pool_pre_ping=True,
        pool_timeout=3,
    )
    if waits_for_identity:
        event.listen(engine, "connect", set_local_live_timeouts)
    return engine


def schema_revision(connection, role: str) -> str | None:
    return connection.execute(
        text("""
            SELECT version_num FROM rafiq_fixture.alembic_version WHERE current_user = :role
        """),
        {"role": database_role(os.environ.get("RAFIQ_MODE"), role)},
    ).scalar_one_or_none()


def schema_ready(connection, role: str, *, account_entry: bool = False) -> bool:
    versions = ACCOUNT_SCHEMA_REVISIONS if account_entry else FIXTURE_SCHEMA_REVISIONS
    return schema_revision(connection, role) in versions
