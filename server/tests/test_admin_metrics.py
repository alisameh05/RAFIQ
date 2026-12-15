from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import re
import sqlite3
from time import time
from uuid import UUID, uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
import httpx
import jwt
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.pool import StaticPool

from fixture.accounts import AccountSettings, create_account_app
from fixture.admin_auth import _hotp_code
from fixture.admin_metrics import record_emergency_delivery_event
from fixture.admin_operator import bootstrap_first_owner
from fixture.admin_routes import AdminEngines
from fixture.database import ADMIN_METRICS_SCHEMA_REVISION, database_role, engine_for

WEB = "https://entry.example"
ISSUER = "https://identity.example"
ADMIN = "/api/v1/admin"
MIGRATION_FILE = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0032_admin_service_health.py"


def _create_sqlite_metrics_engine():
    sqlite_conn = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
    sqlite_conn.create_function("gen_random_uuid", 0, lambda: str(uuid4()))
    sqlite_conn.create_function("clock_timestamp", 0, lambda: datetime.now(timezone.utc).isoformat())
    sqlite_conn.create_function("pg_advisory_xact_lock", 1, lambda _key: 1)
    sqlite_conn.create_function("pg_advisory_xact_lock_shared", 1, lambda _key: 1)
    sqlite_conn.create_function("hashtextextended", 2, lambda s, seed: hash((s, seed)))
    gucs: dict[str, str] = {}
    sqlite_conn.create_function("set_config", 3, lambda k, v, _local: gucs.setdefault(k, v) or v)
    sqlite_conn.create_function("current_setting", 2, lambda k, _missing: gucs.get(k))
    sqlite_conn.execute("ATTACH DATABASE ':memory:' AS rafiq_fixture")
    sqlite_conn.executescript("""
        CREATE TABLE rafiq_fixture.alembic_version (version_num text NOT NULL);
        INSERT INTO rafiq_fixture.alembic_version (version_num) VALUES ('0032_admin_service_health');

        CREATE TABLE rafiq_fixture.admin_principals (
            id text PRIMARY KEY,
            clerk_subject text NOT NULL UNIQUE,
            normalized_email text NOT NULL UNIQUE,
            role text NOT NULL,
            state text NOT NULL,
            perm_view_metrics integer NOT NULL DEFAULT 0,
            perm_account_support integer NOT NULL DEFAULT 0,
            perm_suspension integer NOT NULL DEFAULT 0,
            version integer NOT NULL DEFAULT 1,
            mfa_enrolled_at text,
            totp_secret_encrypted blob,
            last_totp_step integer,
            revoked_at text,
            created_at text NOT NULL DEFAULT (clock_timestamp()),
            updated_at text NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_mfa_enrollments (
            id text PRIMARY KEY,
            admin_id text NOT NULL,
            totp_secret_encrypted blob NOT NULL,
            expires_at text NOT NULL,
            consumed_at text,
            superseded_at text,
            created_at text NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_session_mfa (
            admin_id text NOT NULL,
            clerk_session_id text NOT NULL,
            mfa_verified_at text NOT NULL,
            fresh_verified_at text NOT NULL,
            revoked_at text,
            PRIMARY KEY (admin_id, clerk_session_id)
        );

        CREATE TABLE rafiq_fixture.admin_recovery_codes (
            id text PRIMARY KEY,
            admin_id text NOT NULL,
            code_sha256 text NOT NULL,
            used_at text,
            created_at text NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_rate_limits (
            bucket_key text PRIMARY KEY,
            window_started_at text NOT NULL,
            attempts integer NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_audit_events (
            id text PRIMARY KEY,
            seq integer,
            actor_id text NOT NULL,
            action text NOT NULL,
            outcome text NOT NULL,
            at text NOT NULL DEFAULT (clock_timestamp()),
            request_id text NOT NULL,
            target_reference text,
            target_account_id text,
            reason_code text,
            retention_expires_at text NOT NULL DEFAULT (clock_timestamp()),
            scrubbed_at text
        );

        CREATE TABLE rafiq_fixture.admin_health_signals (
            signal text PRIMARY KEY,
            last_sample_at text,
            as_of text,
            reading_status text NOT NULL,
            reading_value real,
            reading_unit text NOT NULL,
            reading_denominator real,
            reading_sample_size integer,
            reading_reason text,
            source_outage_confirmed integer NOT NULL DEFAULT 0,
            updated_at text NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_health_series (
            signal text NOT NULL,
            bucket_at text NOT NULL,
            reading_status text NOT NULL,
            reading_value real,
            reading_unit text NOT NULL,
            reading_denominator real,
            reading_sample_size integer,
            reading_reason text,
            PRIMARY KEY (signal, bucket_at)
        );

        CREATE TABLE rafiq_fixture.admin_emergency_channel_state (
            channel text PRIMARY KEY,
            qualification text NOT NULL,
            telemetry_complete integer NOT NULL DEFAULT 1,
            last_sample_at text,
            updated_at text NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_emergency_delivery_events (
            channel text NOT NULL,
            attempt_id text NOT NULL,
            created_at text NOT NULL,
            accepted_at text,
            terminal_state text,
            terminal_at text,
            last_event_id text,
            PRIMARY KEY (channel, attempt_id)
        );

        CREATE TABLE rafiq_fixture.admin_emergency_callback_dedup (
            channel text NOT NULL,
            event_id text NOT NULL,
            attempt_id text NOT NULL,
            state text NOT NULL,
            occurred_at text NOT NULL,
            PRIMARY KEY (channel, event_id)
        );

        CREATE TABLE rafiq_fixture.admin_release_gates (
            gate_id text PRIMARY KEY,
            display_order integer NOT NULL,
            status text NOT NULL,
            last_verified_at text,
            evidence_reference text,
            supporting_detail text,
            updated_at text NOT NULL DEFAULT (clock_timestamp())
        );
    """)
    engine = create_engine("sqlite://", creator=lambda: sqlite_conn, poolclass=StaticPool)

    class _CompatRows:
        def __init__(self, rows):
            self._rows = rows

        def __iter__(self):
            return iter(self._rows)

        def all(self):
            return list(self._rows)

        def first(self):
            return self._rows[0] if self._rows else None

        def one(self):
            if len(self._rows) != 1:
                raise AssertionError(f"Expected 1 row, got {len(self._rows)}")
            return self._rows[0]

        def one_or_none(self):
            if len(self._rows) > 1:
                raise AssertionError(f"Expected <= 1 row, got {len(self._rows)}")
            return self._rows[0] if self._rows else None

    class _CompatResult:
        def __init__(self, cursor, description):
            self._cursor = cursor
            self._description = description
            self.rowcount = cursor.rowcount

        def _convert(self, col: str, val):
            if val is None:
                return None
            if col in ("id", "admin_id", "actor_id", "target_account_id", "attempt_id") and isinstance(val, str):
                try:
                    return UUID(val)
                except ValueError:
                    return val
            if col in (
                "expires_at", "consumed_at", "superseded_at", "revoked_at", "created_at", "updated_at",
                "mfa_verified_at", "fresh_verified_at", "mfa_enrolled_at", "used_at", "window_started_at",
                "at", "last_sample_at", "as_of", "bucket_at", "accepted_at", "terminal_at",
                "occurred_at", "last_verified_at",
            ) and isinstance(val, str):
                try:
                    dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
                    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
                except ValueError:
                    return val
            if col in (
                "perm_view_metrics", "perm_account_support", "perm_suspension",
                "source_outage_confirmed", "telemetry_complete",
            ) and isinstance(val, int):
                return bool(val)
            return val

        def mappings(self):
            cols = [d[0] for d in (self._description or [])]
            return _CompatRows([{col: self._convert(col, row[i]) for i, col in enumerate(cols)} for row in self._cursor.fetchall()])

        def scalars(self):
            cols = [d[0] for d in (self._description or [])]
            col = cols[0] if cols else ""
            return _CompatRows([self._convert(col, row[0]) for row in self._cursor.fetchall()])

        def scalar_one(self):
            return self.scalars().one()

        def scalar_one_or_none(self):
            return self.scalars().one_or_none()

    class _CompatConnection:
        def __init__(self, raw):
            self._raw = raw

        def execute(self, statement, params=None):
            sql = str(statement.text if hasattr(statement, "text") else statement)
            if "FROM rafiq_fixture.alembic_version WHERE current_user = :role" in sql:
                cur = self._raw.execute("SELECT version_num FROM rafiq_fixture.alembic_version")
                return _CompatResult(cur, cur.description)
            sql = re.sub(r"\bFOR UPDATE\b", "", sql)
            sql = re.sub(r"\bFOR SHARE\b", "", sql)
            sql = sql.replace("statement_timestamp()", "clock_timestamp()").replace("now()", "clock_timestamp()")
            if re.search(r"INSERT INTO rafiq_fixture\.(admin_audit_events|admin_mfa_enrollments|admin_recovery_codes|admin_principals)\s*\(", sql) and "(id," not in sql:
                sql = re.sub(
                    r"INSERT INTO rafiq_fixture\.(admin_audit_events|admin_mfa_enrollments|admin_recovery_codes|admin_principals)\s*\(",
                    r"INSERT INTO rafiq_fixture.\1 (id, ",
                    sql,
                )
                sql = re.sub(r"\bVALUES\s*\(", "VALUES (gen_random_uuid(), ", sql)
            bound: dict[str, object] = {}
            for k, v in (params or {}).items():
                if isinstance(v, UUID):
                    bound[k] = str(v)
                elif isinstance(v, datetime):
                    bound[k] = v.astimezone(timezone.utc).isoformat()
                elif isinstance(v, bool):
                    bound[k] = int(v)
                else:
                    bound[k] = v
            cur = self._raw.execute(sql, bound)
            return _CompatResult(cur, cur.description)

    class _CompatTx:
        def __init__(self, raw):
            self._raw = raw

        def __enter__(self):
            self._raw.execute("BEGIN")
            return _CompatConnection(self._raw)

        def __exit__(self, exc_type, *_):
            self._raw.execute("ROLLBACK" if exc_type else "COMMIT")

    class _CompatEngine:
        dialect = engine.dialect

        def begin(self):
            return _CompatTx(sqlite_conn)

        def connect(self):
            return _CompatTx(sqlite_conn)

    return _CompatEngine(), sqlite_conn


