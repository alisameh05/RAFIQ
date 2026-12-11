from datetime import datetime, timedelta, timezone
import logging
import os
from pathlib import Path
import sqlite3
from time import time
from uuid import UUID, uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
import httpx
import jwt
import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from fixture.accounts import AccountSettings, create_account_app
from fixture.admin_auth import _hotp_code
from fixture.admin_operator import bootstrap_first_owner
from fixture.admin_routes import AdminEngines
from fixture.database import (
    ADMIN_SUPPORT_SCHEMA_REVISION,
    database_role,
    engine_for,
)

WEB = "https://entry.example"
ISSUER = "https://identity.example"
ADMIN = "/api/v1/admin"
MIGRATION_FILE = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0031_admin_account_support.py"


def _parse_iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _create_sqlite_support_engine():
    sqlite_conn = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
    sqlite_conn.create_function("gen_random_uuid", 0, lambda: str(uuid4()))
    sqlite_conn.create_function("clock_timestamp", 0, lambda: datetime.now(timezone.utc).isoformat())
    sqlite_conn.create_function("pg_advisory_xact_lock", 1, lambda _key: 1)
    sqlite_conn.create_function("pg_advisory_xact_lock_shared", 1, lambda _key: 1)
    gucs: dict[str, str] = {}
    sqlite_conn.create_function("set_config", 3, lambda k, v, _local: gucs.setdefault(k, v) or v)
    sqlite_conn.create_function("current_setting", 2, lambda k, _missing: gucs.get(k))
    sqlite_conn.execute("ATTACH DATABASE ':memory:' AS rafiq_fixture")
    sqlite_conn.executescript("""
        CREATE TABLE rafiq_fixture.alembic_version (version_num text NOT NULL);
        INSERT INTO rafiq_fixture.alembic_version (version_num) VALUES ('0031_admin_account_support');

        CREATE TABLE rafiq_fixture.lifecycle_recovery (
            singleton integer PRIMARY KEY,
            closed integer NOT NULL DEFAULT 0
        );
        INSERT INTO rafiq_fixture.lifecycle_recovery (singleton, closed) VALUES (1, 0);

        CREATE TABLE rafiq_fixture.driver_accounts (
            id text PRIMARY KEY,
            clerk_subject text NOT NULL UNIQUE,
            display_name text,
            accepted_version text,
            restricted integer NOT NULL DEFAULT 0,
            registered_email text,
            email_verified integer NOT NULL DEFAULT 0,
            created_at text NOT NULL
        );

        CREATE TABLE rafiq_fixture.controlled_use_publication (
            singleton integer PRIMARY KEY,
            version text NOT NULL,
            conditions text NOT NULL
        );

        CREATE TABLE rafiq_fixture.driver_identity_lifecycle (
            clerk_subject text PRIMARY KEY,
            state text NOT NULL,
            provider_revision integer NOT NULL DEFAULT 0,
            restriction_revision integer NOT NULL DEFAULT 0,
            fresh_session_after integer NOT NULL DEFAULT 0
        );

        CREATE VIEW rafiq_fixture.m01_support_accounts AS
        SELECT
            a.id AS account_id,
            a.registered_email AS registered_email,
            CASE WHEN a.email_verified = 1 THEN 'verified' ELSE 'unverified' END AS verification_status,
            CASE
                WHEN a.restricted = 1 OR l.state = 'restricted' THEN 'restricted'
                ELSE 'active'
            END AS account_status,
            a.created_at AS signed_up_at
        FROM rafiq_fixture.driver_accounts a
        LEFT JOIN rafiq_fixture.driver_identity_lifecycle l
            ON l.clerk_subject = a.clerk_subject
        WHERE l.state IS NULL OR l.state <> 'deleted';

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
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE rafiq_fixture.admin_invitations (
            id text PRIMARY KEY,
            token_sha256 text NOT NULL UNIQUE,
            normalized_email text NOT NULL,
            perm_view_metrics integer NOT NULL DEFAULT 0,
            perm_account_support integer NOT NULL DEFAULT 0,
            perm_suspension integer NOT NULL DEFAULT 0,
            invited_by_admin_id text NOT NULL,
            expires_at text NOT NULL,
            consumed_at text,
            consumed_by_admin_id text,
            revoked_at text,
            created_at text NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_mfa_enrollments (
            id text PRIMARY KEY,
            admin_id text NOT NULL,
            totp_secret_encrypted blob NOT NULL,
            expires_at text NOT NULL,
            consumed_at text,
            superseded_at text,
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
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
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (admin_id, code_sha256)
        );

        CREATE TABLE rafiq_fixture.admin_rate_limits (
            bucket_key text PRIMARY KEY,
            window_started_at text NOT NULL,
            attempts integer NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_support_messages (
            id text PRIMARY KEY,
            actor_id text NOT NULL,
            account_id text NOT NULL,
            kind text NOT NULL,
            idempotency_key text NOT NULL,
            state text NOT NULL,
            request_id text NOT NULL,
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (actor_id, idempotency_key)
        );

        CREATE TABLE rafiq_fixture.admin_audit_events (
            id text PRIMARY KEY,
            seq integer,
            actor_id text NOT NULL,
            action text NOT NULL,
            outcome text NOT NULL,
            at text NOT NULL,
            request_id text NOT NULL,
            target_reference text,
            target_account_id text,
            reason_code text,
            retention_expires_at text NOT NULL,
            scrubbed_at text
        );
    """)
    sqlite_conn.commit()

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

        def _convert_val(self, col_name: str, val):
            if val is None:
                return None
            if col_name in ("id", "account_id", "admin_id", "actor_id", "target_account_id") and isinstance(val, str):
                try:
                    return UUID(val)
                except ValueError:
                    return val
            if col_name in (
                "expires_at", "consumed_at", "superseded_at", "revoked_at", "created_at", "updated_at",
                "mfa_verified_at", "fresh_verified_at", "mfa_enrolled_at", "used_at", "window_started_at",
                "at", "retention_expires_at", "scrubbed_at", "signed_up_at",
            ) and isinstance(val, str):
                try:
                    dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
                    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
                except ValueError:
                    return val
            if (col_name in ("perm_view_metrics", "perm_account_support", "perm_suspension", "restricted", "email_verified") or "closed" in col_name.lower()) and isinstance(val, int):
                return bool(val)
            return val

        def mappings(self):
            cols = [d[0] for d in (self._description or [])]
            rows = [{col: self._convert_val(col, raw[idx]) for idx, col in enumerate(cols)} for raw in self._cursor.fetchall()]
            return _CompatRows(rows)

        def scalars(self):
            cols = [d[0] for d in (self._description or [])]
            col = cols[0] if cols else ""
            vals = [self._convert_val(col, raw[0]) for raw in self._cursor.fetchall()]
            return _CompatRows(vals)

        def scalar_one(self):
            return self.scalars().one()

        def scalar_one_or_none(self):
            return self.scalars().one_or_none()

    class _CompatConnection:
        def __init__(self, raw_conn):
            self._raw = raw_conn

        def execute(self, statement, params=None):
            sql = statement.text if hasattr(statement, "text") else str(statement)
            bound = dict(params or {})
            normalized_params = {}
            for k, v in bound.items():
                if isinstance(v, UUID):
                    normalized_params[k] = str(v)
                elif isinstance(v, datetime):
                    normalized_params[k] = v.astimezone(timezone.utc).isoformat()
                elif isinstance(v, bool):
                    normalized_params[k] = int(v)
                else:
                    normalized_params[k] = v
            sql = sql.replace("::uuid", "").replace("::text", "").replace("::timestamptz", "")
            sql = sql.replace("clock_timestamp()", "CURRENT_TIMESTAMP")
            sql = sql.replace("FOR UPDATE", "").replace("FOR SHARE", "")
            sql = sql.replace("IS DISTINCT FROM", "IS NOT")
            sql = sql.replace("WHERE current_user = :role", "WHERE :role IS NOT NULL")
            sql = sql.replace("excluded.", "EXCLUDED.")
            if "INSERT INTO rafiq_fixture.admin_principals" in sql and "DEFAULT" not in sql and "id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.admin_principals\n                    (",
                    "INSERT INTO rafiq_fixture.admin_principals\n                    (id, ",
                ).replace("VALUES (", "VALUES (:id, ")
            if "INSERT INTO rafiq_fixture.admin_mfa_enrollments" in sql and "(id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("created_at", datetime.now(timezone.utc).isoformat())
                sql = sql.replace(
                    "(admin_id, totp_secret_encrypted, expires_at)",
                    "(id, admin_id, totp_secret_encrypted, expires_at, created_at)",
                ).replace(
                    "(:admin_id, :secret, :expires_at)",
                    "(:id, :admin_id, :secret, :expires_at, :created_at)",
                )
            if "INSERT INTO rafiq_fixture.admin_recovery_codes" in sql and "(id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                sql = sql.replace(
                    "(admin_id, code_sha256)",
                    "(id, admin_id, code_sha256)",
                ).replace(
                    "(:admin_id, :digest)",
                    "(:id, :admin_id, :digest)",
                )
            if "INSERT INTO rafiq_fixture.admin_audit_events" in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("at", datetime.now(timezone.utc).isoformat())
                normalized_params.setdefault(
                    "retention_expires_at",
                    (datetime.now(timezone.utc) + timedelta(days=90)).isoformat(),
                )
                sql = sql.replace(
                    "(actor_id, action, outcome, request_id, target_reference, target_account_id, reason_code)",
                    "(id, actor_id, action, outcome, at, request_id, target_reference, target_account_id, reason_code, retention_expires_at)",
                ).replace(
                    "(:actor_id, :action, :outcome, :request_id, :target_reference, :target_account_id, :reason_code)",
                    "(:id, :actor_id, :action, :outcome, :at, :request_id, :target_reference, :target_account_id, :reason_code, :retention_expires_at)",
                )
            if "INSERT INTO rafiq_fixture.admin_support_messages" in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("now", datetime.now(timezone.utc).isoformat())
                sql = sql.replace(
                    "(actor_id, account_id, kind, idempotency_key, state, request_id)",
                    "(id, actor_id, account_id, kind, idempotency_key, state, request_id, created_at, updated_at)",
                ).replace(
                    "(:actor_id, :account_id, :kind, :idempotency_key, 'pending', :request_id)",
                    "(:id, :actor_id, :account_id, :kind, :idempotency_key, 'pending', :request_id, :now, :now)",
                )

            cur = self._raw.cursor()
            if "RETURNING " in sql:
                base_sql, returning_clause = sql.split("RETURNING ", 1)
                cur.execute(base_sql, normalized_params)
                cols = [c.strip() for c in returning_clause.split(",")]
                row = {c: _CompatResult._convert_val(None, c, normalized_params.get(c)) for c in cols}
                class _ReturningResult:
                    def __init__(self, r):
                        self._r = r
                    def scalar_one(self):
                        return next(iter(self._r.values()))
                    def mappings(self):
                        return _CompatRows([self._r])
                return _ReturningResult(row)
            cur.execute(sql, normalized_params)
            return _CompatResult(cur, cur.description)

    class _CompatTx:
        def __init__(self, raw_conn):
            self._conn = _CompatConnection(raw_conn)
            self._started = False

        def __enter__(self):
            if not self._conn._raw.in_transaction:
                self._conn._raw.execute("BEGIN")
                self._started = True
            return self._conn

        def __exit__(self, exc_type, exc, tb):
            if not self._started:
                return False
            if exc_type is None:
                self._conn._raw.execute("COMMIT")
            else:
                self._conn._raw.execute("ROLLBACK")
            return False

    engine.begin = lambda: _CompatTx(sqlite_conn)
    engine.connect = lambda: _CompatTx(sqlite_conn)
    return engine, sqlite_conn


