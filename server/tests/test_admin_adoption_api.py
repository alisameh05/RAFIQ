from datetime import datetime, timedelta, timezone
import json
import sqlite3
from uuid import uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
import httpx
import jwt
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import StaticPool

from fixture.accounts import AccountSettings, create_account_app
from fixture.adoption import (
    ADOPTION_METHOD_VERSION,
    AdoptionRequest,
    purge_expired_adoption_facts,
    record_adoption_session_completion,
    record_adoption_signup,
    record_adoption_verification,
    resolve_adoption_from_db,
    scrub_adoption_driver,
)
from fixture.admin_routes import AdminEngines
from fixture.database import ADOPTION_SCHEMA_REVISION

WEB = "https://entry.example"
ISSUER = "https://identity.example"
UTC = timezone.utc


def _create_sqlite_adoption_engine():
    sqlite3.register_converter("timestamptz", lambda b: datetime.fromisoformat(b.decode().replace("Z", "+00:00")))
    sqlite_conn = sqlite3.connect(
        ":memory:", check_same_thread=False, isolation_level=None, detect_types=sqlite3.PARSE_DECLTYPES
    )
    sqlite_conn.create_function("gen_random_uuid", 0, lambda: str(uuid4()))
    sqlite_conn.create_function("clock_timestamp", 0, lambda: datetime.now(UTC).isoformat())
    sqlite_conn.create_function("pg_advisory_xact_lock", 1, lambda _key: 1)
    sqlite_conn.create_function("pg_advisory_xact_lock_shared", 1, lambda _key: 1)
    sqlite_conn.create_function("greatest", 2, lambda a, b: a if b is None else (b if a is None else max(str(a), str(b))))
    gucs: dict[str, str] = {}
    sqlite_conn.create_function("set_config", 3, lambda k, v, _local: gucs.setdefault(k, v) or v)
    sqlite_conn.create_function("current_setting", 2, lambda k, _missing: gucs.get(k))
    sqlite_conn.execute("ATTACH DATABASE ':memory:' AS rafiq_fixture")
    sqlite_conn.executescript(f"""
        CREATE TABLE rafiq_fixture.alembic_version (version_num text NOT NULL, current_user text NOT NULL DEFAULT 'rafiq_admin_auth');
        INSERT INTO rafiq_fixture.alembic_version (version_num, current_user) VALUES ('{ADOPTION_SCHEMA_REVISION}', 'rafiq_admin_auth');

        CREATE TABLE rafiq_fixture.lifecycle_recovery (singleton integer PRIMARY KEY, closed integer NOT NULL DEFAULT 0);
        INSERT INTO rafiq_fixture.lifecycle_recovery (singleton, closed) VALUES (1, 0);

        CREATE TABLE rafiq_fixture.admin_principals (
            id text PRIMARY KEY, clerk_subject text NOT NULL UNIQUE, normalized_email text NOT NULL UNIQUE,
            role text NOT NULL, state text NOT NULL,
            perm_view_metrics integer NOT NULL DEFAULT 0, perm_account_support integer NOT NULL DEFAULT 0,
            perm_suspension integer NOT NULL DEFAULT 0, version integer NOT NULL DEFAULT 1,
            mfa_enrolled_at text, totp_secret_encrypted blob, last_totp_step integer,
            revoked_at text, created_at text NOT NULL, updated_at text NOT NULL
        );

        CREATE TABLE rafiq_fixture.admin_session_mfa (
            admin_id text NOT NULL, clerk_session_id text NOT NULL,
            mfa_verified_at timestamptz NOT NULL, fresh_verified_at timestamptz NOT NULL, revoked_at timestamptz,
            PRIMARY KEY (admin_id, clerk_session_id)
        );

        CREATE TABLE rafiq_fixture.admin_audit_events (
            id text, seq integer PRIMARY KEY AUTOINCREMENT,
            actor_id text NOT NULL, action text NOT NULL, outcome text NOT NULL,
            at text NOT NULL DEFAULT (datetime('now')), request_id text NOT NULL,
            target_reference text, target_account_id text, reason_code text,
            retention_expires_at text NOT NULL DEFAULT (datetime('now', '+90 days')), scrubbed_at text
        );

        CREATE TABLE rafiq_fixture.adoption_facts (
            driver_key text PRIMARY KEY,
            signup_at text NOT NULL,
            verified_at text,
            retention_expires_at text NOT NULL,
            updated_at text NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE rafiq_fixture.adoption_completion_facts (
            session_id text PRIMARY KEY,
            driver_key text NOT NULL,
            ended_at text NOT NULL,
            durable_synced_at text NOT NULL DEFAULT (datetime('now')),
            retention_expires_at text NOT NULL
        );

        CREATE TABLE rafiq_fixture.adoption_published_buckets (
            bucket_granularity text NOT NULL,
            time_zone text NOT NULL,
            bucket_from text NOT NULL,
            bucket_through text NOT NULL,
            active_drivers text NOT NULL,
            completed_sessions text NOT NULL,
            publication_revision text NOT NULL,
            coverage_through text,
            published_at text NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (bucket_granularity, time_zone, bucket_from, bucket_through)
        );

        CREATE TABLE rafiq_fixture.adoption_jobs (
            id text PRIMARY KEY,
            request text NOT NULL,
            status text NOT NULL,
            generation integer NOT NULL DEFAULT 0,
            lease_until text,
            input_revision text NOT NULL,
            result text,
            error text,
            created_at text NOT NULL DEFAULT (datetime('now')),
            updated_at text NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE rafiq_fixture.adoption_publication_revisions (
            id text PRIMARY KEY,
            publication_revision text NOT NULL UNIQUE,
            time_zone text NOT NULL,
            range_kind text NOT NULL,
            range_from text,
            range_through text,
            coverage_through text,
            result text NOT NULL,
            published_at text NOT NULL DEFAULT (datetime('now'))
        );
    """)
    engine = create_engine(
        "sqlite://",
        creator=lambda: sqlite_conn,
        poolclass=StaticPool,
        execution_options={"schema_translate_map": {"rafiq_fixture": "rafiq_fixture"}},
    )

    @event.listens_for(engine, "connect")
    def _on_connect(dbapi_conn, _rec):
        dbapi_conn.execute("PRAGMA foreign_keys=OFF")

    return engine


