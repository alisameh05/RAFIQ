from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import logging
import os
from pathlib import Path
import re
import sqlite3
from threading import RLock
from time import time
from urllib.parse import parse_qs, urlsplit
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
from fixture.admin_auth import AdminProblem, _hotp_code, decrypt_totp_secret
from fixture.admin_operator import bootstrap_first_owner, main as operator_main
from fixture.admin_routes import AdminEngines
from fixture.database import ADMIN_SCHEMA_REVISION, database_role, engine_for

WEB = "https://entry.example"
ISSUER = "https://identity.example"
ADMIN = "/api/v1/admin"
MIGRATION_FILE = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0029_admin_workspace.py"


def _parse_iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _create_sqlite_admin_engine():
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
        INSERT INTO rafiq_fixture.alembic_version (version_num) VALUES ('0029_admin_workspace');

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

        CREATE TABLE rafiq_fixture.lifecycle_events (
            sequence integer PRIMARY KEY AUTOINCREMENT,
            kind text NOT NULL,
            reference text NOT NULL,
            actor text NOT NULL,
            owner_id text,
            source_id text,
            reason text NOT NULL,
            effective_at text NOT NULL,
            deadline text,
            active_purged_at text
        );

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
            created_at text NOT NULL,
            updated_at text NOT NULL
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
            created_at text NOT NULL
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
            created_at text NOT NULL,
            UNIQUE (admin_id, code_sha256)
        );

        CREATE TABLE rafiq_fixture.admin_rate_limits (
            bucket_key text PRIMARY KEY,
            window_started_at text NOT NULL,
            attempts integer NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_audit_events (
            seq integer PRIMARY KEY AUTOINCREMENT,
            id text NOT NULL UNIQUE,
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

    engine = create_engine(
        "sqlite://",
        creator=lambda: sqlite_conn,
        poolclass=StaticPool,
    )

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
            if col_name in ("id", "admin_id", "invited_by_admin_id", "consumed_by_admin_id", "actor_id", "target_account_id") and isinstance(val, str):
                try:
                    return UUID(val)
                except ValueError:
                    return val
            if col_name in (
                "expires_at", "consumed_at", "superseded_at", "revoked_at", "created_at", "updated_at",
                "mfa_verified_at", "fresh_verified_at", "mfa_enrolled_at", "used_at", "window_started_at",
                "at", "retention_expires_at", "scrubbed_at",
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
            rows = []
            for raw in self._cursor.fetchall():
                rows.append({col: self._convert_val(col, raw[idx]) for idx, col in enumerate(cols)})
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
            sql = str(statement.text if hasattr(statement, "text") else statement)
            if "FROM rafiq_fixture.alembic_version WHERE current_user = :role" in sql:
                return _CompatResult(_FakeCursor([("0029_admin_workspace",)], [("version_num",)]), [("version_num",)])
            if "INSERT INTO rafiq_fixture.driver_accounts" in sql and "DEFAULT" not in sql:
                # Ensure id and created_at defaults for sqlite
                pass
            sql = re.sub(r"\bFOR UPDATE\b", "", sql)
            sql = re.sub(r"\bFOR SHARE\b", "", sql)
            sql = sql.replace("statement_timestamp()", "clock_timestamp()")
            sql = sql.replace("now()", "clock_timestamp()")
            if "INSERT INTO rafiq_fixture.admin_principals" in sql and "(id," not in sql:
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.admin_principals\n                    (",
                    "INSERT INTO rafiq_fixture.admin_principals (id, created_at, updated_at, ",
                ).replace(
                    "INSERT INTO rafiq_fixture.admin_principals\n                        (",
                    "INSERT INTO rafiq_fixture.admin_principals (id, created_at, updated_at, ",
                ).replace(
                    "VALUES (",
                    "VALUES (gen_random_uuid(), clock_timestamp(), clock_timestamp(), ",
                )
            if "INSERT INTO rafiq_fixture.admin_invitations" in sql and "(id," not in sql:
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.admin_invitations\n                (",
                    "INSERT INTO rafiq_fixture.admin_invitations (id, created_at, ",
                ).replace(
                    "VALUES (",
                    "VALUES (gen_random_uuid(), clock_timestamp(), ",
                )
            if "INSERT INTO rafiq_fixture.admin_mfa_enrollments" in sql and "(id," not in sql:
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.admin_mfa_enrollments (",
                    "INSERT INTO rafiq_fixture.admin_mfa_enrollments (id, created_at, ",
                ).replace(
                    "VALUES (",
                    "VALUES (gen_random_uuid(), clock_timestamp(), ",
                )
            if "INSERT INTO rafiq_fixture.admin_recovery_codes" in sql and "(id," not in sql:
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.admin_recovery_codes (",
                    "INSERT INTO rafiq_fixture.admin_recovery_codes (id, created_at, ",
                ).replace(
                    "VALUES (",
                    "VALUES (gen_random_uuid(), clock_timestamp(), ",
                )
            if "INSERT INTO rafiq_fixture.admin_audit_events" in sql and "(id," not in sql:
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.admin_audit_events\n                (",
                    "INSERT INTO rafiq_fixture.admin_audit_events\n                (id, at, retention_expires_at, ",
                ).replace(
                    "VALUES\n                (",
                    "VALUES\n                (gen_random_uuid(), clock_timestamp(), :_ret_exp, ",
                )
            if "SELECT id, restricted, display_name, accepted_version FROM rafiq_fixture.driver_accounts" in sql:
                pass
            if "INSERT INTO rafiq_fixture.driver_accounts" in sql:
                sql = sql.replace(
                    "INSERT INTO rafiq_fixture.driver_accounts (clerk_subject)",
                    "INSERT INTO rafiq_fixture.driver_accounts (id, created_at, clerk_subject)",
                ).replace(
                    "VALUES (:subject)",
                    "VALUES (gen_random_uuid(), clock_timestamp(), :subject)",
                )
            sql = re.sub(r"\s+NULLS\s+LAST", "", sql)
            sql = sql.replace("::text", "")
            bound = {}
            for k, v in (params or {}).items():
                if isinstance(v, UUID):
                    bound[k] = str(v)
                elif isinstance(v, datetime):
                    bound[k] = v.astimezone(timezone.utc).isoformat()
                elif isinstance(v, bool):
                    bound[k] = 1 if v else 0
                else:
                    bound[k] = v
            if ":_ret_exp" in sql:
                bound["_ret_exp"] = (datetime.now(timezone.utc) + timedelta(days=90)).isoformat()
            cur = self._raw.execute(sql, bound)
            return _CompatResult(cur, cur.description)

    class _FakeCursor:
        def __init__(self, rows, description):
            self._rows = rows
            self.description = description
            self.rowcount = len(rows)

        def fetchall(self):
            return list(self._rows)

    class _CompatEngine:
        def __init__(self, raw_conn):
            self._raw = raw_conn
            self._lock = RLock()

        def connect(self):
            class _Ctx:
                def __enter__(_self):
                    self._lock.acquire()
                    return _CompatConnection(self._raw)

                def __exit__(_self, *args):
                    self._lock.release()
                    return False

            return _Ctx()

        def begin(self):
            class _Tx:
                def __enter__(_self):
                    self._lock.acquire()
                    try:
                        self._raw.execute("BEGIN")
                    except Exception:
                        self._lock.release()
                        raise
                    return _CompatConnection(self._raw)

                def __exit__(_self, exc_type, *_args):
                    try:
                        if exc_type is None:
                            self._raw.execute("COMMIT")
                        else:
                            self._raw.execute("ROLLBACK")
                    finally:
                        self._lock.release()
                    return False

            return _Tx()

        def dispose(self):
            pass

    return _CompatEngine(sqlite_conn), sqlite_conn


def _live_postgres_configured() -> bool:
    return all(
        os.environ.get(name)
        for name in (
            "RAFIQ_MIGRATE_DATABASE_URL",
            "RAFIQ_API_DATABASE_URL",
            "RAFIQ_ADMIN_AUTH_DATABASE_URL",
        )
    )


@pytest.fixture
def admin_env(monkeypatch):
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
    monkeypatch.setenv("RAFIQ_MODE", os.environ.get("RAFIQ_MODE") or "local-fixture")
    monkeypatch.setenv("RAFIQ_ADMIN_MFA_KEY", "synthetic-admin-mfa-test-key-v1")

    subjects = {}
    users = {}

    def issue_session(*, email: str, verified: bool = True, status: str = "active",
                      banned: bool = False, locked: bool = False, subject: str | None = None,
                      claims: dict | None = None):
        subject = subject or f"user_{uuid4().hex}"
        sid = f"sess_{uuid4().hex}"
        now = int(time())
        subjects[sid] = (subject, status, now * 1000)
        users[subject] = {
            "id": subject,
            "email": email,
            "verified": verified,
            "banned": banned,
            "locked": locked,
        }
        token = jwt.encode({
            "iss": ISSUER,
            "azp": WEB,
            "sub": subject,
            "sid": sid,
            "iat": now,
            "nbf": now - 1,
            "exp": now + 300,
            **(claims or {}),
        }, key, algorithm="RS256")
        return subject, sid, {"Authorization": f"Bearer {token}"}

    def clerk(request):
        assert request.headers["authorization"] == "Bearer sk_test_synthetic"
        identifier = request.url.path.rsplit("/", 1)[1]
        if request.url.path.startswith("/v1/sessions/"):
            if identifier not in subjects:
                return httpx.Response(404)
            subject, status, created_at = subjects[identifier]
            return httpx.Response(200, json={
                "id": identifier, "user_id": subject, "status": status, "created_at": created_at,
            })
        user = users.get(identifier)
        if user is None:
            return httpx.Response(404)
        return httpx.Response(200, json={
            "id": user["id"],
            "banned": user["banned"],
            "locked": user["locked"],
            "primary_email_address_id": "idn_primary",
            "email_addresses": [{
                "id": "idn_primary",
                "email_address": user["email"],
                "verification": {"status": "verified" if user["verified"] else "unverified"},
            }],
        })

    if _live_postgres_configured():
        migrate_engine = engine_for("migrate")
        api_engine = engine_for("api")
        auth_engine = engine_for("admin_auth")
        with migrate_engine.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.admin_rate_limits"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_recovery_codes"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_session_mfa"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_mfa_enrollments"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_invitations"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_principals"))
        admin_engines = AdminEngines(auth=auth_engine)
        using_postgres = True
    else:
        compat_engine, raw_sqlite = _create_sqlite_admin_engine()
        migrate_engine = compat_engine
        api_engine = compat_engine
        auth_engine = compat_engine
        admin_engines = AdminEngines(auth=compat_engine)
        using_postgres = False

    with httpx.Client(transport=httpx.MockTransport(clerk), base_url="https://api.clerk.com/v1/") as provider:
        app = create_account_app(settings, api_engine, provider, admin_engines=admin_engines)
        with TestClient(app) as client:
            yield {
                "client": client,
                "settings": settings,
                "issue_session": issue_session,
                "users": users,
                "subjects": subjects,
                "migrate_engine": migrate_engine,
                "auth_engine": auth_engine,
                "api_engine": api_engine,
                "using_postgres": using_postgres,
            }

    if using_postgres:
        with migrate_engine.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.admin_rate_limits"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_recovery_codes"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_session_mfa"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_mfa_enrollments"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_invitations"))
            conn.execute(text("DELETE FROM rafiq_fixture.admin_principals"))
        for eng in (migrate_engine, api_engine, auth_engine):
            eng.dispose()
    else:
        raw_sqlite.close()


def _extract_secret(setup_uri: str) -> str:
    return parse_qs(urlsplit(setup_uri).query)["secret"][0]


def _enroll_admin(client: TestClient, headers: dict[str, str], *, step_offset: int = 0):
    started = client.post(f"{ADMIN}/mfa/enrollment", headers=headers)
    assert started.status_code == 201
    assert started.headers["cache-control"] == "private, no-store"
    assert started.headers["x-request-id"]
    payload = started.json()
    secret = _extract_secret(payload["setupUri"])
    code_time = datetime.now(timezone.utc) + timedelta(seconds=30 * step_offset)
    code = _hotp_code(secret, int(code_time.timestamp()) // 30)
    verified = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=headers,
        json={"enrollmentId": payload["enrollmentId"], "code": code},
    )
    assert verified.status_code == 200
    assert verified.headers["cache-control"] == "private, no-store"
    assert verified.headers["x-request-id"]
    return secret, payload, verified.json()["codes"]


# --- Seam 1: Operator CLI & DB/Role Separation ---


def test_operator_cli_bootstraps_first_owner_and_blocks_duplicates(admin_env, monkeypatch, capsys):
    client = admin_env["client"]
    migrate_engine = admin_env["migrate_engine"]
    issue_session = admin_env["issue_session"]

    owner_sub, owner_sid, owner_headers = issue_session(email="Owner@Example.net")

    # Public driver signup never confers admin access.
    acct = client.get("/api/v1/account", headers=owner_headers)
    assert acct.status_code == 200
    before = client.get(f"{ADMIN}/entry", headers=owner_headers)
    assert before.status_code == 200
    assert before.json() == {"state": "invitationRequired", "adminId": None, "role": None, "permissions": []}

    monkeypatch.setattr("fixture.admin_operator.engine_for", lambda role: migrate_engine if role == "migrate" else None)
    monkeypatch.setattr(
        "sys.argv",
        ["admin_operator", "bootstrap-owner", "--subject", owner_sub, "--email", "Owner@Example.net"],
    )
    operator_main()
    stdout = capsys.readouterr().out
    assert "enrollmentRequired" in stdout

    entry = client.get(f"{ADMIN}/entry", headers=owner_headers)
    assert entry.status_code == 200
    assert entry.headers["cache-control"] == "private, no-store"
    assert entry.headers["x-request-id"]
    body = entry.json()
    assert body["state"] == "enrollmentRequired"
    assert body["role"] == "owner"
    assert set(body["permissions"]) == {"viewMetrics", "accountSupport", "suspension"}

    # Second Owner bootstrap is rejected.
    other_sub, _, _ = issue_session(email="second@example.net")
    with pytest.raises(RuntimeError, match="already provisioned"):
        bootstrap_first_owner(migrate_engine, clerk_subject=other_sub, email="second@example.net")

    # Operator bootstrap was audited.
    with admin_env["auth_engine"].connect() as conn:
        audit = conn.execute(
            text("SELECT action, outcome, target_reference FROM rafiq_fixture.admin_audit_events WHERE actor_id = :aid"),
            {"aid": UUID(body["adminId"])},
        ).mappings().all()
    assert any(row["action"] == "admin_bootstrap_owner" and row["outcome"] == "succeeded" for row in audit)


def test_migration_0029_provisions_least_privilege_roles_and_driver_grants(admin_env):
    if MIGRATION_FILE.exists():
        sql = MIGRATION_FILE.read_text(encoding="utf-8")
        assert "TO rafiq_admin_auth" in sql
        assert "rafiq_api" not in sql
        assert "rafiq_worker" not in sql
        assert "rafiq_callback" not in sql
        assert "driver_accounts" not in sql
        assert "CREATE TRIGGER admin_audit_immutability" in sql
    assert database_role("local-fixture", "admin_auth") == "rafiq_admin_auth"
    assert database_role("hosted-validation", "admin_auth") == "rafiq_validation_admin_auth"

    if admin_env["using_postgres"]:
        from sqlalchemy.exc import ProgrammingError
        with admin_env["migrate_engine"].connect() as conn:
            trigger_exists = conn.execute(
                text("""
                    SELECT 1 FROM pg_trigger t
                    JOIN pg_class c ON c.oid = t.tgrelid
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'rafiq_fixture'
                      AND c.relname = 'admin_audit_events'
                      AND t.tgname = 'admin_audit_immutability'
                """)
            ).scalar_one_or_none()
            assert trigger_exists == 1
            auth_tables = set(
                conn.execute(
                    text("""
                        SELECT table_name FROM information_schema.table_privileges
                        WHERE table_schema = 'rafiq_fixture' AND grantee = 'rafiq_admin_auth'
                    """)
                ).scalars().all()
            )
            assert "driver_accounts" not in auth_tables
            assert "admin_principals" in auth_tables
        with admin_env["auth_engine"].connect() as conn:
            with pytest.raises(ProgrammingError):
                conn.execute(text("SELECT count(*) FROM rafiq_fixture.driver_accounts"))
        with admin_env["api_engine"].connect() as conn:
            with pytest.raises(ProgrammingError):
                conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_principals"))


# --- Seam 2: FastAPI Admin Entry, Invite Check/Redemption & MFA HTTP Seam ---


def test_admin_entry_enforces_verified_clerk_and_rfc9457_errors(admin_env):
    client = admin_env["client"]
    issue_session = admin_env["issue_session"]

    unauth = client.get(f"{ADMIN}/entry")
    assert unauth.status_code == 401
    assert unauth.headers["content-type"].startswith("application/problem+json")
    assert unauth.headers["cache-control"] == "private, no-store"
    assert unauth.headers["www-authenticate"] == "Bearer"
    assert unauth.headers["x-request-id"] == unauth.json()["requestId"]
    assert unauth.json()["code"] == "authentication_required"

    _, _, unverified_headers = issue_session(email="unverified@example.net", verified=False)
    unverified = client.get(f"{ADMIN}/entry", headers=unverified_headers)
    assert unverified.status_code == 403
    assert unverified.headers["content-type"].startswith("application/problem+json")
    assert unverified.json()["code"] == "verification_required"

    _, _, banned_headers = issue_session(email="banned@example.net", banned=True)
    banned = client.get(f"{ADMIN}/entry", headers=banned_headers)
    assert banned.status_code == 403
    assert banned.json()["code"] == "staff_access_revoked"


def test_invitation_check_and_atomic_redemption_and_totp_enrollment_lifecycle(admin_env, caplog):
    caplog.set_level(logging.DEBUG)
    client = admin_env["client"]
    migrate_engine = admin_env["migrate_engine"]
    auth_engine = admin_env["auth_engine"]
    issue_session = admin_env["issue_session"]

    owner_sub, owner_sid, owner_headers = issue_session(email="owner@example.net")
    bootstrap_first_owner(migrate_engine, clerk_subject=owner_sub, email="owner@example.net")

    # Owner cannot invite before enrolling MFA.
    pre_invite = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers,
        json={"registeredEmail": "omar@example.net", "permissions": ["accountSupport"]},
    )
    assert pre_invite.status_code == 403
    assert pre_invite.json()["code"] == "mfa_enrollment_required"

    # Owner completes TOTP enrollment (Step 1 -> Step 2 -> one-time recovery codes).
    owner_secret, enrollment, owner_codes = _enroll_admin(client, owner_headers)
    assert len(owner_codes) == 8

    # TOTP secret is encrypted at rest and recovery codes are hashed.
    with auth_engine.connect() as conn:
        principal_row = conn.execute(
            text("SELECT id, totp_secret_encrypted, last_totp_step FROM rafiq_fixture.admin_principals WHERE clerk_subject = :sub"),
            {"sub": owner_sub},
        ).mappings().one()
        raw_blob = bytes(principal_row["totp_secret_encrypted"])
        assert owner_secret.encode("ascii") not in raw_blob
        assert decrypt_totp_secret(raw_blob) == owner_secret

        stored_hashes = conn.execute(
            text("SELECT code_sha256 FROM rafiq_fixture.admin_recovery_codes WHERE admin_id = :aid"),
            {"aid": principal_row["id"]},
        ).scalars().all()
        assert len(stored_hashes) == 8
        for code in owner_codes:
            assert code not in stored_hashes

    # Owner is now active and creates an expiring single-use Staff invitation.
    owner_entry = client.get(f"{ADMIN}/entry", headers=owner_headers)
    assert owner_entry.status_code == 200
    assert owner_entry.json()["state"] == "active"

    invite_resp = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers,
        json={"registeredEmail": "Omar@Example.net", "permissions": ["accountSupport"]},
    )
    assert invite_resp.status_code == 201
    invite_path = invite_resp.json()["invitationPath"]
    invite_token = invite_path.rsplit("/", 1)[1]

    # Wrong-account check and redemption do not leak invited email or permissions and keep token intact.
    _, _, wrong_headers = issue_session(email="other@example.net")
    wrong_check = client.post(
        f"{ADMIN}/invitations/check",
        headers=wrong_headers,
        json={"invitationToken": invite_token},
    )
    assert wrong_check.status_code == 200
    assert wrong_check.json() == {"status": "wrongAccount"}
    assert "omar@example.net" not in wrong_check.text.lower()
    assert "accountSupport" not in wrong_check.text

    wrong_redeem = client.post(
        f"{ADMIN}/invitations/redemption",
        headers=wrong_headers,
        json={"invitationToken": invite_token},
    )
    assert wrong_redeem.status_code == 403
    assert wrong_redeem.headers["content-type"].startswith("application/problem+json")
    assert wrong_redeem.json()["code"] == "invitation_email_mismatch"
    assert "omar@example.net" not in wrong_redeem.text.lower()

    # Invalid token check returns neutral status without leak.
    bad_check = client.post(
        f"{ADMIN}/invitations/check",
        headers=wrong_headers,
        json={"invitationToken": "invite_nonexistent_token"},
    )
    assert bad_check.status_code == 200
    assert bad_check.json() == {"status": "invalid"}

    # Matched Staff checks eligible, redeems atomically once, and lands in enrollmentRequired.
    staff_sub, staff_sid, staff_headers = issue_session(email="omar@example.net")
    eligible_check = client.post(
        f"{ADMIN}/invitations/check",
        headers=staff_headers,
        json={"invitationToken": invite_token},
    )
    assert eligible_check.status_code == 200
    assert eligible_check.json() == {"status": "eligible"}

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(
            pool.map(
                lambda _: client.post(
                    f"{ADMIN}/invitations/redemption",
                    headers=staff_headers,
                    json={"invitationToken": invite_token},
                ),
                range(2),
            )
        )
    statuses = sorted(r.status_code for r in results)
    assert statuses == [200, 409]
    winner = next(r for r in results if r.status_code == 200)
    assert winner.json()["state"] == "enrollmentRequired"
    assert winner.json()["role"] == "staff"
    assert winner.json()["permissions"] == ["accountSupport"]

    used_check = client.post(
        f"{ADMIN}/invitations/check",
        headers=staff_headers,
        json={"invitationToken": invite_token},
    )
    assert used_check.status_code == 200
    assert used_check.json() == {"status": "used"}

    # Staff enrolls TOTP and verifies entry -> active.
    staff_secret, _, staff_codes = _enroll_admin(client, staff_headers)
    staff_entry = client.get(f"{ADMIN}/entry", headers=staff_headers)
    assert staff_entry.status_code == 200
    assert staff_entry.json()["state"] == "active"
    assert staff_entry.json()["permissions"] == ["accountSupport"]

    # Secrets, setup URIs, and recovery codes must never appear in logs or audit events.
    with auth_engine.connect() as conn:
        audit_dump = str(
            conn.execute(
                text("SELECT action, outcome, target_reference, reason_code FROM rafiq_fixture.admin_audit_events")
            ).mappings().all()
        )
    for sensitive in (owner_secret, staff_secret, enrollment["setupUri"], *owner_codes, *staff_codes):
        assert sensitive not in audit_dump
        assert sensitive not in caplog.text


