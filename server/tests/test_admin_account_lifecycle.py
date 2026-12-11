"""Tests for #170: changeAccountLifecycle, cross-layer suspension/reinstatement, and restore replay."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
from threading import Event
from time import time
from uuid import UUID, uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.keywrap import aes_key_wrap
from fastapi.testclient import TestClient
import httpx
import jwt
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.pool import StaticPool

from fixture import mcp_recovery_operator as mcp_recovery
from fixture.accounts import AccountSettings, create_account_app
from fixture.admin_auth import _hotp_code
from fixture.admin_operator import bootstrap_first_owner
from fixture.admin_routes import AdminEngines
from fixture.chat_adapters import DEFAULT_TEST_DISCLOSURE, DEFAULT_TEST_DISCLOSURE_VERSION, LocalTestChatAdapter
from fixture.chat_connections import derive_credential_key, encrypt_credentials
from fixture.database import (
    ADMIN_LIFECYCLE_SCHEMA_REVISION,
    ADMIN_LIFECYCLE_SCHEMA_REVISIONS,
    database_role,
    engine_for,
)
from fixture.lifecycle_operator import begin_recovery, reopen_reads, replay_batch
from fixture.sync import FIXTURE_WRAP_KEY, encode_token
from fixture.mcp_local import create_app as create_mcp_app
from fixture.mcp_report_exports import process_export
from fixture.mcp_reports import claim_report, complete_report
from test_mcp_local import Browser, OBSERVED, draft_for, local, prepare_export, report_result, start_session

WEB = "https://entry.example"
ISSUER = "https://identity.example"
ADMIN = "/api/v1/admin"
ACCOUNT = "/api/v1/account"
MIGRATION_FILE = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0033_admin_account_lifecycle.py"


def _live_postgres_configured() -> bool:
    return bool(
        os.environ.get("RAFIQ_MIGRATE_DATABASE_URL")
        and os.environ.get("RAFIQ_API_DATABASE_URL")
        and os.environ.get("RAFIQ_ADMIN_AUTH_DATABASE_URL")
        and os.environ.get("RAFIQ_ADMIN_SUPPORT_DATABASE_URL")
    )


def _create_sqlite_lifecycle_engine():
    sqlite_conn = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
    sqlite_conn.create_function("gen_random_uuid", 0, lambda: str(uuid4()))
    sqlite_conn.create_function("clock_timestamp", 0, lambda: datetime.now(timezone.utc).isoformat())
    sqlite_conn.create_function("statement_timestamp", 0, lambda: datetime.now(timezone.utc).isoformat())
    sqlite_conn.create_function("pg_advisory_xact_lock", 1, lambda _key: 1)
    sqlite_conn.create_function("pg_advisory_xact_lock_shared", 1, lambda _key: 1)
    gucs: dict[str, str] = {}
    sqlite_conn.create_function("set_config", 3, lambda k, v, _local: gucs.setdefault(k, v) or v)
    sqlite_conn.create_function("current_setting", 2, lambda k, _missing: gucs.get(k))
    sqlite_conn.create_function("hashtextextended", 2, lambda val, _seed: hash(val))
    sqlite_conn.execute("ATTACH DATABASE ':memory:' AS rafiq_fixture")
    sqlite_conn.executescript("""
        CREATE TABLE rafiq_fixture.alembic_version (version_num text NOT NULL);
        INSERT INTO rafiq_fixture.alembic_version (version_num) VALUES ('0033_admin_account_lifecycle');

        CREATE TABLE rafiq_fixture.lifecycle_recovery (
            singleton integer PRIMARY KEY,
            closed integer NOT NULL DEFAULT 0,
            replayed_through integer NOT NULL DEFAULT 0
        );
        INSERT INTO rafiq_fixture.lifecycle_recovery (singleton, closed, replayed_through) VALUES (1, 0, 0);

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
        INSERT INTO rafiq_fixture.controlled_use_publication (singleton, version, conditions)
        VALUES (1, 'controlled-use-1', '{"stationary":"Stay stationary","supervised":"Use supervisor","camera":"Front camera","recording":"Opt in"}');

        CREATE TABLE rafiq_fixture.driver_identity_lifecycle (
            clerk_subject text PRIMARY KEY,
            state text NOT NULL,
            provider_revision integer NOT NULL DEFAULT 0,
            restriction_revision integer NOT NULL DEFAULT 0,
            fresh_session_after integer NOT NULL DEFAULT 0
        );

        CREATE TABLE rafiq_fixture.workspace_links (
            id text PRIMARY KEY,
            driver_id text NOT NULL,
            expires_at text NOT NULL,
            deleted_at text
        );

        CREATE TABLE rafiq_fixture.lifecycle_events (
            sequence integer PRIMARY KEY AUTOINCREMENT,
            kind text NOT NULL,
            reference text NOT NULL,
            actor text NOT NULL,
            owner_id text,
            source_id text,
            reason text,
            effective_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            state text
        );

        CREATE TABLE rafiq_fixture.chat_provider_qualification (
            provider text PRIMARY KEY,
            qualification text NOT NULL,
            adapter_kind text NOT NULL,
            disclosure_version text,
            disclosure text,
            updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO rafiq_fixture.chat_provider_qualification (provider, qualification, adapter_kind, disclosure_version, disclosure)
        VALUES ('chatgpt', 'qualified', 'local_test', 'chat-disclosure-1', 'Synthetic disclosure');

        CREATE TABLE rafiq_fixture.chat_connections (
            id text PRIMARY KEY,
            driver_id text NOT NULL,
            provider text NOT NULL,
            connection_status text NOT NULL DEFAULT 'disconnected',
            external_account_digest text,
            encrypted_credentials blob,
            credential_generation integer NOT NULL DEFAULT 1,
            consent_decision text NOT NULL DEFAULT 'pending',
            accepted_disclosure_version text,
            linked_at text,
            consented_at text,
            revoked_at text,
            disconnected_at text,
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (driver_id, provider)
        );

        CREATE TABLE rafiq_fixture.sessions (
            id text PRIMARY KEY,
            driver_id text NOT NULL,
            device_id text NOT NULL,
            started_at text NOT NULL,
            ended_at text,
            state text NOT NULL DEFAULT 'ended',
            analytics_state text NOT NULL DEFAULT 'pending',
            last_durable_observation_ms integer,
            versions text NOT NULL,
            readiness text NOT NULL DEFAULT '{}',
            consent_revision text NOT NULL DEFAULT 'consent-0',
            monitoring_tab_id text,
            admission_fingerprint text NOT NULL DEFAULT 'fp-0',
            finalization_kind text,
            finalization_fingerprint text,
            elapsed_ms integer,
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            deleted_at text
        );

        CREATE TABLE rafiq_fixture.session_items (
            item_id text PRIMARY KEY,
            session_id text NOT NULL,
            driver_id text NOT NULL,
            kind text NOT NULL,
            payload text NOT NULL,
            end_ms integer
        );

        CREATE TABLE rafiq_fixture.sync_receipts (
            item_id text NOT NULL,
            session_id text NOT NULL,
            driver_id text NOT NULL,
            status text NOT NULL,
            PRIMARY KEY (item_id, session_id, driver_id)
        );

        CREATE TABLE rafiq_fixture.device_keys (
            id text PRIMARY KEY,
            driver_id text NOT NULL,
            device_id text NOT NULL,
            wrapped_key text NOT NULL
        );

        CREATE TABLE rafiq_fixture.analytics_results (
            session_id text PRIMARY KEY,
            driver_id text NOT NULL,
            state text NOT NULL,
            result text
        );

        CREATE TABLE rafiq_fixture.adoption_facts (
            driver_key text PRIMARY KEY,
            signup_at text NOT NULL,
            verified_at text,
            retention_expires_at text NOT NULL,
            updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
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

        CREATE TABLE rafiq_fixture.admin_support_lifecycle_ops (
            id text PRIMARY KEY,
            actor_id text NOT NULL,
            account_id text NOT NULL,
            action text NOT NULL,
            reason_code text NOT NULL,
            idempotency_key text NOT NULL,
            state text NOT NULL,
            result_account text,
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
            if col_name == "conditions" and isinstance(val, str):
                return json.loads(val)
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
        dialect = engine.dialect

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
            sql = sql.replace("::uuid", "").replace("::text", "").replace("::timestamptz", "").replace("::jsonb", "").replace("::bigint", "")
            sql = re.sub(
                r"([A-Za-z0-9_.]+)\s*\+\s*interval\s*'([^']+)'",
                r"datetime(\1, '+\2')",
                sql,
            )
            sql = sql.replace(
                "floor(extract(epoch FROM expires_at - statement_timestamp()) * 1000)",
                "CAST((julianday(expires_at) - julianday(CURRENT_TIMESTAMP)) * 86400000 AS INTEGER)",
            )
            sql = sql.replace("clock_timestamp()", "CURRENT_TIMESTAMP")
            sql = sql.replace("statement_timestamp()", "CURRENT_TIMESTAMP")
            sql = sql.replace("FOR UPDATE", "").replace("FOR SHARE", "")
            sql = sql.replace("IS DISTINCT FROM", "IS NOT")
            sql = sql.replace("WHERE current_user = :role", "WHERE :role IS NOT NULL")
            sql = sql.replace("excluded.", "EXCLUDED.")
            if "INSERT INTO rafiq_fixture.driver_accounts (clerk_subject)" in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("created_at", datetime.now(timezone.utc).isoformat())
                sql = sql.replace("(clerk_subject) VALUES (:subject)", "(id, clerk_subject, created_at) VALUES (:id, :subject, :created_at)")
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
            if "INSERT INTO rafiq_fixture.admin_support_lifecycle_ops" in sql and "(id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("now", datetime.now(timezone.utc).isoformat())
                sql = sql.replace(
                    "(actor_id, account_id, action, reason_code, idempotency_key, state, request_id)",
                    "(id, actor_id, account_id, action, reason_code, idempotency_key, state, request_id, created_at, updated_at)",
                ).replace(
                    "(:actor_id, :account_id, :action, :reason_code, :idempotency_key, 'pending', :request_id)",
                    "(:id, :actor_id, :account_id, :action, :reason_code, :idempotency_key, 'pending', :request_id, :now, :now)",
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


def _clean_postgres_lifecycle_tables(migrate_engine, driver_sub: str) -> None:
    with migrate_engine.begin() as conn:
        conn.execute(text("DELETE FROM rafiq_fixture.admin_support_lifecycle_ops"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_support_messages"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_rate_limits"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_recovery_codes"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_session_mfa"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_mfa_enrollments"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_invitations"))
        conn.execute(text("DELETE FROM rafiq_fixture.admin_principals"))
        for table in ("clips", "session_incidents", "sessions", "device_keys", "workspace_links"):
            conn.execute(
                text(f"""
                    DELETE FROM rafiq_fixture.{table}
                    WHERE driver_id IN (
                        SELECT id FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :sub
                    )
                """),
                {"sub": driver_sub},
            )
        conn.execute(text("DELETE FROM rafiq_fixture.lifecycle_events WHERE actor = :sub"), {"sub": driver_sub})
        conn.execute(text("DELETE FROM rafiq_fixture.driver_identity_lifecycle WHERE clerk_subject = :sub"), {"sub": driver_sub})
        conn.execute(text("DELETE FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :sub"), {"sub": driver_sub})


@pytest.fixture
def lifecycle_env(monkeypatch):
    monkeypatch.setenv("RAFIQ_ADMIN_MFA_KEY", "test-admin-mfa-encryption-key-0123456789")
    monkeypatch.setenv("RAFIQ_MODE", "local-fixture")
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode("ascii")
    settings = AccountSettings(
        WEB, ISSUER, pem, "sk_test_fixture", "controlled-use-1",
        support_contact="support@example.net", local_fixture=True,
    )

    subjects = {
        "owner": "user_adminOwner170",
        "support_staff": "user_adminSupport170",
        "suspension_staff": "user_adminSuspOnly170",
        "both_staff": "user_adminBoth170",
        "driver": "user_driverLife170",
    }
    now_ms = int(time() * 1000)
    users = {
        subjects["owner"]: {"email": "owner170@example.net", "verified": True, "banned": False, "locked": False, "updated_at": now_ms},
        subjects["support_staff"]: {"email": "support170@example.net", "verified": True, "banned": False, "locked": False, "updated_at": now_ms},
        subjects["suspension_staff"]: {"email": "susponly170@example.net", "verified": True, "banned": False, "locked": False, "updated_at": now_ms},
        subjects["both_staff"]: {"email": "both170@example.net", "verified": True, "banned": False, "locked": False, "updated_at": now_ms},
        subjects["driver"]: {"email": "nour170@example.net", "verified": True, "banned": False, "locked": False, "updated_at": now_ms},
    }
    issued_sessions: dict[str, tuple[str, str, int]] = {}
    clerk_calls: list[tuple[str, str]] = []
    clerk_behavior: dict = {"ban_status": 200, "unban_status": 200}

    def issue_session(subject: str, *, session_id: str | None = None, created_at: int | None = None):
        sid = session_id or f"sess_{uuid4().hex[:16]}"
        now = int(time())
        ts = created_at if created_at is not None else now * 1000
        issued_sessions[sid] = (subject, "active", ts)
        token = jwt.encode(
            {"sub": subject, "sid": sid, "azp": WEB, "iss": ISSUER, "sts": "active", "iat": now, "nbf": now - 1, "exp": now + 300},
            key,
            algorithm="RS256",
        )
        return {"Authorization": f"Bearer {token}"}, sid

    def clerk_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1/")
        if request.method == "POST" and path.startswith("users/") and path.endswith("/ban"):
            sub = path.split("/")[1]
            clerk_calls.append(("ban", sub))
            if clerk_behavior["ban_status"] >= 400:
                return httpx.Response(clerk_behavior["ban_status"], json={"errors": [{"message": "ban_failed"}]})
            u = users.get(sub)
            if not u:
                return httpx.Response(404)
            u["banned"] = True
            u["updated_at"] = max(u["updated_at"] + 100, int(time() * 1000))
            return httpx.Response(200, json={"id": sub, "banned": True, "locked": False, "updated_at": u["updated_at"]})
        if request.method == "POST" and path.startswith("users/") and path.endswith("/unban"):
            sub = path.split("/")[1]
            clerk_calls.append(("unban", sub))
            if clerk_behavior["unban_status"] >= 400:
                return httpx.Response(clerk_behavior["unban_status"], json={"errors": [{"message": "unban_failed"}]})
            u = users.get(sub)
            if not u:
                return httpx.Response(404)
            u["banned"] = False
            u["locked"] = False
            u["updated_at"] = max(u["updated_at"] + 100, int(time() * 1000))
            return httpx.Response(200, json={"id": sub, "banned": False, "locked": False, "updated_at": u["updated_at"]})
        if path.startswith("sessions/"):
            sid = path.split("/", 1)[1]
            entry = issued_sessions.get(sid)
            if not entry:
                return httpx.Response(404)
            sub, status, created_at = entry
            return httpx.Response(200, json={"id": sid, "user_id": sub, "status": status, "created_at": created_at})
        if path.startswith("users/"):
            sub = path.split("/", 1)[1]
            u = users.get(sub)
            if not u:
                return httpx.Response(404)
            return httpx.Response(200, json={
                "id": sub,
                "banned": u["banned"],
                "locked": u["locked"],
                "updated_at": u["updated_at"],
                "primary_email_address_id": "idn_primary",
                "email_addresses": [{
                    "id": "idn_primary",
                    "email_address": u["email"],
                    "verification": {"status": "verified" if u["verified"] else "unverified"},
                }],
            })
        return httpx.Response(404)

    if _live_postgres_configured():
        migrate_engine = engine_for("migrate")
        api_engine = engine_for("api")
        auth_engine = engine_for("admin_auth")
        support_engine = engine_for("admin_support")
        _clean_postgres_lifecycle_tables(migrate_engine, subjects["driver"])
        with migrate_engine.begin() as conn:
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.controlled_use_publication (singleton, version, conditions)
                    VALUES (true, 'controlled-use-1', CAST(:conditions AS jsonb))
                    ON CONFLICT (singleton) DO UPDATE SET version = excluded.version, conditions = excluded.conditions
                """),
                {
                    "conditions": json.dumps({
                        "stationary": "Stay stationary",
                        "supervised": "Use supervisor",
                        "camera": "Front camera",
                        "recording": "Opt in",
                    }),
                },
            )
        admin_engines = AdminEngines(auth=auth_engine, support=support_engine)
        using_postgres = True
    else:
        compat_engine, raw_sqlite = _create_sqlite_lifecycle_engine()
        migrate_engine = compat_engine
        api_engine = compat_engine
        auth_engine = compat_engine
        support_engine = compat_engine
        admin_engines = AdminEngines(auth=compat_engine, support=compat_engine)
        using_postgres = False

    chat_adapter = LocalTestChatAdapter(qualified_providers={"chatgpt"})
    with httpx.Client(transport=httpx.MockTransport(clerk_handler), base_url="https://api.clerk.com/v1/") as provider:
        app = create_account_app(settings, api_engine, provider, chat_adapter=chat_adapter, admin_engines=admin_engines)
        with TestClient(app) as client:
            yield {
                "client": client,
                "settings": settings,
                "issue_session": issue_session,
                "subjects": subjects,
                "users": users,
                "migrate_engine": migrate_engine,
                "auth_engine": auth_engine,
                "support_engine": support_engine,
                "api_engine": api_engine,
                "using_postgres": using_postgres,
                "clerk_calls": clerk_calls,
                "clerk_behavior": clerk_behavior,
                "chat_adapter": chat_adapter,
            }

    if using_postgres:
        _clean_postgres_lifecycle_tables(migrate_engine, subjects["driver"])
        with migrate_engine.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.controlled_use_publication"))
        for eng in (migrate_engine, api_engine, auth_engine, support_engine):
            eng.dispose()
    else:
        raw_sqlite.close()


def _enroll_admin(client: TestClient, headers: dict[str, str]) -> str:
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


def _seed_actors_and_driver(env):
    client = env["client"]
    owner_id = bootstrap_first_owner(
        env["migrate_engine"],
        clerk_subject=env["subjects"]["owner"],
        email="owner170@example.net",
    )
    owner_headers, _ = env["issue_session"](env["subjects"]["owner"])
    owner_secret = _enroll_admin(client, owner_headers)

    support_id, susp_id, both_id = uuid4(), uuid4(), uuid4()
    support_headers, support_sid = env["issue_session"](env["subjects"]["support_staff"])
    susp_headers, susp_sid = env["issue_session"](env["subjects"]["suspension_staff"])
    both_headers, both_sid = env["issue_session"](env["subjects"]["both_staff"])
    now = datetime.now(timezone.utc)
    driver_id = uuid4()
    link_id = uuid4()

    with env["migrate_engine"].begin() as conn:
        for pid, sub, email, sid, sup, susp in (
            (support_id, env["subjects"]["support_staff"], "support170@example.net", support_sid, True, False),
            (susp_id, env["subjects"]["suspension_staff"], "susponly170@example.net", susp_sid, False, True),
            (both_id, env["subjects"]["both_staff"], "both170@example.net", both_sid, True, True),
        ):
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_principals
                        (id, clerk_subject, normalized_email, role, state,
                         perm_view_metrics, perm_account_support, perm_suspension, mfa_enrolled_at, created_at, updated_at)
                    VALUES
                        (:id, :sub, :email, 'staff', 'active', false, :sup, :susp, :now, :now, :now)
                """),
                {"id": pid, "sub": sub, "email": email, "sup": sup, "susp": susp, "now": now},
            )
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_session_mfa
                        (admin_id, clerk_session_id, mfa_verified_at, fresh_verified_at)
                    VALUES (:id, :sid, :now, :now)
                """),
                {"id": pid, "sid": sid, "now": now},
            )
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.driver_accounts
                    (id, clerk_subject, registered_email, email_verified, restricted, accepted_version, created_at)
                VALUES (:id, :sub, 'nour170@example.net', true, false, 'controlled-use-1', :created_at)
            """),
            {"id": driver_id, "sub": env["subjects"]["driver"], "created_at": datetime(2026, 11, 9, 13, 10, tzinfo=timezone.utc)},
        )
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.workspace_links (id, driver_id, expires_at)
                VALUES (:id, :driver_id, :expires_at)
            """),
            {"id": link_id, "driver_id": driver_id, "expires_at": now + timedelta(hours=1)},
        )

    return {
        "owner": {"id": owner_id, "headers": owner_headers, "secret": owner_secret},
        "support_only": {"id": support_id, "headers": support_headers},
        "suspension_only": {"id": susp_id, "headers": susp_headers},
        "both_staff": {"id": both_id, "headers": both_headers, "sid": both_sid},
        "driver": {"id": driver_id, "subject": env["subjects"]["driver"], "link_id": link_id},
    }


def test_migration_0033_contract_and_role_isolation(lifecycle_env):
    if MIGRATION_FILE.exists():
        sql = MIGRATION_FILE.read_text(encoding="utf-8")
        assert "admin_support_lifecycle_ops" in sql
        assert "m01_support_lifecycle_target" in sql
        assert "m01_apply_account_lifecycle" in sql
        assert "SECURITY DEFINER" in sql
    assert ADMIN_LIFECYCLE_SCHEMA_REVISION == "0033_admin_account_lifecycle"
    assert ADMIN_LIFECYCLE_SCHEMA_REVISION in ADMIN_LIFECYCLE_SCHEMA_REVISIONS
    assert database_role("local-fixture", "admin_support") == "rafiq_admin_support"


def test_change_account_lifecycle_permissions_fresh_mfa_and_reason_catalog(lifecycle_env, caplog):
    actors = _seed_actors_and_driver(lifecycle_env)
    client = lifecycle_env["client"]
    driver_id = actors["driver"]["id"]
    url = f"{ADMIN}/support/accounts/{driver_id}/status"

    # Support-only Staff -> 403
    r_sup = client.put(url, headers=actors["support_only"]["headers"], json={"action": "suspend", "reasonCode": "controlledUseEligibility"})
    assert r_sup.status_code == 403
    assert r_sup.json()["code"] == "insufficient_admin_permissions"

    # Suspension-only Staff -> 403
    r_susp = client.put(url, headers=actors["suspension_only"]["headers"], json={"action": "suspend", "reasonCode": "controlledUseEligibility"})
    assert r_susp.status_code == 403
    assert r_susp.json()["code"] == "insufficient_admin_permissions"

    # Stale MFA on both_staff -> 403 fresh_mfa_required
    with lifecycle_env["migrate_engine"].begin() as conn:
        conn.execute(
            text("""
                UPDATE rafiq_fixture.admin_session_mfa
                SET fresh_verified_at = :stale
                WHERE admin_id = :aid AND clerk_session_id = :sid
            """),
            {"stale": datetime.now(timezone.utc) - timedelta(minutes=10), "aid": actors["both_staff"]["id"], "sid": actors["both_staff"]["sid"]},
        )
    r_stale = client.put(url, headers=actors["both_staff"]["headers"], json={"action": "suspend", "reasonCode": "controlledUseEligibility"})
    assert r_stale.status_code == 403
    assert r_stale.json()["code"] == "fresh_mfa_required"

    # Unapproved / free-text / mismatched-action reasonCode -> 422, free text never audited/logged
    caplog.set_level(logging.DEBUG)
    free_text = "DriverEmailLeak@example.net custom note"
    r_bad_reason = client.put(
        url,
        headers=actors["owner"]["headers"],
        json={"action": "suspend", "reasonCode": free_text},
    )
    assert r_bad_reason.status_code == 422
    assert r_bad_reason.json()["errors"] == [{"pointer": "/reasonCode", "code": "invalid"}]
    assert free_text not in caplog.text

    # Wrong-action approved reason (reinstate code sent to suspend) -> 422
    r_wrong_action_reason = client.put(
        url,
        headers=actors["owner"]["headers"],
        json={"action": "suspend", "reasonCode": "eligibilityVerified"},
    )
    assert r_wrong_action_reason.status_code == 422


def test_change_account_lifecycle_commit_idempotency_conflict_and_cross_layer(lifecycle_env):
    actors = _seed_actors_and_driver(lifecycle_env)
    client = lifecycle_env["client"]
    driver_id = actors["driver"]["id"]
    driver_sub = actors["driver"]["subject"]
    url = f"{ADMIN}/support/accounts/{driver_id}/status"

    # Driver starts with an active session and workspace link
    old_driver_headers, _ = lifecycle_env["issue_session"](driver_sub, created_at=int(time() * 1000) - 5000)
    assert client.get(ACCOUNT, headers=old_driver_headers).status_code == 200
    assert client.get(f"{ACCOUNT}/links/{actors['driver']['link_id']}", headers=old_driver_headers).status_code == 200

    # Transient Clerk failure keeps driver active and allows retry with same Idempotency-Key
    lifecycle_env["clerk_behavior"]["ban_status"] = 503
    failed = client.put(
        url,
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-susp-1"},
        json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
    )
    assert failed.status_code == 503
    assert client.get(ACCOUNT, headers=old_driver_headers).status_code == 200

    # Retry with same Idempotency-Key succeeds atomically
    lifecycle_env["clerk_behavior"]["ban_status"] = 200
    ok = client.put(
        url,
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-susp-1"},
        json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
    )
    assert ok.status_code == 200
    assert ok.headers["cache-control"] == "private, no-store"
    assert ok.json()["accountStatus"] == "restricted"
    assert ("ban", driver_sub) in lifecycle_env["clerk_calls"]

    # Identical retry preserves committed outcome without calling Clerk again
    ban_count = len([c for c in lifecycle_env["clerk_calls"] if c == ("ban", driver_sub)])
    dup = client.put(
        url,
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-susp-1"},
        json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
    )
    assert dup.status_code == 200
    assert dup.json() == ok.json()
    assert len([c for c in lifecycle_env["clerk_calls"] if c == ("ban", driver_sub)]) == ban_count

    # Different actor / key attempting suspend on already-restricted account -> 409 conflict with current state
    conflict = client.put(
        url,
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-susp-conflict"},
        json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "account_lifecycle_conflict"
    assert conflict.json()["current"]["accountStatus"] == "restricted"

    # Old driver session immediately denied with 403 account_restricted and configured supportContact
    restricted_resp = client.get(ACCOUNT, headers=old_driver_headers)
    assert restricted_resp.status_code == 403
    assert restricted_resp.json()["code"] == "account_restricted"
    assert restricted_resp.json()["supportContact"] == "support@example.net"

    # Reinstate account -> fresh_session_after rejects old session, fresh session works, old link remains dead
    reinstated = client.put(
        url,
        headers={**actors["owner"]["headers"], "Idempotency-Key": "idem-rein-1"},
        json={"action": "reinstate", "reasonCode": "eligibilityVerified"},
    )
    assert reinstated.status_code == 200
    assert reinstated.json()["accountStatus"] == "active"

    # Old session created before reinstatement is permanently invalid (401)
    assert client.get(ACCOUNT, headers=old_driver_headers).status_code == 401

    # Fresh Clerk sign-in created after reinstatement succeeds
    fresh_driver_headers, _ = lifecycle_env["issue_session"](
        driver_sub,
        created_at=lifecycle_env["users"][driver_sub]["updated_at"] + 1,
    )
    assert client.get(ACCOUNT, headers=fresh_driver_headers).status_code == 200
    # Prior workspace link remains permanently invalid even with fresh session
    assert client.get(f"{ACCOUNT}/links/{actors['driver']['link_id']}", headers=fresh_driver_headers).status_code == 404

    # Verify immutable audit events recorded with reasonCode
    with lifecycle_env["migrate_engine"].connect() as conn:
        audits = conn.execute(
            text("""
                SELECT action, outcome, reason_code, target_account_id
                FROM rafiq_fixture.admin_audit_events
                WHERE action IN ('admin_support_suspend', 'admin_support_reinstate')
                ORDER BY at ASC
            """)
        ).mappings().all()
        assert any(a["action"] == "admin_support_suspend" and a["outcome"] == "succeeded" and a["reason_code"] == "controlledUseEligibility" for a in audits)
        assert any(a["action"] == "admin_support_reinstate" and a["outcome"] == "succeeded" and a["reason_code"] == "eligibilityVerified" for a in audits)


def test_mcp_suspension_reinstatement_and_restore_replay_boundaries(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    clock_at = time()
    monkeypatch.setattr("fixture.mcp_local.time", lambda: clock_at)
    monkeypatch.setattr(
        "fixture.mcp_report_exports.render_export",
        lambda name, _: b"%PDF-170" if name == "pdf" else b"PK\x03\x04170",
    )

    owner = Browser(local)
    signed = owner.request("/sign-in", fields={"driver": "driver-a", "continue": "/account/connections"})
    assert signed.code == 303
    old_cookie = signed.headers["Set-Cookie"].split(";", 1)[0]
    access = owner.approve("reports:author", "driving:read")["access_token"]

    req = start_session(OBSERVED)
    job = report_result(owner, access, "start_report", req)
    assert complete_report(database, claim_report(database, lambda: clock_at), lambda: clock_at)
    inputs = report_result(owner, access, "get_report_inputs", {"jobId": job["jobId"]})
    draft = draft_for(inputs, *inputs["claimOptions"])
    assert report_result(owner, access, "submit_report_draft", draft)["outcome"] == "accepted"
    assert complete_report(database, claim_report(database, lambda: clock_at), lambda: clock_at)
    report_id = json.load(owner.request(f"/api/v1/report-jobs/{draft['jobId']}"))["reportId"]
    report_path = f"/api/v1/reports/{report_id}"
    export_resp = prepare_export(owner, report_path, str(uuid4()), "pdf")
    status_path = json.load(export_resp)["statusPath"]
    assert process_export(database, lambda: clock_at)
    download_link = json.load(owner.request(status_path))["download"]["path"]
    assert owner.request(download_link).code == 200

    # Take backup while active, then suspend driver
    backup = mcp_recovery.create_backup(database, now=clock_at)
    clock_at += 1
    mcp_recovery.suspend_driver(database, "driver-a", now=clock_at)

    # All MCP token calls, report reads, and export downloads are denied immediately
    assert owner.rpc(access, "tools/call", "list_sessions").code == 401
    assert owner.request(report_path).code == 401
    assert owner.request(download_link).code == 401

    # Restore backup taken before suspension -> replay suspension before reopening reads
    mcp_recovery.close_reads(database)
    mcp_recovery.restore_backup(database, backup.stem, now=clock_at + 1)
    assert mcp_recovery.replay_batch(database) >= 1
    mcp_recovery.reopen_reads(database, now=clock_at + 1)

    # Suspended state never resurrects after restore
    assert owner.rpc(access, "tools/call", "list_sessions").code == 401
    assert owner.request(download_link, headers={"Cookie": old_cookie}).code == 401

    # Reinstate driver -> old sessions, download links, and MCP grants remain permanently invalid
    mcp_recovery.reinstate_driver(database, "driver-a", now=clock_at + 2)
    assert owner.rpc(access, "tools/call", "list_sessions").code == 401
    assert owner.request(download_link, headers={"Cookie": old_cookie}).code == 401

    # Fresh sign-in and fresh D24 consent are required to reconnect MCP client
    owner.sign_in("driver-a")
    assert owner.grants() == []
    fresh_access = owner.approve("driving:read")["access_token"]
    assert owner.rpc(fresh_access, "tools/call", "list_sessions").code == 200


def test_admin_suspend_clears_volatile_chat_and_suppresses_in_flight_reply(lifecycle_env):
    if lifecycle_env["using_postgres"]:
        pytest.skip("Uses minimal SQLite chat seed; full Postgres cross-layer test covers Postgres")
    actors = _seed_actors_and_driver(lifecycle_env)
    client = lifecycle_env["client"]
    driver_id = actors["driver"]["id"]
    driver_sub = actors["driver"]["subject"]
    driver_headers, _ = lifecycle_env["issue_session"](driver_sub)
    adapter = lifecycle_env["chat_adapter"]

    now = datetime.now(timezone.utc)
    cred_blob = encrypt_credentials(
        derive_credential_key("sk_test_fixture"),
        driver_id,
        "chatgpt",
        1,
        {"token": "tok_test_170", "kind": "local_test"},
    )
    with lifecycle_env["migrate_engine"].begin() as conn:
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.chat_connections
                    (id, driver_id, provider, connection_status, external_account_digest,
                     encrypted_credentials, credential_generation, consent_decision,
                     accepted_disclosure_version, linked_at, consented_at)
                VALUES
                    (:id, :driver_id, 'chatgpt', 'connected', 'digest170',
                     :creds, 1, 'granted', :ver, :now, :now)
            """),
            {
                "id": uuid4(),
                "driver_id": driver_id,
                "creds": cred_blob,
                "ver": DEFAULT_TEST_DISCLOSURE_VERSION,
                "now": now,
            },
        )

    conv_id = str(uuid4())
    r1 = client.post(
        "/api/v1/connections/chat/chatgpt/messages",
        headers=driver_headers,
        json={"conversationId": conv_id, "message": "First question before suspension"},
    )
    assert r1.status_code == 200, r1.text

    entered = Event()
    release = Event()

    def hold_send(_payload):
        entered.set()
        release.wait(timeout=5)
        return "SHOULD_NEVER_RETURN_AFTER_SUSPEND"

    adapter.on_send = hold_send
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(
                client.post,
                "/api/v1/connections/chat/chatgpt/messages",
                headers=driver_headers,
                json={"conversationId": conv_id, "message": "In-flight question"},
            )
            assert entered.wait(timeout=5)
            susp = client.put(
                f"{ADMIN}/support/accounts/{driver_id}/status",
                headers=actors["owner"]["headers"],
                json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
            )
            assert susp.status_code == 200
            release.set()
            raced = future.result(timeout=5)
            assert raced.status_code == 403
            assert raced.json()["code"] == "account_restricted"
            assert raced.json()["supportContact"] == "support@example.net"
            assert "SHOULD_NEVER_RETURN_AFTER_SUSPEND" not in raced.text
    finally:
        adapter.on_send = None

    # Reinstate and sign in freshly: volatile history was discarded
    reinst = client.put(
        f"{ADMIN}/support/accounts/{driver_id}/status",
        headers=actors["owner"]["headers"],
        json={"action": "reinstate", "reasonCode": "eligibilityVerified"},
    )
    assert reinst.status_code == 200
    fresh_headers, _ = lifecycle_env["issue_session"](
        driver_sub,
        created_at=lifecycle_env["users"][driver_sub]["updated_at"] + 1,
    )
    r2 = client.post(
        "/api/v1/connections/chat/chatgpt/messages",
        headers=fresh_headers,
        json={"conversationId": conv_id, "message": "Fresh after reinstatement"},
    )
    assert r2.status_code == 200
    assert adapter.sent_payloads[-1]["history"] == []