@pytest.fixture
def metrics_env(monkeypatch):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode()
    settings = AccountSettings.from_environment({
        "RAFIQ_MODE": "local-fixture",
        "RAFIQ_WEB_ORIGIN": WEB,
        "CLERK_ISSUER": ISSUER,
        "CLERK_JWT_KEY": public,
        "CLERK_SECRET_KEY": "sk_test_synthetic",
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
        "RAFIQ_SUPPORT_CONTACT": "support@example.net",
    })
    monkeypatch.setenv("RAFIQ_MODE", "local-fixture")
    monkeypatch.setenv("RAFIQ_ADMIN_MFA_KEY", "synthetic-admin-mfa-test-key-v1")

    subjects, users = {}, {}

    def issue_session(*, email: str, subject: str | None = None):
        subject = subject or f"user_{uuid4().hex}"
        sid = f"sess_{uuid4().hex}"
        now = int(time())
        subjects[sid] = (subject, "active", now * 1000)
        users[subject] = {"id": subject, "email": email, "verified": True, "banned": False, "locked": False}
        token = jwt.encode(
            {"iss": ISSUER, "azp": WEB, "sub": subject, "sid": sid, "iat": now, "nbf": now - 1, "exp": now + 300},
            key,
            algorithm="RS256",
        )
        return subject, sid, {"Authorization": f"Bearer {token}"}

    def clerk(request):
        identifier = request.url.path.rsplit("/", 1)[1]
        if request.url.path.startswith("/v1/sessions/"):
            subject, status, created_at = subjects[identifier]
            return httpx.Response(200, json={"id": identifier, "user_id": subject, "status": status, "created_at": created_at})
        user = users[identifier]
        return httpx.Response(200, json={
            "id": user["id"],
            "banned": False,
            "locked": False,
            "primary_email_address_id": "idn_primary",
            "email_addresses": [{"id": "idn_primary", "email_address": user["email"], "verification": {"status": "verified"}}],
        })

    compat_engine, raw_sqlite = _create_sqlite_metrics_engine()
    admin_engines = AdminEngines(auth=compat_engine, metrics=compat_engine)
    with httpx.Client(transport=httpx.MockTransport(clerk), base_url="https://api.clerk.com/v1/") as provider:
        app = create_account_app(settings, compat_engine, provider, admin_engines=admin_engines)
        with TestClient(app) as client:
            yield {
                "client": client,
                "engine": compat_engine,
                "raw_sqlite": raw_sqlite,
                "issue_session": issue_session,
            }
    raw_sqlite.close()