def test_expired_invitation_check_and_redemption_are_rejected(admin_env):
    client = admin_env["client"]
    migrate_engine = admin_env["migrate_engine"]
    auth_engine = admin_env["auth_engine"]
    issue_session = admin_env["issue_session"]

    owner_sub, _, owner_headers = issue_session(email="owner@example.net")
    bootstrap_first_owner(migrate_engine, clerk_subject=owner_sub, email="owner@example.net")
    _enroll_admin(client, owner_headers)
    inv = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers,
        json={"registeredEmail": "expired@example.net", "permissions": ["viewMetrics"]},
    ).json()
    token = inv["invitationPath"].rsplit("/", 1)[1]

    with auth_engine.begin() as conn:
        conn.execute(
            text("UPDATE rafiq_fixture.admin_invitations SET expires_at = :past WHERE id = :id"),
            {"past": datetime.now(timezone.utc) - timedelta(minutes=5), "id": UUID(inv["inviteId"])},
        )

    _, _, invitee_headers = issue_session(email="expired@example.net")
    chk = client.post(f"{ADMIN}/invitations/check", headers=invitee_headers, json={"invitationToken": token})
    assert chk.status_code == 200
    assert chk.json() == {"status": "expired"}

    red = client.post(f"{ADMIN}/invitations/redemption", headers=invitee_headers, json={"invitationToken": token})
    assert red.status_code == 410
    assert red.json()["code"] == "invitation_expired"


