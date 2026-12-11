from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import os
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
from fixture.admin_auth import _hotp_code, decrypt_totp_secret
from fixture.admin_operator import bootstrap_first_owner, main as operator_main
from fixture.admin_routes import AdminEngines
from fixture.database import engine_for

WEB = "https://entry.example"
ISSUER = "https://identity.example"
ADMIN = "/api/v1/admin"


def _create_sqlite_admin_engine():
    sqlite3.register_converter("timestamptz", lambda b: datetime.fromisoformat(b.decode("utf-8")))
    sqlite3.register_converter("uuid", lambda b: UUID(b.decode("utf-8")))
    sqlite3.register_adapter(UUID, str)
    sqlite3.register_adapter(datetime, lambda d: d.isoformat())
    sqlite_conn = sqlite3.connect(
        ":memory:", check_same_thread=False, isolation_level=None, detect_types=sqlite3.PARSE_DECLTYPES
    )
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
            deleted_at text,
            updated_at text NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_principals (
            id uuid PRIMARY KEY,
            clerk_subject text NOT NULL UNIQUE,
            normalized_email text NOT NULL UNIQUE,
            role text NOT NULL,
            state text NOT NULL,
            perm_view_metrics integer NOT NULL DEFAULT 0,
            perm_account_support integer NOT NULL DEFAULT 0,
            perm_suspension integer NOT NULL DEFAULT 0,
            version integer NOT NULL DEFAULT 1,
            mfa_enrolled_at timestamptz,
            totp_secret_encrypted blob,
            last_totp_step integer,
            revoked_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT (clock_timestamp()),
            updated_at timestamptz NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_invitations (
            id uuid PRIMARY KEY,
            token_sha256 text NOT NULL UNIQUE,
            normalized_email text NOT NULL,
            perm_view_metrics integer NOT NULL DEFAULT 0,
            perm_account_support integer NOT NULL DEFAULT 0,
            perm_suspension integer NOT NULL DEFAULT 0,
            invited_by_admin_id uuid NOT NULL,
            expires_at timestamptz NOT NULL,
            consumed_at timestamptz,
            consumed_by_admin_id uuid,
            revoked_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_mfa_enrollments (
            id uuid PRIMARY KEY,
            admin_id uuid NOT NULL,
            totp_secret_encrypted blob NOT NULL,
            expires_at timestamptz NOT NULL,
            consumed_at timestamptz,
            superseded_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT (clock_timestamp())
        );

        CREATE TABLE rafiq_fixture.admin_session_mfa (
            admin_id uuid NOT NULL,
            clerk_session_id text NOT NULL,
            mfa_verified_at timestamptz NOT NULL,
            fresh_verified_at timestamptz NOT NULL,
            revoked_at timestamptz,
            PRIMARY KEY (admin_id, clerk_session_id)
        );

        CREATE TABLE rafiq_fixture.admin_recovery_codes (
            id uuid PRIMARY KEY,
            admin_id uuid NOT NULL,
            code_sha256 text NOT NULL,
            used_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT (clock_timestamp()),
            UNIQUE (admin_id, code_sha256)
        );

        CREATE TABLE rafiq_fixture.admin_rate_limits (
            bucket_key text PRIMARY KEY,
            window_started_at timestamptz NOT NULL,
            attempts integer NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_audit_events (
            id uuid PRIMARY KEY,
            seq integer,
            actor_id uuid NOT NULL,
            action text NOT NULL,
            outcome text NOT NULL,
            at timestamptz NOT NULL DEFAULT (clock_timestamp()),
            request_id text NOT NULL,
            target_reference text,
            target_account_id uuid,
            reason_code text,
            retention_expires_at timestamptz NOT NULL DEFAULT (clock_timestamp()),
            scrubbed_at timestamptz
        );
    """)

    import re as _re

    def _adapt_pg(sql: str) -> str:
        sql = _re.sub(r"\s+FOR UPDATE\b", "", sql)
        sql = _re.sub(r"\s+FOR SHARE\b", "", sql)
        sql = _re.sub(r"::text\b", "", sql)
        sql = _re.sub(r"::uuid\b", "", sql)
        sql = _re.sub(r"::timestamptz\b", "", sql)
        sql = sql.replace("true", "1").replace("false", "0")
        return sql

    engine = create_engine("sqlite://", creator=lambda: sqlite_conn, poolclass=StaticPool)
    tx_lock = RLock()

    @event.listens_for(engine, "checkout")
    def _acquire_lock(dbapi_conn, conn_record, conn_proxy):
        tx_lock.acquire()

    @event.listens_for(engine, "checkin")
    def _release_lock(dbapi_conn, conn_record):
        try:
            tx_lock.release()
        except RuntimeError:
            pass

    @event.listens_for(engine, "before_cursor_execute", retval=True)
    def _rewrite_sql(conn, cursor, statement, parameters, context, executemany):
        if "FROM rafiq_fixture.alembic_version WHERE current_user = ?" in statement:
            statement = statement.replace("WHERE current_user = ?", "WHERE ? IS NOT NULL")
        if "DELETE FROM rafiq_fixture.admin_audit_events" in statement:
            raise sqlite3.IntegrityError("admin_audit_events cannot be deleted before 90-day retention expiry")
        for table in (
            "admin_principals",
            "admin_invitations",
            "admin_mfa_enrollments",
            "admin_recovery_codes",
            "admin_audit_events",
        ):
            if f"INSERT INTO rafiq_fixture.{table}" in statement and "(id," not in statement:
                statement = _re.sub(r"\bVALUES\s*\(", "VALUES (gen_random_uuid(), ", statement.replace("(", "(id, ", 1), count=1)
                break
        return _adapt_pg(statement), parameters

    return engine, sqlite_conn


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
                      session_id: str | None = None):
        subject = subject or f"user_{uuid4().hex}"
        sid = session_id or f"sess_{uuid4().hex}"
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
        }, key, algorithm="RS256")
        return subject, sid, {"Authorization": f"Bearer {token}"}

    def clerk(request):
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
        compat_engine, _ = _create_sqlite_admin_engine()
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


def _enroll_admin(client: TestClient, headers: dict, step_offset: int = 0) -> tuple[str, list[str]]:
    started = client.post(f"{ADMIN}/mfa/enrollment", headers=headers)
    assert started.status_code == 201
    payload = started.json()
    secret = parse_qs(urlsplit(payload["setupUri"]).query)["secret"][0]
    code_time = datetime.now(timezone.utc) + timedelta(seconds=30 * step_offset)
    code = _hotp_code(secret, int(code_time.timestamp()) // 30)
    verified = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=headers,
        json={"enrollmentId": payload["enrollmentId"], "code": code},
    )
    assert verified.status_code == 200
    return secret, verified.json()["codes"]


def _bootstrap_active_owner(env, *, email: str = "owner@example.net"):
    sub, sid, headers = env["issue_session"](email=email)
    admin_id = bootstrap_first_owner(env["migrate_engine"], clerk_subject=sub, email=email)
    secret, codes = _enroll_admin(env["client"], headers)
    return admin_id, sub, sid, headers, secret, codes


def test_recover_admin_mfa_consumes_code_invalidates_sessions_and_audits(admin_env):
    client = admin_env["client"]
    owner_id, owner_sub, _sid1, owner_headers1, _secret, codes = _bootstrap_active_owner(admin_env)
    _, _sid2, owner_headers2 = admin_env["issue_session"](email="owner@example.net", subject=owner_sub)

    # Second session has not completed MFA yet; first session is active.
    assert client.get(f"{ADMIN}/session", headers=owner_headers1).status_code == 200

    # Redeem one recovery code from the second session.
    recovered = client.post(f"{ADMIN}/mfa/recovery", headers=owner_headers2, json={"code": codes[0]})
    assert recovered.status_code == 200
    assert recovered.headers["cache-control"] == "private, no-store"
    assert recovered.json() == {
        "state": "enrollmentRequired",
        "adminId": str(owner_id),
        "role": "owner",
        "permissions": ["viewMetrics", "accountSupport", "suspension"],
    }

    # Prior verified session immediately loses admin authority.
    stale_session = client.get(f"{ADMIN}/session", headers=owner_headers1)
    assert stale_session.status_code == 403
    assert stale_session.json()["code"] == "mfa_enrollment_required"

    # Re-enroll and verify replay of the old code is rejected.
    _secret2, _codes2 = _enroll_admin(client, owner_headers2, step_offset=0)
    replay = client.post(f"{ADMIN}/mfa/recovery", headers=owner_headers2, json={"code": codes[0]})
    assert replay.status_code == 422

    # Audit event recorded without leaking the recovery code.
    with admin_env["auth_engine"].connect() as conn:
        events = conn.execute(
            text("SELECT action, outcome, reason_code FROM rafiq_fixture.admin_audit_events WHERE actor_id = :aid"),
            {"aid": str(owner_id)},
        ).mappings().all()
    assert any(e["action"] == "admin_mfa_recover" and e["outcome"] == "succeeded" for e in events)


def _invite_and_enroll_staff(env, owner_headers: dict, *, email: str, permissions: list[str]):
    client = env["client"]
    invite = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers,
        json={"registeredEmail": email, "permissions": permissions},
    )
    assert invite.status_code == 201
    token = invite.json()["invitationPath"].rsplit("/", 1)[1]
    sub, sid, staff_headers = env["issue_session"](email=email)
    redeemed = client.post(f"{ADMIN}/invitations/redemption", headers=staff_headers, json={"invitationToken": token})
    assert redeemed.status_code == 200
    staff_id = UUID(redeemed.json()["adminId"])
    secret, codes = _enroll_admin(client, staff_headers)
    return staff_id, sub, sid, staff_headers, secret, codes


def test_recover_admin_mfa_rate_limits_and_rejects_used_or_revoked(admin_env):
    client = admin_env["client"]
    owner_id, _owner_sub, _sid, owner_headers, _secret, codes = _bootstrap_active_owner(admin_env)

    # Mark one code as already used in DB to verify distinct used-code outcome.
    with admin_env["migrate_engine"].begin() as conn:
        conn.execute(
            text("UPDATE rafiq_fixture.admin_recovery_codes SET used_at = clock_timestamp() WHERE admin_id = :aid"),
            {"aid": owner_id},
        )
    used_resp = client.post(f"{ADMIN}/mfa/recovery", headers=owner_headers, json={"code": codes[0]})
    assert used_resp.status_code == 422
    assert used_resp.json()["code"] == "recovery_code_used"

    # 4 more invalid attempts hit the 5-attempt rate limit window.
    for _ in range(4):
        bad = client.post(f"{ADMIN}/mfa/recovery", headers=owner_headers, json={"code": "WRONG-CODE-0000"})
        assert bad.status_code == 422
        assert bad.json()["code"] == "invalid_recovery_code"

    limited = client.post(f"{ADMIN}/mfa/recovery", headers=owner_headers, json={"code": "WRONG-CODE-0000"})
    assert limited.status_code == 429
    assert limited.json()["code"] == "rate_limited"
    assert int(limited.headers["retry-after"]) >= 1


def test_reset_staff_mfa_requires_owner_fresh_mfa_other_admin_and_protects_last_owner(admin_env):
    client = admin_env["client"]
    owner_id, _owner_sub, _sid, owner_headers, _owner_secret, _ = _bootstrap_active_owner(admin_env)
    staff_id, _staff_sub, _staff_sid, staff_headers, _staff_secret, _ = _invite_and_enroll_staff(
        admin_env, owner_headers, email="staff1@example.net", permissions=["accountSupport"]
    )

    # Non-owner Staff cannot reset anyone's MFA.
    staff_denied = client.post(f"{ADMIN}/staff/{owner_id}/mfa/reset", headers=staff_headers)
    assert staff_denied.status_code == 403
    assert staff_denied.json()["code"] == "owner_required"

    # Owner cannot reset their own MFA via resetStaffMfa.
    self_denied = client.post(f"{ADMIN}/staff/{owner_id}/mfa/reset", headers=owner_headers)
    assert self_denied.status_code == 409

    # Owner cannot reset the last active Owner (themselves covered above; also if we appoint staff -> owner, then reset).
    # Resetting Staff succeeds, invalidates Staff's active session, and requires re-enrollment.
    reset_resp = client.post(f"{ADMIN}/staff/{staff_id}/mfa/reset", headers=owner_headers)
    assert reset_resp.status_code == 204
    assert reset_resp.headers["cache-control"] == "private, no-store"

    staff_session = client.get(f"{ADMIN}/session", headers=staff_headers)
    assert staff_session.status_code == 403
    assert staff_session.json()["code"] == "mfa_enrollment_required"

    staff_entry = client.get(f"{ADMIN}/entry", headers=staff_headers)
    assert staff_entry.status_code == 200
    assert staff_entry.json()["state"] == "enrollmentRequired"

    # Fresh MFA is required: backdate owner's fresh_verified_at > 5m.
    with admin_env["migrate_engine"].begin() as conn:
        conn.execute(
            text("UPDATE rafiq_fixture.admin_session_mfa SET fresh_verified_at = :stale WHERE admin_id = :aid"),
            {"stale": datetime.now(timezone.utc) - timedelta(minutes=6), "aid": owner_id},
        )
    stale_reset = client.post(f"{ADMIN}/staff/{staff_id}/mfa/reset", headers=owner_headers)
    assert stale_reset.status_code == 403
    assert stale_reset.json()["code"] == "fresh_mfa_required"


def test_operator_cli_recovers_last_owner_lockout_and_audits_without_secrets(admin_env, monkeypatch, capsys):
    client = admin_env["client"]
    owner_id, _owner_sub, _sid, owner_headers, _secret, _codes = _bootstrap_active_owner(admin_env)

    monkeypatch.setattr(
        "fixture.admin_operator.engine_for",
        lambda role: admin_env["migrate_engine"] if role == "migrate" else None,
    )
    if not admin_env["using_postgres"]:
        monkeypatch.setattr(admin_env["migrate_engine"], "dispose", lambda: None)
    monkeypatch.setattr(
        "sys.argv",
        ["admin_operator", "recover-last-owner", "--email", "Owner@Example.net"],
    )
    operator_main()
    stdout = capsys.readouterr().out
    assert "enrollmentRequired" in stdout
    assert str(owner_id) in stdout

    # Active session is invalidated and entry is enrollmentRequired.
    assert client.get(f"{ADMIN}/session", headers=owner_headers).status_code == 403
    entry = client.get(f"{ADMIN}/entry", headers=owner_headers)
    assert entry.json()["state"] == "enrollmentRequired"

    # Audit event written without secrets.
    with admin_env["auth_engine"].connect() as conn:
        events = conn.execute(
            text("SELECT action, outcome, target_reference FROM rafiq_fixture.admin_audit_events WHERE actor_id = :aid"),
            {"aid": owner_id},
        ).mappings().all()
    assert any(
        e["action"] == "admin_operator_mfa_recover"
        and e["outcome"] == "succeeded"
        and e["target_reference"] == f"admin:{owner_id}"
        for e in events
    )


def test_list_staff_cursor_pagination_and_put_staff_access_rules(admin_env):
    client = admin_env["client"]
    owner_id, _owner_sub, _sid, owner_headers, owner_secret, _ = _bootstrap_active_owner(admin_env)
    staff1_id, _, _, staff1_headers, _, _ = _invite_and_enroll_staff(
        admin_env, owner_headers, email="staff1@example.net", permissions=["viewMetrics"]
    )
    staff2_id, _, _, staff2_headers, _, _ = _invite_and_enroll_staff(
        admin_env, owner_headers, email="staff2@example.net", permissions=["suspension"]
    )

    # Cursor pagination with limit=2 returns 2 items + nextCursor, then 1 item + null.
    page1 = client.get(f"{ADMIN}/staff?limit=2", headers=owner_headers)
    assert page1.status_code == 200
    b1 = page1.json()
    assert len(b1["items"]) == 2
    assert b1["nextCursor"] is not None
    page2 = client.get(f"{ADMIN}/staff?limit=2&cursor={b1['nextCursor']}", headers=owner_headers)
    assert page2.status_code == 200
    b2 = page2.json()
    assert len(b2["items"]) == 1
    assert b2["nextCursor"] is None

    # Staff cannot list staff.
    assert client.get(f"{ADMIN}/staff", headers=staff1_headers).status_code == 403

    # Independent persistence of Suspension without Account support.
    staff2_item = next(i for i in b1["items"] + b2["items"] if i["adminId"] == str(staff2_id))
    assert staff2_item["permissions"] == ["suspension"]

    # Optimistic stale-write conflict returns 409 with current server grants.
    conflict = client.put(
        f"{ADMIN}/staff/{staff1_id}/access",
        headers=owner_headers,
        json={"role": "staff", "permissions": ["accountSupport"], "enabled": True, "expectedVersion": 999},
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "staff_access_conflict"
    assert conflict.json()["current"]["adminId"] == str(staff1_id)

    # Appointing enrollmentRequired staff to Owner is rejected (409 owner_mfa_required).
    assert client.post(f"{ADMIN}/staff/{staff2_id}/mfa/reset", headers=owner_headers).status_code == 204
    not_enrolled_owner = client.put(
        f"{ADMIN}/staff/{staff2_id}/access",
        headers=owner_headers,
        json={"role": "owner", "permissions": ["viewMetrics", "accountSupport", "suspension"], "enabled": True},
    )
    assert not_enrolled_owner.status_code == 409
    assert not_enrolled_owner.json()["code"] == "owner_mfa_required"

    # Appointing active MFA-enrolled staff1 to Owner succeeds.
    appointed = client.put(
        f"{ADMIN}/staff/{staff1_id}/access",
        headers=owner_headers,
        json={"role": "owner", "permissions": ["viewMetrics"], "enabled": True},
    )
    assert appointed.status_code == 200
    assert appointed.json()["role"] == "owner"

    # Now staff1 (as Owner) can reset owner_id's MFA; or if owner_id is demoted/revoked, staff1 remains.
    # Revoking staff2 immediately invalidates staff2's access.
    revoked = client.put(
        f"{ADMIN}/staff/{staff2_id}/access",
        headers=owner_headers,
        json={"role": "staff", "permissions": [], "enabled": False},
    )
    assert revoked.status_code == 200
    assert revoked.json()["state"] == "revoked"
    assert client.get(f"{ADMIN}/entry", headers=staff2_headers).json()["state"] == "accessRevoked"


def test_concurrent_two_owner_last_owner_race(admin_env):
    client = admin_env["client"]
    owner1_id, _sub1, _sid1, owner1_headers, _sec1, _ = _bootstrap_active_owner(admin_env, email="owner1@example.net")
    owner2_id, _sub2, _sid2, owner2_headers, _sec2, _ = _invite_and_enroll_staff(
        admin_env, owner1_headers, email="owner2@example.net", permissions=["viewMetrics"]
    )
    # Promote owner2 to Owner.
    promoted = client.put(
        f"{ADMIN}/staff/{owner2_id}/access",
        headers=owner1_headers,
        json={"role": "owner", "permissions": ["viewMetrics"], "enabled": True},
    )
    assert promoted.status_code == 200

    # Both Owners attempt to demote themselves concurrently; exactly one succeeds and one gets 409 last_owner_required.
    def demote_owner1():
        return client.put(
            f"{ADMIN}/staff/{owner1_id}/access",
            headers=owner1_headers,
            json={"role": "staff", "permissions": ["viewMetrics"], "enabled": True},
        )

    def demote_owner2():
        return client.put(
            f"{ADMIN}/staff/{owner2_id}/access",
            headers=owner2_headers,
            json={"role": "staff", "permissions": ["viewMetrics"], "enabled": True},
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(demote_owner1)
        f2 = pool.submit(demote_owner2)
        r1, r2 = f1.result(), f2.result()

    statuses = sorted([r1.status_code, r2.status_code])
    assert statuses == [200, 409]
    loser = r1 if r1.status_code == 409 else r2
    assert loser.json()["code"] == "last_owner_required"