def _bootstrap_active_admin(env, *, email: str, role: str = "owner", perms: tuple[str, ...] = ("viewMetrics",)):
    client = env["client"]
    engine = env["engine"]
    subject, _sid, headers = env["issue_session"](email=email)
    if role == "owner":
        bootstrap_first_owner(engine, clerk_subject=subject, email=email, request_id="req-boot")
    else:
        with engine.begin() as conn:
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_principals
                        (id, clerk_subject, normalized_email, role, state, perm_view_metrics, perm_account_support, perm_suspension)
                    VALUES (:id, :sub, :email, 'staff', 'enrollmentRequired', :vm, :sup, :susp)
                """),
                {
                    "id": str(uuid4()),
                    "sub": subject,
                    "email": email,
                    "vm": 1 if "viewMetrics" in perms else 0,
                    "sup": 1 if "accountSupport" in perms else 0,
                    "susp": 1 if "suspension" in perms else 0,
                },
            )
    started = client.post(f"{ADMIN}/mfa/enrollment", headers=headers)
    assert started.status_code == 201
    from urllib.parse import parse_qs, urlsplit
    secret = parse_qs(urlsplit(started.json()["setupUri"]).query)["secret"][0]
    code = _hotp_code(secret, int(datetime.now(timezone.utc).timestamp()) // 30)
    verified = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=headers,
        json={"enrollmentId": started.json()["enrollmentId"], "code": code},
    )
    assert verified.status_code == 200
    return headers


def test_migration_0030_provisions_readonly_metrics_role():
    if MIGRATION_FILE.exists():
        sql = MIGRATION_FILE.read_text(encoding="utf-8")
        assert "TO rafiq_admin_metrics" in sql
        assert "GRANT SELECT ON" in sql
        assert "INSERT" not in sql.split("GRANT SELECT ON")[1]
        assert "driver_accounts" not in sql
    assert database_role("local-fixture", "admin_metrics") == "rafiq_admin_metrics"
    assert database_role("hosted-validation", "admin_metrics") == "rafiq_validation_admin_metrics"
    assert ADMIN_METRICS_SCHEMA_REVISION == "0032_admin_service_health"

    if os.environ.get("RAFIQ_ADMIN_METRICS_DATABASE_URL") and os.environ.get("RAFIQ_MIGRATE_DATABASE_URL"):
        from sqlalchemy.exc import ProgrammingError

        migrate_engine = engine_for("migrate")
        metrics_engine = engine_for("admin_metrics")
        try:
            with migrate_engine.connect() as conn:
                privs = conn.execute(
                    text("""
                        SELECT table_name, privilege_type
                        FROM information_schema.table_privileges
                        WHERE table_schema = 'rafiq_fixture'
                          AND grantee = 'rafiq_admin_metrics'
                    """)
                ).mappings().all()
                tables = {row["table_name"] for row in privs}
                priv_types = {row["privilege_type"] for row in privs}
                assert priv_types == {"SELECT"}
                assert {
                    "admin_health_signals",
                    "admin_health_series",
                    "admin_emergency_channel_state",
                    "admin_emergency_delivery_events",
                    "admin_release_gates",
                }.issubset(tables)
                assert "driver_accounts" not in tables
                assert "admin_principals" not in tables
            with metrics_engine.connect() as conn:
                with pytest.raises(ProgrammingError):
                    conn.execute(text("SELECT count(*) FROM rafiq_fixture.driver_accounts"))
            with metrics_engine.connect() as conn:
                with pytest.raises(ProgrammingError):
                    conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_principals"))
            with metrics_engine.connect() as conn:
                with pytest.raises(ProgrammingError):
                    conn.execute(
                        text("""
                            INSERT INTO rafiq_fixture.admin_release_gates (gate_id, display_order, status)
                            VALUES ('probe', 99, 'pending')
                        """)
                    )
        finally:
            migrate_engine.dispose()
            metrics_engine.dispose()


def test_service_health_requires_view_metrics_and_returns_bounded_signals(metrics_env):
    support_headers = _bootstrap_active_admin(metrics_env, email="support@example.net", role="staff", perms=("accountSupport",))
    denied = metrics_env["client"].get(f"{ADMIN}/health", headers=support_headers)
    assert denied.status_code == 403
    assert denied.json()["code"] == "insufficient_admin_permissions"

    viewer_headers = _bootstrap_active_admin(metrics_env, email="viewer@example.net", role="staff", perms=("viewMetrics",))
    res = metrics_env["client"].get(f"{ADMIN}/health", headers=viewer_headers)
    assert res.status_code == 200
    assert res.headers["cache-control"] == "private, no-store"
    body = res.json()
    assert body["cutoff"]
    assert len(body["signals"]) == 15
    assert all(s["status"] == "unknown" for s in body["signals"])
    assert body["delivery"] == [{"channel": "email", "qualification": "notQualified", "counts": None}]

    invalid = metrics_env["client"].get(f"{ADMIN}/health?window=90d", headers=viewer_headers)
    assert invalid.status_code == 422


def test_service_health_distinguishes_outage_stale_missing_and_confirmed_zero(metrics_env):
    owner_headers = _bootstrap_active_admin(metrics_env, email="owner@example.net", role="owner")
    now = datetime.now(timezone.utc)
    fresh = (now - timedelta(minutes=2)).isoformat()
    stale = (now - timedelta(minutes=25)).isoformat()
    bucket_1 = (now - timedelta(minutes=45)).isoformat()
    bucket_2 = (now - timedelta(minutes=15)).isoformat()

    with metrics_env["engine"].begin() as conn:
        # Fresh confirmed outage: 0% uptime with observed checks > 0
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_health_signals
                    (signal, last_sample_at, as_of, reading_status, reading_value, reading_unit,
                     reading_denominator, reading_sample_size, source_outage_confirmed)
                VALUES
                    ('frontendAvailability', :fresh, :fresh, 'available', 0.0, '%', 120, 120, 1),
                    ('apiAvailability', :stale, :stale, 'available', 99.9, '%', 1000, 1000, 0),
                    ('workerAvailability', :fresh, :fresh, 'available', 100.0, '%', 0, 0, 0),
                    ('apiErrorRate', :fresh, :fresh, 'available', 0.0, '%', 500, 500, 0),
                    ('apiLatencyP95', :fresh, :fresh, 'available', 42.0, 'ms', NULL, 0, 0),
                    ('queueDepth', :fresh, :fresh, 'available', 0.0, 'jobs', NULL, 1, 0),
                    ('purgeOverdue', :fresh, :fresh, 'available', 0.0, 'items', NULL, 1, 0)
            """),
            {"fresh": fresh, "stale": stale},
        )
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_health_series
                    (signal, bucket_at, reading_status, reading_value, reading_unit, reading_denominator, reading_sample_size)
                VALUES
                    ('apiErrorRate', :b1, 'available', 0.5, '%', 200, 200),
                    ('apiErrorRate', :b2, 'available', 0.0, '%', 300, 300),
                    ('apiLatencyP95', :b1, 'available', 120.0, 'ms', NULL, 200)
            """),
            {"b1": bucket_1, "b2": bucket_2},
        )

    res = metrics_env["client"].get(f"{ADMIN}/health?window=1h", headers=owner_headers)
    assert res.status_code == 200
    by_sig = {s["signal"]: s for s in res.json()["signals"]}

    # Fresh confirmed outage
    assert by_sig["frontendAvailability"]["status"] == "unavailable"
    assert by_sig["frontendAvailability"]["reading"]["value"] == 0.0
    assert by_sig["frontendAvailability"]["reading"]["denominator"] == 120.0

    # Stale telemetry -> unknown, preserves lastSampleAt
    assert by_sig["apiAvailability"]["status"] == "unknown"
    assert by_sig["apiAvailability"]["lastSampleAt"] is not None

    # Zero denominator / zero sampleSize -> unknown + undefined reading
    assert by_sig["workerAvailability"]["status"] == "unknown"
    assert by_sig["workerAvailability"]["reading"]["status"] == "unavailable"
    assert by_sig["workerAvailability"]["reading"]["value"] is None
    assert by_sig["apiLatencyP95"]["status"] == "unknown"
    assert by_sig["apiLatencyP95"]["reading"]["value"] is None

    # Confirmed zero with fresh complete evidence
    assert by_sig["apiErrorRate"]["status"] == "healthy"
    assert by_sig["apiErrorRate"]["reading"]["value"] == 0.0
    assert by_sig["apiErrorRate"]["reading"]["denominator"] == 500.0
    assert len(by_sig["apiErrorRate"]["series"]) == 2
    assert by_sig["queueDepth"]["status"] == "healthy"
    assert by_sig["queueDepth"]["reading"]["value"] == 0.0
    assert by_sig["purgeOverdue"]["status"] == "healthy"
    assert by_sig["purgeOverdue"]["reading"]["value"] == 0.0


def test_emergency_delivery_deduplicates_callbacks_and_respects_qualification(metrics_env):
    owner_headers = _bootstrap_active_admin(metrics_env, email="owner-deliv@example.net", role="owner")
    now = datetime.now(timezone.utc)

    with metrics_env["engine"].begin() as conn:
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_emergency_channel_state
                    (channel, qualification, telemetry_complete, last_sample_at)
                VALUES ('email', 'qualified', 1, :fresh)
            """),
            {"fresh": (now - timedelta(minutes=1)).isoformat()},
        )
        a_pending = uuid4()
        a_accepted = uuid4()
        a_delivered = uuid4()
        a_failed = uuid4()
        a_unconfirmed = uuid4()
        a_outside = uuid4()

        record_emergency_delivery_event(conn, channel="email", event_id="ev-p", attempt_id=a_pending, created_at=now - timedelta(minutes=10), state="pending", occurred_at=now - timedelta(minutes=10))
        record_emergency_delivery_event(conn, channel="email", event_id="ev-a1", attempt_id=a_accepted, created_at=now - timedelta(minutes=8), state="accepted", occurred_at=now - timedelta(minutes=7))
        # Duplicate callback event must not double-count
        assert record_emergency_delivery_event(conn, channel="email", event_id="ev-a1", attempt_id=a_accepted, created_at=now - timedelta(minutes=8), state="accepted", occurred_at=now - timedelta(minutes=7)) is False

        record_emergency_delivery_event(conn, channel="email", event_id="ev-d1", attempt_id=a_delivered, created_at=now - timedelta(minutes=12), state="accepted", occurred_at=now - timedelta(minutes=11))
        record_emergency_delivery_event(conn, channel="email", event_id="ev-d2", attempt_id=a_delivered, created_at=now - timedelta(minutes=12), state="delivered", occurred_at=now - timedelta(minutes=9))
        # Duplicate delivered callback
        assert record_emergency_delivery_event(conn, channel="email", event_id="ev-d2", attempt_id=a_delivered, created_at=now - timedelta(minutes=12), state="delivered", occurred_at=now - timedelta(minutes=9)) is False

        record_emergency_delivery_event(conn, channel="email", event_id="ev-f1", attempt_id=a_failed, created_at=now - timedelta(minutes=15), state="failed", occurred_at=now - timedelta(minutes=14))
        record_emergency_delivery_event(conn, channel="email", event_id="ev-u1", attempt_id=a_unconfirmed, created_at=now - timedelta(minutes=25), state="accepted", occurred_at=now - timedelta(minutes=20))
        # Outside 1h window
        record_emergency_delivery_event(conn, channel="email", event_id="ev-old", attempt_id=a_outside, created_at=now - timedelta(hours=3), state="delivered", occurred_at=now - timedelta(hours=2, minutes=50))

    res = metrics_env["client"].get(f"{ADMIN}/health?window=1h", headers=owner_headers)
    assert res.status_code == 200
    assert res.json()["delivery"] == [{
        "channel": "email",
        "qualification": "qualified",
        "counts": {"pending": 1, "accepted": 1, "delivered": 1, "failed": 1, "unconfirmed": 1},
    }]

    # Switching channel to notQualified sets counts to null independently of runtime health
    with metrics_env["engine"].begin() as conn:
        conn.execute(text("UPDATE rafiq_fixture.admin_emergency_channel_state SET qualification = 'notQualified'"))
    res_nq = metrics_env["client"].get(f"{ADMIN}/health?window=1h", headers=owner_headers)
    assert res_nq.status_code == 200
    assert res_nq.json()["delivery"] == [{"channel": "email", "qualification": "notQualified", "counts": None}]