def _live_postgres_configured() -> bool:
    return bool(
        os.environ.get("RAFIQ_MIGRATE_DATABASE_URL")
        and os.environ.get("RAFIQ_ADMIN_AUTH_DATABASE_URL")
        and os.environ.get("RAFIQ_ADMIN_SUPPORT_DATABASE_URL")
    )


@pytest.fixture
def support_env(monkeypatch):
    monkeypatch.setenv("RAFIQ_ADMIN_MFA_KEY", "test-admin-mfa-encryption-key-0123456789")
    monkeypatch.setenv("RAFIQ_MODE", "local-fixture")
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode("ascii")
    settings = AccountSettings(WEB, ISSUER, pem, "sk_test_fixture", "2026.11", local_fixture=True)

    subjects = {
        "owner": "user_adminOwner001",
        "support_staff": "user_adminSupport001",
        "metrics_staff": "user_adminMetrics001",
    }
    users = {
        subjects["owner"]: {"email": "owner@example.net", "verified": True, "banned": False, "locked": False},
        subjects["support_staff"]: {"email": "support@example.net", "verified": True, "banned": False, "locked": False},
        subjects["metrics_staff"]: {"email": "metrics@example.net", "verified": True, "banned": False, "locked": False},
    }
    sent_messages: list[dict] = []
    clerk_behavior: dict = {"status_code": 202, "raise_error": None}

    def issue_session(subject: str, *, session_id: str | None = None):
        sid = session_id or f"sess_{uuid4().hex[:16]}"
        now = int(time())
        token = jwt.encode(
            {"sub": subject, "sid": sid, "azp": WEB, "iss": ISSUER, "sts": "active", "iat": now, "nbf": now - 1, "exp": now + 300},
            key,
            algorithm="RS256",
        )
        return {"Authorization": f"Bearer {token}"}, sid

    def clerk(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1/")
        if request.method == "POST" and path == "identity_lifecycle/messages":
            if clerk_behavior["raise_error"] is not None:
                raise clerk_behavior["raise_error"]
            body = request.read()
            import json
            payload = json.loads(body.decode("utf-8"))
            sent_messages.append(payload)
            if clerk_behavior["status_code"] >= 400:
                return httpx.Response(clerk_behavior["status_code"], json={"errors": [{"message": "provider_error"}]})
            return httpx.Response(
                clerk_behavior["status_code"],
                json={"id": "msg_secret_123", "token": "secret_tok_999", "code": "999999", "body": "Do not leak"},
            )
        if path.startswith("sessions/"):
            sid = path.split("/", 1)[1]
            return httpx.Response(200, json={"id": sid, "user_id": request.headers.get("X-Subject") or "", "status": "active"})
        return httpx.Response(404)

    # Override sessions/{sid} properly by tracking issued tokens -> subject
    issued_sessions: dict[str, str] = {}

    def issue_tracked_session(subject: str, *, session_id: str | None = None):
        headers, sid = issue_session(subject, session_id=session_id)
        issued_sessions[sid] = subject
        return headers, sid

    def clerk_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1/")
        if path.startswith("sessions/"):
            sid = path.split("/", 1)[1]
            sub = issued_sessions.get(sid)
            if not sub:
                return httpx.Response(404)
            return httpx.Response(200, json={"id": sid, "user_id": sub, "status": "active", "created_at": int(time())})
        if path.startswith("users/"):
            sub = path.split("/", 1)[1]
            u = users.get(sub)
            if not u:
                return httpx.Response(404)
            return httpx.Response(200, json={
                "id": sub,
                "banned": u["banned"],
                "locked": u["locked"],
                "primary_email_address_id": "idn_primary",
                "email_addresses": [{
                    "id": "idn_primary",
                    "email_address": u["email"],
                    "verification": {"status": "verified" if u["verified"] else "unverified"},
                }],
            })
        return clerk(request)

    if _live_postgres_configured():
        migrate_engine = engine_for("migrate")
        api_engine = engine_for("api")
        auth_engine = engine_for("admin_auth")
        support_engine = engine_for("admin_support")
        with migrate_engine.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.admin_support_messages"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_rate_limits"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_recovery_codes"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_session_mfa"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_mfa_enrollments"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_invitations"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_principals"))
            conn.execute(
                text("""
                    DELETE FROM rafiq_fixture.driver_identity_lifecycle
                    WHERE clerk_subject IN ('user_driverOne001', 'user_driverTwo002', 'user_driverDel003')
                """)
            )
            conn.execute(
                text("""
                    DELETE FROM rafiq_fixture.driver_accounts
                    WHERE clerk_subject IN ('user_driverOne001', 'user_driverTwo002', 'user_driverDel003')
                """)
            )
        admin_engines = AdminEngines(auth=auth_engine, support=support_engine)
        using_postgres = True
    else:
        compat_engine, raw_sqlite = _create_sqlite_support_engine()
        migrate_engine = compat_engine
        api_engine = compat_engine
        auth_engine = compat_engine
        support_engine = compat_engine
        admin_engines = AdminEngines(auth=compat_engine, support=compat_engine)
        using_postgres = False

    with httpx.Client(transport=httpx.MockTransport(clerk_handler), base_url="https://api.clerk.com/v1/") as provider:
        app = create_account_app(settings, api_engine, provider, admin_engines=admin_engines)
        with TestClient(app) as client:
            yield {
                "client": client,
                "settings": settings,
                "issue_session": issue_tracked_session,
                "subjects": subjects,
                "migrate_engine": migrate_engine,
                "auth_engine": auth_engine,
                "support_engine": support_engine,
                "api_engine": api_engine,
                "using_postgres": using_postgres,
                "sent_messages": sent_messages,
                "clerk_behavior": clerk_behavior,
            }

    if using_postgres:
        with migrate_engine.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.admin_support_messages"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_rate_limits"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_recovery_codes"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_session_mfa"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_mfa_enrollments"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_invitations"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_principals"))
            conn.execute(
                text("""
                    DELETE FROM rafiq_fixture.driver_identity_lifecycle
                    WHERE clerk_subject IN ('user_driverOne001', 'user_driverTwo002', 'user_driverDel003')
                """)
            )
            conn.execute(
                text("""
                    DELETE FROM rafiq_fixture.driver_accounts
                    WHERE clerk_subject IN ('user_driverOne001', 'user_driverTwo002', 'user_driverDel003')
                """)
            )
        for eng in (migrate_engine, api_engine, auth_engine, support_engine):
            eng.dispose()
    else:
        raw_sqlite.close()


# --- Seam 1: Narrow M01 DB Interface & Role Isolation ---


def test_migration_0030_provisions_narrow_m01_support_interface_and_role_isolation(support_env):
    if MIGRATION_FILE.exists():
        sql = MIGRATION_FILE.read_text(encoding="utf-8")
        assert "TO rafiq_admin_support" in sql
        assert "m01_support_accounts" in sql
        assert "admin_support_messages" in sql
    assert database_role("local-fixture", "admin_support") == "rafiq_admin_support"
    assert database_role("hosted-validation", "admin_support") == "rafiq_validation_admin_support"
    assert ADMIN_SUPPORT_SCHEMA_REVISION == "0031_admin_account_support"

    if support_env["using_postgres"]:
        from sqlalchemy.exc import ProgrammingError
        expected_cols = {
            "account_id",
            "registered_email",
            "verification_status",
            "account_status",
            "signed_up_at",
        }
        with support_env["migrate_engine"].connect() as conn:
            view_cols = set(
                conn.execute(
                    text("""
                        SELECT column_name FROM information_schema.columns
                        WHERE table_schema = 'rafiq_fixture' AND table_name = 'm01_support_accounts'
                    """)
                ).scalars().all()
            )
            assert view_cols == expected_cols
            granted_view_cols = set(
                conn.execute(
                    text("""
                        SELECT column_name FROM information_schema.column_privileges
                        WHERE table_schema = 'rafiq_fixture'
                          AND table_name = 'm01_support_accounts'
                          AND grantee = 'rafiq_admin_support'
                    """)
                ).scalars().all()
            )
            assert granted_view_cols == expected_cols
            support_tables = set(
                conn.execute(
                    text("""
                        SELECT table_name FROM information_schema.table_privileges
                        WHERE table_schema = 'rafiq_fixture' AND grantee = 'rafiq_admin_support'
                        UNION
                        SELECT table_name FROM information_schema.column_privileges
                        WHERE table_schema = 'rafiq_fixture' AND grantee = 'rafiq_admin_support'
                    """)
                ).scalars().all()
            )
            assert "m01_support_accounts" in support_tables
            for forbidden in (
                "driver_accounts",
                "driver_identity_lifecycle",
                "sessions",
                "session_records",
                "clips",
                "emergency_contacts",
                "admin_principals",
            ):
                assert forbidden not in support_tables
        for forbidden_table in ("driver_accounts", "sessions", "clips", "emergency_contacts"):
            with support_env["support_engine"].connect() as conn:
                with pytest.raises(ProgrammingError):
                    conn.execute(text(f"SELECT count(*) FROM rafiq_fixture.{forbidden_table}"))


# --- Seam 2: lookupSupportedAccount HTTP Seam ---


def _seed_admin_actors(support_env):
    client = support_env["client"]
    owner_id = bootstrap_first_owner(
        support_env["migrate_engine"],
        clerk_subject=support_env["subjects"]["owner"],
        email="owner@example.net",
    )
    owner_headers, owner_sid = support_env["issue_session"](support_env["subjects"]["owner"])
    secret = _enroll_admin_for_test(client, owner_headers)
    # Create support-only staff and metrics-only staff directly in admin_principals + active MFA session
    support_headers, support_sid = support_env["issue_session"](support_env["subjects"]["support_staff"])
    metrics_headers, metrics_sid = support_env["issue_session"](support_env["subjects"]["metrics_staff"])
    support_id = uuid4()
    metrics_id = uuid4()
    now = datetime.now(timezone.utc)
    with support_env["migrate_engine"].begin() as conn:
        for pid, sub, email, vm, sup in (
            (support_id, support_env["subjects"]["support_staff"], "support@example.net", False, True),
            (metrics_id, support_env["subjects"]["metrics_staff"], "metrics@example.net", True, False),
        ):
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_principals
                        (id, clerk_subject, normalized_email, role, state,
                         perm_view_metrics, perm_account_support, perm_suspension, mfa_enrolled_at, created_at, updated_at)
                    VALUES
                        (:id, :sub, :email, 'staff', 'active', :vm, :sup, false, :now, :now, :now)
                """),
                {"id": pid, "sub": sub, "email": email, "vm": vm, "sup": sup, "now": now},
            )
            sid = support_sid if sup else metrics_sid
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_session_mfa
                        (admin_id, clerk_session_id, mfa_verified_at, fresh_verified_at)
                    VALUES (:id, :sid, :now, :now)
                """),
                {"id": pid, "sid": sid, "now": now},
            )
    return {
        "owner": {"id": owner_id, "headers": owner_headers, "secret": secret},
        "support": {"id": support_id, "headers": support_headers},
        "metrics": {"id": metrics_id, "headers": metrics_headers},
    }