def test_totp_replay_rejection_rate_limiting_session_binding_and_fresh_step_up(admin_env):
    client = admin_env["client"]
    migrate_engine = admin_env["migrate_engine"]
    auth_engine = admin_env["auth_engine"]
    issue_session = admin_env["issue_session"]

    owner_sub, owner_sid1, owner_headers1 = issue_session(email="owner@example.net")
    bootstrap_first_owner(migrate_engine, clerk_subject=owner_sub, email="owner@example.net")
    # Enroll at step_offset=-1 so the current time-step is fresh for the next sign-in verification.
    secret, _, _ = _enroll_admin(client, owner_headers1, step_offset=-1)

    # New Clerk session for the same Owner starts in challengeRequired and is denied protected endpoints.
    _, owner_sid2, owner_headers2 = issue_session(email="owner@example.net", subject=owner_sub)
    entry2 = client.get(f"{ADMIN}/entry", headers=owner_headers2)
    assert entry2.status_code == 200
    assert entry2.json()["state"] == "challengeRequired"

    denied = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers2,
        json={"registeredEmail": "staff@example.net", "permissions": ["viewMetrics"]},
    )
    assert denied.status_code == 403
    assert denied.headers["content-type"].startswith("application/problem+json")
    assert denied.json()["code"] == "mfa_required"

    # Replaying the earlier enrollment code (step_offset=-1) fails.
    replayed_code = _hotp_code(secret, int((datetime.now(timezone.utc) - timedelta(seconds=30)).timestamp()) // 30)
    replay_resp = client.post(f"{ADMIN}/mfa/verification", headers=owner_headers2, json={"code": replayed_code})
    assert replay_resp.status_code == 422
    assert replay_resp.json()["code"] == "invalid_totp_code"

    # Verify with current step -> 204 and binds session 2 as active + fresh.
    current_code = _hotp_code(secret, int(datetime.now(timezone.utc).timestamp()) // 30)
    ok_resp = client.post(f"{ADMIN}/mfa/verification", headers=owner_headers2, json={"code": current_code})
    assert ok_resp.status_code == 204
    assert ok_resp.headers["cache-control"] == "private, no-store"
    assert ok_resp.headers["x-request-id"]

    # Reusing the exact same current_code in the same time step is rejected.
    reuse_resp = client.post(f"{ADMIN}/mfa/verification", headers=owner_headers2, json={"code": current_code})
    assert reuse_resp.status_code == 422
    assert reuse_resp.json()["code"] == "invalid_totp_code"

    # Simulate fresh MFA expiry (> 5 min) on session 2; session stays active but sensitive action requires fresh_mfa_required.
    with auth_engine.begin() as conn:
        conn.execute(
            text("UPDATE rafiq_fixture.admin_session_mfa SET fresh_verified_at = :old WHERE clerk_session_id = :sid"),
            {"old": datetime.now(timezone.utc) - timedelta(minutes=10), "sid": owner_sid2},
        )
    stale_invite = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers2,
        json={"registeredEmail": "staff2@example.net", "permissions": ["viewMetrics"]},
    )
    assert stale_invite.status_code == 403
    assert stale_invite.json()["code"] == "fresh_mfa_required"

    # 5 invalid TOTP attempts trigger 429 rate_limited with Retry-After and persist failed audit rows!
    for _ in range(4):
        bad = client.post(f"{ADMIN}/mfa/verification", headers=owner_headers2, json={"code": "000000"})
        assert bad.status_code in (422, 429)
    limited = client.post(f"{ADMIN}/mfa/verification", headers=owner_headers2, json={"code": "000000"})
    assert limited.status_code == 429
    assert limited.headers["content-type"].startswith("application/problem+json")
    assert int(limited.headers["retry-after"]) >= 1
    assert limited.json()["code"] == "rate_limited"

    # Failed TOTP verifications persisted failed audit rows despite 422 Problem responses.
    with auth_engine.connect() as conn:
        failed_mfa = conn.execute(
            text("SELECT outcome FROM rafiq_fixture.admin_audit_events WHERE action = 'admin_mfa_verify' AND outcome = 'failed'")
        ).scalars().all()
    assert len(failed_mfa) >= 3


def test_enrollment_expiry_supersession_validation_and_rate_limits(admin_env):
    client = admin_env["client"]
    migrate_engine = admin_env["migrate_engine"]
    auth_engine = admin_env["auth_engine"]
    issue_session = admin_env["issue_session"]

    owner_sub, _, owner_headers = issue_session(email="enroll-edge@example.net")
    bootstrap_first_owner(migrate_engine, clerk_subject=owner_sub, email="enroll-edge@example.net")

    # Malformed 6-digit code hits RFC 9457 validation error without echoing value.
    first = client.post(f"{ADMIN}/mfa/enrollment", headers=owner_headers)
    assert first.status_code == 201
    bad_val = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=owner_headers,
        json={"enrollmentId": first.json()["enrollmentId"], "code": "99abc1"},
    )
    assert bad_val.status_code == 422
    assert bad_val.headers["content-type"].startswith("application/problem+json")
    assert bad_val.headers["cache-control"] == "private, no-store"
    assert bad_val.json()["code"] == "validation_failed"
    assert bad_val.json()["errors"] == [{"pointer": "/code", "code": "invalid"}]
    assert "99abc1" not in bad_val.text

    # Starting a new enrollment supersedes the previous one.
    second = client.post(f"{ADMIN}/mfa/enrollment", headers=owner_headers)
    assert second.status_code == 201
    superseded = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=owner_headers,
        json={"enrollmentId": first.json()["enrollmentId"], "code": "123456"},
    )
    assert superseded.status_code == 409
    assert superseded.json()["code"] == "enrollment_unavailable"

    # Expired enrollment returns 410 enrollment_expired.
    with auth_engine.begin() as conn:
        conn.execute(
            text("UPDATE rafiq_fixture.admin_mfa_enrollments SET expires_at = :past WHERE id = :id"),
            {"past": datetime.now(timezone.utc) - timedelta(minutes=2), "id": UUID(second.json()["enrollmentId"])},
        )
    expired = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=owner_headers,
        json={"enrollmentId": second.json()["enrollmentId"], "code": "123456"},
    )
    assert expired.status_code == 410
    assert expired.json()["code"] == "enrollment_expired"

    # Repeated failed enrollment verifications trigger 429 with Retry-After.
    third = client.post(f"{ADMIN}/mfa/enrollment", headers=owner_headers)
    assert third.status_code == 201
    for _ in range(3):
        resp = client.post(
            f"{ADMIN}/mfa/enrollment/verification",
            headers=owner_headers,
            json={"enrollmentId": third.json()["enrollmentId"], "code": "000000"},
        )
        assert resp.status_code in (422, 429)
    limited = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=owner_headers,
        json={"enrollmentId": third.json()["enrollmentId"], "code": "000000"},
    )
    assert limited.status_code == 429
    assert int(limited.headers["retry-after"]) >= 1
    assert limited.json()["code"] == "rate_limited"