def _build_client(monkeypatch):
    monkeypatch.setenv("RAFIQ_MODE", "local-fixture")
    monkeypatch.setenv("RAFIQ_ADMIN_MFA_KEY", "test-mfa-key-for-adoption-tests")
    priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub_pem = priv.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode("ascii")
    settings = AccountSettings(
        web_origin=WEB, issuer=ISSUER, jwt_key=pub_pem, secret_key="sk_test_adoption", required_version="v1"
    )
    engine = _create_sqlite_adoption_engine()
    def clerk_handler(req: httpx.Request) -> httpx.Response:
        if req.url.path.startswith("/v1/sessions/"):
            sid = req.url.path.split("/")[-1]
            uid = "user_support" if sid == "sess_support" else "user_metrics"
            return httpx.Response(200, json={"id": sid, "user_id": uid, "status": "active"})
        if req.url.path.startswith("/v1/users/"):
            sub = req.url.path.split("/")[-1]
            return httpx.Response(200, json={
                "id": sub,
                "primary_email_address_id": "em_1",
                "email_addresses": [{"id": "em_1", "email_address": f"{sub}@example.com", "verification": {"status": "verified"}}],
            })
        return httpx.Response(404)

    provider = httpx.Client(transport=httpx.MockTransport(clerk_handler), base_url="https://api.clerk.com/v1/")
    app = create_account_app(settings, engine, provider, admin_engines=AdminEngines(auth=engine))

    def make_token(subject: str, sid: str = "sess_1") -> str:
        now = int(datetime.now(UTC).timestamp())
        return jwt.encode(
            {"iss": ISSUER, "sub": subject, "sid": sid, "azp": WEB, "iat": now - 10, "nbf": now - 10, "exp": now + 600},
            priv,
            algorithm="RS256",
        )

    return app, engine, make_token