def _enroll_admin_for_test(client: TestClient, headers: dict[str, str]) -> str:
    from urllib.parse import parse_qs, urlsplit
    started = client.post(f"{ADMIN}/mfa/enrollment", headers=headers)
    assert started.status_code == 201
    payload = started.json()
    secret = parse_qs(urlsplit(payload["setupUri"]).query)["secret"][0]
    code = _hotp_code(secret, int(datetime.now(timezone.utc).timestamp()) // 30)
    verified = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=headers,
        json={"enrollmentId": payload["enrollmentId"], "code": code},
    )
    assert verified.status_code == 200
    return secret


def _seed_drivers(support_env):
    d1_id = uuid4()
    d2_id = uuid4()
    d3_id = uuid4()
    created = datetime(2026, 11, 9, 13, 10, 0, tzinfo=timezone.utc)
    with support_env["migrate_engine"].begin() as conn:
        for did, sub, email, verified, restricted, created_at in (
            (d1_id, "user_driverOne001", "nour@example.net", True, False, created),
            (d2_id, "user_driverTwo002", "unverified.driver@example.net", False, False, created + timedelta(days=1)),
            (d3_id, "user_driverDel003", "deleted.driver@example.net", True, False, created + timedelta(days=2)),
        ):
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.driver_accounts
                        (id, clerk_subject, registered_email, email_verified, restricted, created_at)
                    VALUES (:id, :sub, :email, :verified, :restricted, :created_at)
                """),
                {
                    "id": did,
                    "sub": sub,
                    "email": email,
                    "verified": verified,
                    "restricted": restricted,
                    "created_at": created_at,
                },
            )
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.driver_identity_lifecycle (clerk_subject, state, provider_revision)
                VALUES ('user_driverDel003', 'deleted', 1)
            """)
        )
    return {"verified_active": d1_id, "unverified_active": d2_id, "deleted": d3_id}