def test_release_readiness_is_readonly_ordered_and_scoped(metrics_env):
    support_headers = _bootstrap_active_admin(metrics_env, email="support-rr@example.net", role="staff", perms=("accountSupport",))
    denied = metrics_env["client"].get(f"{ADMIN}/release-readiness", headers=support_headers)
    assert denied.status_code == 403

    viewer_headers = _bootstrap_active_admin(metrics_env, email="viewer-rr@example.net", role="staff", perms=("viewMetrics",))
    with metrics_env["engine"].begin() as conn:
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_release_gates
                    (gate_id, display_order, status, last_verified_at, evidence_reference, supporting_detail)
                VALUES
                    ('public-launch', 1, 'pending', NULL, NULL, NULL),
                    ('emergency-email', 2, 'passed', '2026-12-10T12:00:00Z', 'https://evidence.example.test/email', 'Synthetic receipt verified'),
                    ('optional-chat-chatgpt', 3, 'failed', '2026-12-09T10:00:00Z', NULL, NULL)
            """)
        )

    res = metrics_env["client"].get(f"{ADMIN}/release-readiness", headers=viewer_headers)
    assert res.status_code == 200
    assert res.headers["cache-control"] == "private, no-store"
    gates = res.json()["gates"]
    assert [g["gateId"] for g in gates] == ["public-launch", "emergency-email", "optional-chat-chatgpt"]
    assert gates[0] == {"gateId": "public-launch", "status": "pending", "lastVerifiedAt": None, "evidenceReference": None}
    assert gates[1]["supportingDetail"] == "Synthetic receipt verified"
    assert gates[2]["evidenceReference"] is None

    # No mutation or activation endpoints exist
    assert metrics_env["client"].post(f"{ADMIN}/release-readiness", headers=viewer_headers, json={}).status_code == 405
    assert metrics_env["client"].patch(f"{ADMIN}/release-readiness", headers=viewer_headers, json={}).status_code == 405
    assert metrics_env["client"].post(f"{ADMIN}/health", headers=viewer_headers, json={}).status_code == 405


# --- Live telemetry producers (Migration 0038) ---

TELEMETRY_TABLES = (
    "admin_health_signals",
    "admin_health_series",
    "admin_emergency_channel_state",
    "admin_emergency_delivery_events",
    "admin_emergency_callback_dedup",
    "admin_release_gates",
)
TELEMETRY_WRITES = {
    "worker": {
        "admin_health_signals": {"INSERT", "UPDATE", "DELETE"},
        "admin_health_series": {"INSERT", "UPDATE", "DELETE"},
        "admin_emergency_channel_state": {"INSERT", "UPDATE", "DELETE"},
    },
    "api": {
        "admin_emergency_delivery_events": {"INSERT", "UPDATE"},
        "admin_emergency_callback_dedup": {"INSERT", "UPDATE"},
    },
    "callback": {
        "admin_emergency_delivery_events": {"INSERT", "UPDATE"},
        "admin_emergency_callback_dedup": {"INSERT", "UPDATE"},
    },
    "admin_metrics": {},
}


def _telemetry_postgres_configured() -> bool:
    return all(os.environ.get(f"RAFIQ_{role.upper()}_DATABASE_URL")
               for role in ("migrate", "worker", "api", "callback", "admin_metrics"))


def test_migration_0038_revision_fits_alembic_and_extends_every_admin_revision_set():
    from fixture import database

    # alembic_version.version_num is varchar(32).
    assert database.ADMIN_TELEMETRY_SCHEMA_REVISION == "0038_admin_telemetry_writers"
    assert len(database.ADMIN_TELEMETRY_SCHEMA_REVISION) <= 32
    for revisions in (database.ADMIN_METRICS_SCHEMA_REVISIONS, database.ADMIN_SUPPORT_SCHEMA_REVISIONS,
                      database.ADMIN_SCHEMA_REVISIONS, database.RESEND_SCHEMA_REVISIONS,
                      database.FIXTURE_SCHEMA_REVISIONS):
        assert database.ADMIN_TELEMETRY_SCHEMA_REVISION in revisions


@pytest.mark.skipif(not _telemetry_postgres_configured(), reason="Requires multi-role PostgreSQL")
def test_migration_0038_scopes_telemetry_writers_and_keeps_metrics_read_only():
    from sqlalchemy.exc import ProgrammingError

    mode = os.environ["RAFIQ_MODE"]
    migrate_engine = engine_for("migrate")
    worker_engine = engine_for("worker")
    try:
        with migrate_engine.connect() as conn:
            def allowed(role: str, table: str, privilege: str) -> bool:
                return conn.execute(text("SELECT has_table_privilege(:role, :table, :privilege)"), {
                    "role": database_role(mode, role), "table": f"rafiq_fixture.{table}", "privilege": privilege,
                }).scalar_one()

            for role, writes in TELEMETRY_WRITES.items():
                for table in TELEMETRY_TABLES:
                    for privilege in ("INSERT", "UPDATE", "DELETE"):
                        assert allowed(role, table, privilege) is (privilege in writes.get(table, set())), (
                            role, table, privilege,
                        )
                assert allowed("admin_metrics", "admin_release_gates", "SELECT") is True
            # Runtime writers never read job rows directly. The worker gets aggregate counts only.
            for table in ("session_analysis_jobs", "paired_study_jobs", "what_if_runs", "mcp_report_jobs",
                          "lifecycle_events"):
                assert allowed("worker", table, "SELECT") is False
            snapshot = "rafiq_fixture.m10_operational_snapshot()"
            for role, expected in (("worker", True), ("api", False), ("callback", False), ("admin_metrics", False)):
                assert conn.execute(text("SELECT has_function_privilege(:role, :fn, 'EXECUTE')"), {
                    "role": database_role(mode, role), "fn": snapshot,
                }).scalar_one() is expected
        with worker_engine.connect() as conn:
            with pytest.raises(ProgrammingError, match="permission denied"):
                conn.execute(text("SELECT count(*) FROM rafiq_fixture.paired_study_jobs"))
    finally:
        migrate_engine.dispose()
        worker_engine.dispose()


@pytest.mark.skipif(not _telemetry_postgres_configured(), reason="Requires multi-role PostgreSQL")
def test_worker_health_snapshot_reports_live_backlogs_through_service_health():
    from fixture.admin_metrics import admin_metrics_tx, get_service_health, record_worker_health_snapshot

    migrate_engine = engine_for("migrate")
    worker_engine = engine_for("worker")
    metrics_engine = engine_for("admin_metrics")
    subject = f"user_m10{uuid4().hex}"
    driver_id, job_id, report_id, event_reference = uuid4(), uuid4(), uuid4(), str(uuid4())
    first = datetime.now(timezone.utc).replace(microsecond=0)
    second = first + timedelta(seconds=90)
    try:
        with migrate_engine.begin() as conn:
            for table in ("admin_health_series", "admin_health_signals", "admin_emergency_channel_state"):
                conn.execute(text(f"DELETE FROM rafiq_fixture.{table}"))
            conn.execute(text("""
                INSERT INTO rafiq_fixture.admin_health_signals
                    (signal, last_sample_at, as_of, reading_status, reading_value, reading_unit)
                VALUES ('queueDepth', :old, :old, 'available', 7, 'jobs'),
                       ('apiLatencyP95', :old, :old, 'available', 120, 'ms')
            """), {"old": first - timedelta(days=31)})
            conn.execute(text("""
                INSERT INTO rafiq_fixture.admin_health_series
                    (signal, bucket_at, reading_status, reading_value, reading_unit)
                VALUES ('queueDepth', :old, 'available', 7, 'jobs'),
                       ('apiLatencyP95', :old, 'available', 120, 'ms')
            """), {"old": first - timedelta(days=31)})
            email_eligible = conn.execute(text("""
                SELECT status = 'eligible' FROM rafiq_fixture.emergency_channel_qualification WHERE channel = 'email'
            """)).scalar_one()

        with worker_engine.begin() as conn:
            before = record_worker_health_snapshot(conn, now=first)
        assert before["workerAvailability"] == 100.0

        # A queued Studio job waiting ten minutes, a queued report job and a purge past its 30-day deadline.
        # Report tables force row-level security, so this also proves the definer can count them.
        with migrate_engine.begin() as conn:
            conn.execute(text("""
                INSERT INTO rafiq_fixture.driver_accounts (id, clerk_subject) VALUES (:id, :subject)
            """), {"id": driver_id, "subject": subject})
            conn.execute(text("""
                INSERT INTO rafiq_fixture.paired_study_jobs
                    (id, driver_id, request_key, authority_revision, accepted, input_revision, created_at, updated_at)
                VALUES (:id, :driver, :key, 0, '{}'::jsonb, :revision, :queued, :queued)
            """), {"id": job_id, "driver": driver_id, "key": uuid4(), "revision": "a" * 64,
                   "queued": datetime.now(timezone.utc) - timedelta(minutes=10)})
            conn.execute(text("""
                INSERT INTO rafiq_fixture.mcp_report_jobs
                    (id, driver_id, client_id, grant_id, request_id, request_body, kind, source_session_ids,
                     plan, expires_at, state)
                VALUES (:id, :driver, 'm10-snapshot-client', :grant_id, :request_id, '{}', 'session',
                        ARRAY[]::uuid[], '{}'::jsonb, :expires, 'queued')
            """), {"id": report_id, "driver": driver_id, "grant_id": uuid4(), "request_id": uuid4(),
                   "expires": datetime.now(timezone.utc) + timedelta(hours=1)})
            conn.execute(text("""
                INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason, effective_at)
                VALUES ('clip', :reference, :subject, :driver, 'expired', :effective)
            """), {"reference": event_reference, "subject": subject, "driver": driver_id,
                   "effective": datetime.now(timezone.utc) - timedelta(days=40)})

        with worker_engine.begin() as conn:
            after = record_worker_health_snapshot(conn, now=second)
        assert after["queueDepth"] == before["queueDepth"] + 1
        assert after["purgeOverdue"] == before["purgeOverdue"] + 1
        assert after["reportQueueDepth"] == before["reportQueueDepth"] + 1
        assert after["oldestPendingJob"] >= 600

        with migrate_engine.connect() as conn:
            series = conn.execute(text("""
                SELECT signal, count(*) AS points FROM rafiq_fixture.admin_health_series GROUP BY signal
            """)).mappings().all()
            channel = conn.execute(text("""
                SELECT qualification, telemetry_complete, last_sample_at
                FROM rafiq_fixture.admin_emergency_channel_state WHERE channel = 'email'
            """)).mappings().one()
        # Two minute buckets per worker signal. Expired worker points are pruned; other producers' are kept.
        assert {row["signal"]: row["points"] for row in series} == {
            "workerAvailability": 2, "queueDepth": 2, "oldestPendingJob": 2, "reportQueueDepth": 2,
            "purgeOverdue": 2, "apiLatencyP95": 1,
        }
        assert channel["qualification"] == ("qualified" if email_eligible else "notQualified")
        assert channel["telemetry_complete"] is True
        assert channel["last_sample_at"] == second

        # A04 reads the producer's rows through the read-only metrics role.
        with admin_metrics_tx(metrics_engine) as conn:
            health = get_service_health(conn, window="1h", cutoff=second + timedelta(seconds=30))
        signals = {signal.signal: signal for signal in health.signals}
        assert signals["workerAvailability"].status == "healthy"
        assert signals["workerAvailability"].reading.value == 100.0
        assert signals["queueDepth"].reading.value == after["queueDepth"]
        assert signals["purgeOverdue"].status == "degraded"
        assert len(signals["queueDepth"].series) == 2
        assert signals["apiLatencyP95"].status == "unknown"
        assert signals["apiAvailability"].status == "unknown"
    finally:
        with migrate_engine.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.lifecycle_events WHERE reference = :reference"),
                         {"reference": event_reference})
            conn.execute(text("DELETE FROM rafiq_fixture.paired_study_jobs WHERE id = :id"), {"id": job_id})
            conn.execute(text("DELETE FROM rafiq_fixture.mcp_report_jobs WHERE id = :id"), {"id": report_id})
            conn.execute(text("DELETE FROM rafiq_fixture.driver_accounts WHERE id = :id"), {"id": driver_id})
            for table in ("admin_health_series", "admin_health_signals", "admin_emergency_channel_state"):
                conn.execute(text(f"DELETE FROM rafiq_fixture.{table}"))
        for engine in (migrate_engine, worker_engine, metrics_engine):
            engine.dispose()