def test_postgres_cross_layer_suspension_and_lifecycle_operator_restore_drill(lifecycle_env):
    if not lifecycle_env["using_postgres"]:
        pytest.skip("PostgreSQL-only role isolation and lifecycle_operator restore drill")
    from sqlalchemy.exc import ProgrammingError

    actors = _seed_actors_and_driver(lifecycle_env)
    client = lifecycle_env["client"]
    driver_id = actors["driver"]["id"]
    driver_sub = actors["driver"]["subject"]
    migrate = lifecycle_env["migrate_engine"]

    # Verify rafiq_admin_auth and rafiq_admin_support have zero direct SQL access to private tables
    for eng in (lifecycle_env["auth_engine"], lifecycle_env["support_engine"]):
        for tbl in ("driver_accounts", "sessions", "clips", "emergency_contacts"):
            with eng.connect() as conn:
                with pytest.raises(ProgrammingError):
                    conn.execute(text(f"SELECT count(*) FROM rafiq_fixture.{tbl}"))

    driver_headers, _ = lifecycle_env["issue_session"](driver_sub, created_at=int(time() * 1000) - 5000)
    session_id = str(uuid4())
    device_id = str(uuid4())
    raw_key = os.urandom(32)
    wrapped = encode_token(aes_key_wrap(FIXTURE_WRAP_KEY, raw_key))
    key_id = str(uuid4())
    assert client.put(
        "/api/v1/device-keys",
        headers=driver_headers,
        json={
            "keyId": key_id, "deviceId": device_id, "keyVersion": "wrap-1",
            "algorithm": "aes-kw-fixture", "wrappedKey": wrapped,
        },
    ).status_code == 200

    started = datetime.now(timezone.utc)
    assert client.put(
        f"/api/v1/sessions/{session_id}",
        headers=driver_headers,
        json={
            "deviceId": device_id,
            "startedAt": started.isoformat(),
            "versions": {"catalog": "cat-1", "model": "mod-1", "policy": "pol-1"},
            "readiness": {
                "cameraReady": True,
                "assetsReady": True,
                "stationary": True,
                "recordingDecision": "declined",
                "operatingMode": "stationary",
                "supervisorDelegated": False,
            },
            "consentRevision": "consent-0",
            "monitoringTabId": str(uuid4()),
        },
    ).status_code == 201

    # Snapshot pre-suspension driver state, then suspend via changeAccountLifecycle
    susp = client.put(
        f"{ADMIN}/support/accounts/{driver_id}/status",
        headers=actors["owner"]["headers"],
        json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
    )
    assert susp.status_code == 200

    # Cross-layer 403 account_restricted with supportContact across REST, sync, unwrap, clip playback
    for call in (
        client.get(ACCOUNT, headers=driver_headers),
        client.get(f"/api/v1/sessions/{session_id}", headers=driver_headers),
        client.put(f"/api/v1/sessions/{session_id}/sync", headers=driver_headers, json={"keyId": key_id, "items": []}),
        client.post(
            "/api/v1/device-keys/unwrap",
            headers=driver_headers,
            json={
                "keyId": key_id,
                "deviceId": device_id,
                "keyVersion": "wrap-1",
                "algorithm": "aes-kw-fixture",
                "wrappedKey": wrapped,
            },
        ),
        client.get(f"/api/v1/clips/{uuid4()}/content", headers={**driver_headers, "Range": "bytes=0-10"}),
    ):
        assert call.status_code == 403
        assert call.json()["code"] == "account_restricted"
        assert call.json()["supportContact"] == "support@example.net"

    # Scheduled retention expiry remains active during suspension (dispose_active purges expired rows)
    from fixture.lifecycle_operator import purge_batch
    expired_session_id = uuid4()
    old_end = datetime.now(timezone.utc) - timedelta(days=100)
    with migrate.begin() as conn:
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.sessions
                    (id, driver_id, device_id, started_at, ended_at, state,
                     last_durable_observation_ms, versions, readiness, consent_revision,
                     monitoring_tab_id, admission_fingerprint, finalization_kind, elapsed_ms)
                VALUES
                    (:id, :driver_id, :device_id, :started_at, :ended_at, 'ended',
                     1000, '{}'::jsonb, '{}'::jsonb, 'consent-0',
                     :tab_id, 'fp-expired-170', 'normal', 1000)
            """),
            {
                "id": expired_session_id,
                "driver_id": driver_id,
                "device_id": device_id,
                "started_at": old_end - timedelta(seconds=10),
                "ended_at": old_end,
                "tab_id": uuid4(),
            },
        )
    purge_batch(migrate, limit=20)
    with migrate.connect() as conn:
        assert conn.execute(
            text("SELECT 1 FROM rafiq_fixture.sessions WHERE id = :id"),
            {"id": expired_session_id},
        ).scalar_one_or_none() is None

    # Isolate PostgreSQL recovery + replay enforcement even if Clerk banned flag temporarily lags behind
    lifecycle_env["users"][driver_sub]["banned"] = False
    begin_recovery(migrate)
    try:
        assert client.get(ACCOUNT, headers=driver_headers).status_code == 503
        with migrate.begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
            conn.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = false WHERE id = :id"), {"id": driver_id})
            conn.execute(text("DELETE FROM rafiq_fixture.driver_identity_lifecycle WHERE clerk_subject = :sub"), {"sub": driver_sub})
        while replay_batch(migrate, limit=100):
            pass
        reopen_reads(migrate)
    finally:
        pass

    # Suspended state never resurrects after restore replay!
    resumed = client.get(ACCOUNT, headers=driver_headers)
    assert resumed.status_code == 403
    assert resumed.json()["code"] == "account_restricted"