def test_lookup_supported_account_auth_normalization_audit_hygiene_and_rate_limit(support_env, caplog):
    actors = _seed_admin_actors(support_env)
    drivers = _seed_drivers(support_env)
    client = support_env["client"]

    # Metrics-only staff is denied (403)
    denied = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=actors["metrics"]["headers"],
        json={"registeredEmail": "nour@example.net"},
    )
    assert denied.status_code == 403
    assert denied.json()["code"] == "insufficient_admin_permissions"

    # Support-only staff looks up by unnormalized email -> exact match, 5 fields only
    by_email = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=actors["support"]["headers"],
        json={"registeredEmail": "  Nour@Example.NET  "},
    )
    assert by_email.status_code == 200
    assert by_email.headers["cache-control"] == "private, no-store"
    assert by_email.headers["x-request-id"]
    body = by_email.json()
    assert set(body.keys()) == {"accountId", "registeredEmail", "verificationStatus", "accountStatus", "signedUpAt"}
    assert body["accountId"] == str(drivers["verified_active"])
    assert body["registeredEmail"] == "nour@example.net"
    assert body["verificationStatus"] == "verified"
    assert body["accountStatus"] == "active"

    # Owner looks up second driver by UUID
    by_id = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=actors["owner"]["headers"],
        json={"accountId": str(drivers["unverified_active"])},
    )
    assert by_id.status_code == 200
    assert by_id.json()["verificationStatus"] == "unverified"

    # Unmatched email miss returns neutral 404 and NEVER logs or audits the unmatched email string
    caplog.set_level(logging.DEBUG)
    miss_email = "SecretUnmatchedEmail@Example.Org"
    missed = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=actors["support"]["headers"],
        json={"registeredEmail": miss_email},
    )
    assert missed.status_code == 404
    assert missed.json()["code"] == "account_not_found"
    assert miss_email.lower() not in caplog.text.lower()

    # Deleted account is also a neutral 404
    deleted_resp = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=actors["support"]["headers"],
        json={"accountId": str(drivers["deleted"])},
    )
    assert deleted_resp.status_code == 404

    with support_env["migrate_engine"].connect() as conn:
        audits = conn.execute(
            text("""
                SELECT actor_id, action, outcome, target_reference, target_account_id, reason_code
                FROM rafiq_fixture.admin_audit_events
                WHERE action = 'admin_support_lookup' AND actor_id = :actor_id
                ORDER BY at ASC
            """),
            {"actor_id": actors["support"]["id"]},
        ).mappings().all()
        assert any(a["outcome"] == "succeeded" and a["target_account_id"] == drivers["verified_active"] for a in audits)
        assert any(a["outcome"] == "failed" and a["target_reference"] is None and a["reason_code"] == "not_found" for a in audits)
        assert all(miss_email.lower() not in str(a).lower() for a in audits)

    # Per-actor rate limit triggers 429 with Retry-After
    statuses = []
    for _ in range(25):
        resp = client.post(
            f"{ADMIN}/support/accounts/lookup",
            headers=actors["support"]["headers"],
            json={"accountId": str(drivers["verified_active"])},
        )
        statuses.append(resp.status_code)
        if resp.status_code == 429:
            assert int(resp.headers["retry-after"]) >= 1
            assert resp.json()["code"] == "rate_limited"
            break
    assert 429 in statuses