def _seed_admin(
    engine, *, admin_id: str, subject: str, email: str, role: str, view_metrics: bool, support: bool, sid: str = "sess_1"
):
    now = datetime.now(UTC).isoformat()
    with engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO rafiq_fixture.admin_principals
                (id, clerk_subject, normalized_email, role, state, perm_view_metrics, perm_account_support, perm_suspension, mfa_enrolled_at, created_at, updated_at)
            VALUES (:id, :sub, :email, :role, 'active', :vm, :sup, 0, :now, :now, :now)
        """), {
            "id": admin_id, "sub": subject, "email": email, "role": role,
            "vm": 1 if view_metrics else 0, "sup": 1 if support else 0, "now": now,
        })
        conn.execute(text("""
            INSERT INTO rafiq_fixture.admin_session_mfa (admin_id, clerk_session_id, mfa_verified_at, fresh_verified_at)
            VALUES (:id, :sid, :now, :now)
        """), {"id": admin_id, "sid": sid, "now": now})


def test_adoption_route_denies_non_metrics_staff_and_allows_view_metrics(monkeypatch):
    app, engine, make_token = _build_client(monkeypatch)
    _seed_admin(
        engine, admin_id=str(uuid4()), subject="user_support", email="support@example.com",
        role="staff", view_metrics=False, support=True, sid="sess_support",
    )
    _seed_admin(
        engine, admin_id=str(uuid4()), subject="user_metrics", email="metrics@example.com",
        role="staff", view_metrics=True, support=False, sid="sess_metrics",
    )

    with TestClient(app) as client:
        denied = client.post(
            "/api/v1/admin/adoption",
            json={"timeZone": "UTC", "range": {"kind": "last30Days"}},
            headers={"Authorization": f"Bearer {make_token('user_support', 'sess_support')}"},
        )
        assert denied.status_code == 403
        with engine.connect() as conn:
            audit = conn.execute(text(
                "SELECT action, outcome FROM rafiq_fixture.admin_audit_events ORDER BY seq DESC LIMIT 1"
            )).mappings().one()
            assert audit["action"] == "admin_adoption_read"
            assert audit["outcome"] == "denied"

        bad_tz = client.post(
            "/api/v1/admin/adoption",
            json={"timeZone": "Not/A_Zone", "range": {"kind": "last30Days"}},
            headers={"Authorization": f"Bearer {make_token('user_metrics', 'sess_metrics')}"},
        )
        assert bad_tz.status_code == 422

        # Seed 10 deduplicated drivers and verify 200 OK
        now = datetime.now(UTC) - timedelta(days=10)
        with engine.begin() as conn:
            for i in range(10):
                drv = uuid4()
                sid = uuid4()
                record_adoption_signup(conn, drv, now)
                record_adoption_signup(conn, drv, now + timedelta(minutes=5))  # deduplicated
                record_adoption_verification(conn, drv, now + timedelta(minutes=10))
                record_adoption_session_completion(conn, drv, sid, now + timedelta(hours=1))
                record_adoption_session_completion(conn, drv, sid, now + timedelta(hours=2))  # deduplicated

        ok = client.post(
            "/api/v1/admin/adoption",
            json={"timeZone": "UTC", "range": {"kind": "last30Days"}},
            headers={"Authorization": f"Bearer {make_token('user_metrics', 'sess_metrics')}"},
        )
        assert ok.status_code == 200
        assert ok.headers["cache-control"] == "private, no-store"
        body = ok.json()
        assert body["cards"]["signups"]["value"] == 10
        assert body["cards"]["verified"]["value"] == 10
        assert body["cards"]["firstSession"]["value"] == 10
        assert body["cards"]["activeDrivers"]["value"] == 10
        assert body["cards"]["completedSessions"]["value"] == 10


def test_adoption_scrubs_on_deletion_and_expiry_retaining_anonymous_buckets(monkeypatch):
    _, engine, _ = _build_client(monkeypatch)
    day_old = datetime(2026, 8, 1, 12, 0, tzinfo=UTC)
    day_new = datetime(2026, 11, 15, 12, 0, tzinfo=UTC)

    old_drivers = [uuid4() for _ in range(10)]
    new_drivers = [uuid4() for _ in range(10)]
    with engine.begin() as conn:
        for d in old_drivers:
            record_adoption_signup(conn, d, day_old)
            record_adoption_verification(conn, d, day_old + timedelta(minutes=5))
            record_adoption_session_completion(conn, d, uuid4(), day_old + timedelta(hours=1))
        for d in new_drivers:
            record_adoption_signup(conn, d, day_new)
            record_adoption_verification(conn, d, day_new + timedelta(minutes=5))
            record_adoption_session_completion(conn, d, uuid4(), day_new + timedelta(hours=1))

        # Publish historical daily bucket for 2026-08-01 before expiry
        req_old = AdoptionRequest.model_validate(
            {"timeZone": "UTC", "range": {"kind": "custom", "from": "2026-08-01", "through": "2026-08-01"}}
        )
        res_old = resolve_adoption_from_db(conn, req_old, now=datetime(2026, 8, 10, 0, 0, tzinfo=UTC))
        assert res_old["cards"]["activeDrivers"]["value"] == 10
        assert res_old["trend"][0]["activeDrivers"]["value"] == 10

        # Scrub 1 driver via deletion
        scrub_adoption_driver(conn, new_drivers[0])
        # Purge 90-day expired facts as of 2026-11-20 (all old_drivers expired, 9 new_drivers remain)
        purged = purge_expired_adoption_facts(conn, now=datetime(2026, 11, 20, 0, 0, tzinfo=UTC))
        assert purged == 10

        # Verify anonymous bucket remains without driver keys
        bucket_count = conn.execute(text(
            "SELECT count(*) FROM rafiq_fixture.adoption_published_buckets WHERE bucket_from = '2026-08-01'"
        )).scalar_one()
        assert bucket_count == 1

        # Querying custom range spanning 2026-08-01..2026-08-01 (daily) after expiry -> Exact total unavailable, bucket preserved!
        res_after = resolve_adoption_from_db(conn, req_old, now=datetime(2026, 11, 20, 0, 0, tzinfo=UTC))
        assert res_after["cards"]["activeDrivers"]["status"] == "unavailable"
        assert res_after["cards"]["activeDrivers"]["reason"] == "expired"
        assert res_after["trend"][0]["activeDrivers"]["status"] == "available"
        assert res_after["trend"][0]["activeDrivers"]["value"] == 10