# --- Seam 3: sendSupportMessage HTTP Seam ---


def test_send_support_message_eligibility_idempotency_conflict_and_privacy(support_env, caplog):
    actors = _seed_admin_actors(support_env)
    drivers = _seed_drivers(support_env)
    client = support_env["client"]
    caplog.set_level(logging.DEBUG)

    # Metrics-only staff is denied (403)
    denied = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers={**actors["metrics"]["headers"], "Idempotency-Key": "idem-metrics-1"},
        json={"kind": "recovery"},
    )
    assert denied.status_code == 403

    # Missing Idempotency-Key -> 400
    missing_key = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers=actors["support"]["headers"],
        json={"kind": "recovery"},
    )
    assert missing_key.status_code == 400
    assert missing_key.json()["code"] == "idempotency_key_required"

    # Eligibility: unverified account rejects recovery (409), accepts verification (202)
    bad_recovery = client.post(
        f"{ADMIN}/support/accounts/{drivers['unverified_active']}/messages",
        headers={**actors["support"]["headers"], "Idempotency-Key": "idem-unver-rec"},
        json={"kind": "recovery"},
    )
    assert bad_recovery.status_code == 409
    assert bad_recovery.json()["code"] == "message_not_eligible"

    ok_verif = client.post(
        f"{ADMIN}/support/accounts/{drivers['unverified_active']}/messages",
        headers={**actors["support"]["headers"], "Idempotency-Key": "idem-verif-1"},
        json={"kind": "verification"},
    )
    assert ok_verif.status_code == 202
    assert ok_verif.headers["cache-control"] == "private, no-store"
    assert ok_verif.json() == {"state": "accepted"}
    assert len(support_env["sent_messages"]) == 1
    assert support_env["sent_messages"][0] == {
        "email_address": "unverified.driver@example.net",
        "kind": "verification",
    }

    # Privacy: no provider secrets/codes/tokens/payloads in response or logs
    for secret_val in ("msg_secret_123", "secret_tok_999", "999999", "Do not leak"):
        assert secret_val not in ok_verif.text
        assert secret_val not in caplog.text

    # Idempotency deduplication: same actor, account, kind, key -> 202 without duplicate send
    dup_verif = client.post(
        f"{ADMIN}/support/accounts/{drivers['unverified_active']}/messages",
        headers={**actors["support"]["headers"], "Idempotency-Key": "idem-verif-1"},
        json={"kind": "verification"},
    )
    assert dup_verif.status_code == 202
    assert dup_verif.json() == {"state": "accepted"}
    assert len(support_env["sent_messages"]) == 1

    # Idempotency conflict: same actor + key, different target or kind -> 409
    conflict = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers={**actors["support"]["headers"], "Idempotency-Key": "idem-verif-1"},
        json={"kind": "recovery"},
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "idempotency_conflict"

    # Verified account rejects verification (409), accepts recovery (202)
    bad_verif = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-ver-bad"},
        json={"kind": "verification"},
    )
    assert bad_verif.status_code == 409

    # Simulate upstream failure -> durable intent recorded as 'failed', retry with same key succeeds
    support_env["clerk_behavior"]["status_code"] = 503
    failed_rec = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-rec-retry"},
        json={"kind": "recovery"},
    )
    assert failed_rec.status_code == 502

    with support_env["migrate_engine"].connect() as conn:
        state = conn.execute(
            text("""
                SELECT state FROM rafiq_fixture.admin_support_messages
                WHERE actor_id = :actor_id AND idempotency_key = 'idem-rec-retry'
            """),
            {"actor_id": actors["owner"]["id"]},
        ).scalar_one()
        assert state == "failed"

    support_env["clerk_behavior"]["status_code"] = 202
    retried_rec = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-rec-retry"},
        json={"kind": "recovery"},
    )
    assert retried_rec.status_code == 202
    assert retried_rec.json() == {"state": "accepted"}
    assert len(support_env["sent_messages"]) == 3
    assert support_env["sent_messages"][2] == {
        "email_address": "nour@example.net",
        "kind": "recovery",
    }


def test_send_support_message_per_target_and_per_actor_rate_limits(support_env):
    actors = _seed_admin_actors(support_env)
    drivers = _seed_drivers(support_env)
    client = support_env["client"]

    # Per-target limit is 3 within window
    for idx in range(3):
        resp = client.post(
            f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
            headers={**actors["support"]["headers"], "Idempotency-Key": f"idem-target-{idx}"},
            json={"kind": "recovery"},
        )
        assert resp.status_code == 202

    limited = client.post(
        f"{ADMIN}/support/accounts/{drivers['verified_active']}/messages",
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-target-4"},
        json={"kind": "recovery"},
    )
    assert limited.status_code == 429
    assert int(limited.headers["retry-after"]) >= 1
    assert limited.json()["code"] == "rate_limited"
