"""Tests for #171: append-only 90-day admin audit retention, scrub/purge, and Owner A09 queries."""

from datetime import datetime, timedelta, timezone
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
from time import time
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
import jwt
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError, ProgrammingError, SQLAlchemyError
from sqlalchemy.pool import StaticPool

from fixture.accounts import AccountSettings, create_account_app
from fixture.admin_audit import (
    AUDIT_ACTIONS, AUDIT_RETENTION_DAYS, purge_expired_admin_audit, record_audit_event,
    scrub_admin_audit_driver,
)
from fixture.admin_auth import _hotp_code
from fixture.admin_operator import bootstrap_first_owner, main as operator_main, recover_last_owner_mfa
from fixture.admin_routes import AdminEngines
from fixture.database import (
    ADMIN_AUDIT_SCHEMA_REVISION,
    ADMIN_AUDIT_SCHEMA_REVISIONS,
    ADMIN_LIFECYCLE_SCHEMA_REVISIONS,
    ADMIN_SCHEMA_REVISIONS,
    FIXTURE_SCHEMA_REVISIONS,
    database_role,
    engine_for,
)
from fixture.lifecycle_operator import begin_recovery, purge_batch, reopen_reads, replay_batch

WEB = "https://entry.example"
ISSUER = "https://identity.example"
ADMIN = "/api/v1/admin"
ACCOUNT = "/api/v1/account"
MIGRATION_FILE = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "0034_admin_audit.py"


def _live_postgres_configured() -> bool:
    return bool(
        os.environ.get("RAFIQ_MIGRATE_DATABASE_URL")
        and os.environ.get("RAFIQ_API_DATABASE_URL")
        and os.environ.get("RAFIQ_ADMIN_AUTH_DATABASE_URL")
        and os.environ.get("RAFIQ_ADMIN_SUPPORT_DATABASE_URL")
        and os.environ.get("RAFIQ_WORKER_DATABASE_URL")
    )


def _create_sqlite_audit_engine():
    sqlite_conn = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
    sqlite_conn.create_function("gen_random_uuid", 0, lambda: str(uuid4()))
    sqlite_conn.create_function("clock_timestamp", 0, lambda: datetime.now(timezone.utc).isoformat())
    sqlite_conn.create_function("statement_timestamp", 0, lambda: datetime.now(timezone.utc).isoformat())
    sqlite_conn.create_function("pg_advisory_xact_lock", 1, lambda _key: 1)
    sqlite_conn.create_function("pg_advisory_xact_lock_shared", 1, lambda _key: 1)
    gucs: dict[str, str] = {}

    def _set_config(k: str, v: str, _is_local: int) -> str:
        gucs[k] = v
        return v

    sqlite_conn.create_function("set_config", 3, _set_config)
    sqlite_conn.create_function("current_setting", 2, lambda k, _missing: gucs.get(k))
    sqlite_conn.create_function("hashtextextended", 2, lambda val, _seed: hash(val))
    sqlite_conn.execute("ATTACH DATABASE ':memory:' AS rafiq_fixture")
    sqlite_conn.executescript("""
        CREATE TABLE rafiq_fixture.alembic_version (version_num text NOT NULL);
        INSERT INTO rafiq_fixture.alembic_version (version_num) VALUES ('0034_admin_audit');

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
            share_precise_location integer NOT NULL DEFAULT 0,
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
            state text,
            deadline text,
            purge_attempts integer NOT NULL DEFAULT 0,
            active_purged_at text,
            active_purge_failed_at text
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

        CREATE TABLE rafiq_fixture.chat_link_states (
            state text PRIMARY KEY,
            driver_id text NOT NULL,
            provider text NOT NULL,
            expires_at text NOT NULL,
            consumed_at text
        );

        CREATE TABLE rafiq_fixture.emergency_channel_qualification (
            channel text PRIMARY KEY,
            status text NOT NULL DEFAULT 'notQualified'
        );

        CREATE TABLE rafiq_fixture.emergency_admissions (
            id text PRIMARY KEY
        );

        CREATE TABLE rafiq_fixture.emergency_confirmations (
            id text PRIMARY KEY
        );

        CREATE TABLE rafiq_fixture.emergency_sequences (
            id text PRIMARY KEY,
            invalidated_at text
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

        CREATE TABLE rafiq_fixture.session_incidents (
            id text PRIMARY KEY,
            session_id text NOT NULL,
            driver_id text NOT NULL
        );

        CREATE TABLE rafiq_fixture.clips (
            id text PRIMARY KEY,
            session_id text NOT NULL,
            driver_id text NOT NULL,
            incident_id text,
            deleted_at text,
            expires_at text
        );

        CREATE TABLE rafiq_fixture.device_keys (
            id text PRIMARY KEY,
            driver_id text NOT NULL,
            device_id text NOT NULL,
            wrapped_key text NOT NULL
        );

        CREATE TABLE rafiq_fixture.clerk_callback_receipts (
            event_id text PRIMARY KEY,
            body_sha256 text NOT NULL,
            clerk_subject text NOT NULL,
            snapshot_revision integer,
            snapshot_restricted integer
        );

        CREATE TABLE rafiq_fixture.adoption_facts (
            driver_key text PRIMARY KEY,
            signup_at text NOT NULL,
            verified_at text,
            retention_expires_at text NOT NULL,
            updated_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE rafiq_fixture.adoption_completion_facts (
            session_id text PRIMARY KEY,
            driver_key text NOT NULL,
            ended_at text NOT NULL,
            durable_synced_at text NOT NULL DEFAULT CURRENT_TIMESTAMP,
            retention_expires_at text NOT NULL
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
            created_at text NOT NULL DEFAULT CURRENT_TIMESTAMP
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

        CREATE TRIGGER rafiq_fixture.admin_audit_no_update
        BEFORE UPDATE ON rafiq_fixture.admin_audit_events
        FOR EACH ROW
        WHEN (
            current_setting('rafiq.audit_scrub', 1) IS NOT 'on'
            OR NEW.id IS NOT OLD.id
            OR NEW.actor_id IS NOT OLD.actor_id
            OR NEW.action IS NOT OLD.action
            OR NEW.outcome IS NOT OLD.outcome
            OR NEW.at IS NOT OLD.at
            OR NEW.request_id IS NOT OLD.request_id
            OR NEW.reason_code IS NOT OLD.reason_code
            OR NEW.retention_expires_at IS NOT OLD.retention_expires_at
            OR NEW.target_reference IS NOT NULL
            OR NEW.target_account_id IS NOT NULL
            OR NEW.scrubbed_at IS NULL
        )
        BEGIN
            SELECT RAISE(ABORT, 'admin_audit_events cannot be modified during retention');
        END;

        CREATE TRIGGER rafiq_fixture.admin_audit_no_early_delete
        BEFORE DELETE ON rafiq_fixture.admin_audit_events
        FOR EACH ROW
        WHEN (
            current_setting('rafiq.audit_purge', 1) IS NOT 'on'
            OR OLD.retention_expires_at > clock_timestamp()
        )
        BEGIN
            SELECT RAISE(ABORT, 'admin_audit_events cannot be deleted before 90-day retention expiry');
        END;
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
                "at", "retention_expires_at", "scrubbed_at", "signed_up_at", "effective_at", "deadline",
                "active_purged_at", "active_purge_failed_at",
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
            if "INSERT INTO rafiq_fixture.admin_principals" in sql and "DEFAULT" not in sql and "(id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                sql = re.sub(
                    r"INSERT INTO rafiq_fixture\.admin_principals\s*\(",
                    "INSERT INTO rafiq_fixture.admin_principals (id, ",
                    sql,
                ).replace("VALUES (", "VALUES (:id, ")
            if "INSERT INTO rafiq_fixture.admin_invitations" in sql and "(id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("created_at", datetime.now(timezone.utc).isoformat())
                sql = sql.replace(
                    "(token_sha256, normalized_email, perm_view_metrics, perm_account_support, perm_suspension,",
                    "(id, token_sha256, normalized_email, perm_view_metrics, perm_account_support, perm_suspension, created_at,",
                ).replace(
                    "(:digest, :email, :vm, :asup, :susp, :actor_id, :expires_at)",
                    "(:id, :digest, :email, :vm, :asup, :susp, :actor_id, :created_at, :expires_at)",
                )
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
                sql = sql.replace("(admin_id, code_sha256)", "(id, admin_id, code_sha256)").replace("(:admin_id, :digest)", "(:id, :admin_id, :digest)")
            if "INSERT INTO rafiq_fixture.admin_audit_events" in sql and "(id," not in sql:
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
            if "INSERT INTO rafiq_fixture.admin_support_messages" in sql and "(id," not in sql:
                normalized_params.setdefault("id", str(uuid4()))
                normalized_params.setdefault("now", datetime.now(timezone.utc).isoformat())
                sql = sql.replace(
                    "(actor_id, account_id, kind, idempotency_key, state, request_id)",
                    "(id, actor_id, account_id, kind, idempotency_key, state, request_id, created_at, updated_at)",
                ).replace(
                    "(:actor_id, :account_id, :kind, :idempotency_key, 'pending', :request_id)",
                    "(:id, :actor_id, :account_id, :kind, :idempotency_key, 'pending', :request_id, :now, :now)",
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
            statements = [part.strip() for part in sql.split(";") if part.strip()]
            if len(statements) > 1:
                for stmt in statements:
                    cur.execute(stmt, normalized_params)
                return _CompatResult(cur, cur.description)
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
            gucs.pop("rafiq.audit_scrub", None)
            gucs.pop("rafiq.audit_purge", None)
            return False

    class _CompatEngine:
        dialect = engine.dialect

        def begin(self):
            return _CompatTx(sqlite_conn)

        def connect(self):
            return _CompatTx(sqlite_conn)

        def dispose(self):
            pass

    compat = _CompatEngine()
    return compat, sqlite_conn


def _setup_clerk_and_app(engines, clerk_users, clerk_sessions, banned_subjects, support_messages):
    def clerk_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/v1/").lstrip("/")
        if request.method == "GET" and path.startswith("sessions/"):
            sid = path.split("/", 1)[1]
            sess = clerk_sessions.get(sid)
            if not sess:
                return httpx.Response(404, json={"error": "not_found"})
            return httpx.Response(200, json=sess)
        if request.method == "GET" and path.startswith("users/"):
            sub = path.split("/", 1)[1]
            user = clerk_users.get(sub)
            if not user:
                return httpx.Response(404, json={"error": "not_found"})
            return httpx.Response(200, json={
                **user,
                "banned": sub in banned_subjects,
                "locked": False,
            })
        if request.method == "POST" and path.startswith("users/") and path.endswith("/ban"):
            sub = path.split("/")[1]
            banned_subjects.add(sub)
            user = clerk_users.get(sub)
            if not user:
                return httpx.Response(404, json={"error": "not_found"})
            user["updated_at"] = int(time() * 1000)
            return httpx.Response(200, json={**user, "banned": True})
        if request.method == "POST" and path.startswith("users/") and path.endswith("/unban"):
            sub = path.split("/")[1]
            banned_subjects.discard(sub)
            user = clerk_users.get(sub)
            if not user:
                return httpx.Response(404, json={"error": "not_found"})
            user["updated_at"] = int(time() * 1000)
            return httpx.Response(200, json={**user, "banned": False})
        if request.method == "POST" and path == "identity_lifecycle/messages":
            support_messages.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(202, json={"state": "accepted"})
        return httpx.Response(404, json={})

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private_key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode("ascii")
    settings = AccountSettings(
        WEB, ISSUER, pem, "sk_test_audit_secret", "controlled-use-1",
        support_contact="support@example.net", local_fixture=True,
    )
    provider = httpx.Client(transport=httpx.MockTransport(clerk_handler), base_url="https://clerk.example/v1/")
    app = create_account_app(
        settings,
        engines["api_engine"],
        provider,
        admin_engines=AdminEngines(
            auth=engines["auth_engine"],
            support=engines["support_engine"],
        ),
    )

    def issue_session(
        *,
        email: str,
        subject: str | None = None,
        verified: bool = True,
        banned: bool = False,
    ):
        sub = subject or f"user_{uuid4().hex[:16]}"
        sid = f"sess_{uuid4().hex[:16]}"
        clerk_users[sub] = {
            "id": sub,
            "primary_email_address_id": "idn_1",
            "email_addresses": [
                {
                    "id": "idn_1",
                    "email_address": email,
                    "verification": {"status": "verified" if verified else "unverified"},
                }
            ],
            "updated_at": int(time() * 1000),
        }
        if banned:
            banned_subjects.add(sub)
        clerk_sessions[sid] = {"id": sid, "user_id": sub, "status": "active", "created_at": int(time() * 1000)}
        now_ts = int(time())
        token = jwt.encode(
            {"sub": sub, "sid": sid, "azp": WEB, "iss": ISSUER, "sts": "active", "iat": now_ts, "nbf": now_ts - 1, "exp": now_ts + 3600},
            private_key,
            algorithm="RS256",
        )
        return sub, sid, {"Authorization": f"Bearer {token}"}

    return app, issue_session


@pytest.fixture
def audit_env(monkeypatch):
    monkeypatch.setenv("RAFIQ_MODE", "local-fixture")
    monkeypatch.setenv("RAFIQ_ADMIN_MFA_KEY", "audit-test-mfa-encryption-key-material")
    clerk_users: dict[str, dict] = {}
    clerk_sessions: dict[str, dict] = {}
    banned_subjects: set[str] = set()
    support_messages: list[dict] = []

    if _live_postgres_configured():
        migrate_engine = engine_for("migrate")
        api_engine = engine_for("api")
        auth_engine = engine_for("admin_auth")
        support_engine = engine_for("admin_support")
        worker_engine = engine_for("worker")
        engines = {
            "using_postgres": True,
            "migrate_engine": migrate_engine,
            "api_engine": api_engine,
            "auth_engine": auth_engine,
            "support_engine": support_engine,
            "worker_engine": worker_engine,
        }
        with migrate_engine.begin() as conn:
            conn.execute(text("""
                TRUNCATE rafiq_fixture.admin_support_lifecycle_ops,
                         rafiq_fixture.admin_support_messages,
                         rafiq_fixture.admin_rate_limits,
                         rafiq_fixture.admin_recovery_codes,
                         rafiq_fixture.admin_session_mfa,
                         rafiq_fixture.admin_mfa_enrollments,
                         rafiq_fixture.admin_invitations,
                         rafiq_fixture.admin_principals,
                         rafiq_fixture.driver_identity_lifecycle,
                         rafiq_fixture.lifecycle_events,
                         rafiq_fixture.driver_accounts
                CASCADE
            """))
            conn.execute(text("UPDATE rafiq_fixture.lifecycle_recovery SET closed = false, replayed_through = 0 WHERE singleton"))
            conn.execute(text("""
                INSERT INTO rafiq_fixture.controlled_use_publication
                    (version, conditions, published_at, published_by)
                VALUES
                    ('controlled-use-1', 'Approved controlled use conditions', now(), 'test-seed')
                ON CONFLICT (version) DO NOTHING
            """))
    else:
        compat, raw_conn = _create_sqlite_audit_engine()
        engines = {
            "using_postgres": False,
            "migrate_engine": compat,
            "api_engine": compat,
            "auth_engine": compat,
            "support_engine": compat,
            "worker_engine": compat,
            "raw_conn": raw_conn,
        }

    app, issue_session = _setup_clerk_and_app(engines, clerk_users, clerk_sessions, banned_subjects, support_messages)
    with TestClient(app) as client:
        yield {
            **engines,
            "client": client,
            "issue_session": issue_session,
            "support_messages": support_messages,
            "banned_subjects": banned_subjects,
        }

    if engines["using_postgres"]:
        for key in ("migrate_engine", "api_engine", "auth_engine", "support_engine", "worker_engine"):
            engines[key].dispose()
    else:
        engines["raw_conn"].close()


def _enroll_admin(client: TestClient, headers: dict[str, str], step_offset: int = 0) -> tuple[str, list[str]]:
    start = client.post(f"{ADMIN}/mfa/enrollment", headers=headers)
    assert start.status_code == 201
    uri = start.json()["setupUri"]
    secret = uri.split("secret=")[1].split("&")[0]
    step = int(datetime.now(timezone.utc).timestamp()) // 30 + step_offset
    code = _hotp_code(secret, step)
    ver = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=headers,
        json={"enrollmentId": start.json()["enrollmentId"], "code": code},
    )
    assert ver.status_code == 200
    return secret, ver.json()["codes"]


def _bootstrap_active_owner(env, *, email: str = "owner@example.net"):
    sub, sid, headers = env["issue_session"](email=email)
    owner_id = bootstrap_first_owner(env["migrate_engine"], clerk_subject=sub, email=email)
    secret, codes = _enroll_admin(env["client"], headers, step_offset=-1)
    return owner_id, sub, sid, headers, secret, codes


def _invite_and_enroll_staff(env, owner_headers: dict[str, str], *, email: str, permissions: list[str]):
    inv = env["client"].post(
        f"{ADMIN}/invitations",
        headers=owner_headers,
        json={"registeredEmail": email, "permissions": permissions},
    )
    assert inv.status_code == 201
    token = inv.json()["invitationPath"].rsplit("/", 1)[1]
    sub, sid, headers = env["issue_session"](email=email)
    red = env["client"].post(f"{ADMIN}/invitations/redemption", headers=headers, json={"invitationToken": token})
    assert red.status_code == 200
    staff_id = UUID(red.json()["adminId"])
    secret, codes = _enroll_admin(env["client"], headers, step_offset=-1)
    return staff_id, sub, sid, headers, secret, codes


def _seed_driver(env, *, email: str, verified: bool = True):
    sub, _, driver_headers = env["issue_session"](email=email, verified=verified)
    with env["migrate_engine"].begin() as conn:
        driver_id = uuid4()
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.driver_accounts
                    (id, clerk_subject, registered_email, email_verified, accepted_version, created_at)
                VALUES (:id, :sub, :email, :verified, 'controlled-use-1', :created_at)
            """),
            {
                "id": driver_id,
                "sub": sub,
                "email": email,
                "verified": verified,
                "created_at": datetime.now(timezone.utc) - timedelta(days=2),
            },
        )
    return driver_id, sub, driver_headers


def test_migration_0034_immutability_triggers_and_least_privilege_roles(audit_env):
    assert ADMIN_AUDIT_SCHEMA_REVISION == "0034_admin_audit"
    assert ADMIN_AUDIT_SCHEMA_REVISION in ADMIN_AUDIT_SCHEMA_REVISIONS
    assert ADMIN_AUDIT_SCHEMA_REVISION in ADMIN_LIFECYCLE_SCHEMA_REVISIONS
    assert ADMIN_AUDIT_SCHEMA_REVISION in ADMIN_SCHEMA_REVISIONS
    assert ADMIN_AUDIT_SCHEMA_REVISION in FIXTURE_SCHEMA_REVISIONS
    assert database_role("local-fixture", "admin_auth") == "rafiq_admin_auth"

    if MIGRATION_FILE.exists():
        sql = MIGRATION_FILE.read_text(encoding="utf-8")
        assert "BEFORE TRUNCATE ON rafiq_fixture.admin_audit_events" in sql
        assert "m09_scrub_deleted_driver_audit" in sql
        assert "m09_purge_expired_admin_audit" in sql
        assert "GRANT EXECUTE ON FUNCTION rafiq_fixture.m09_scrub_deleted_driver_audit(uuid) TO rafiq_api" in sql
        assert "GRANT EXECUTE ON FUNCTION rafiq_fixture.m09_purge_expired_admin_audit(integer) TO rafiq_worker" in sql

    owner_id, _, _, _, _, _ = _bootstrap_active_owner(audit_env)

    with audit_env["auth_engine"].connect() as conn:
        event_id = conn.execute(
            text("SELECT id FROM rafiq_fixture.admin_audit_events WHERE actor_id = :aid LIMIT 1"),
            {"aid": owner_id},
        ).scalar_one()

    # Immutability: direct UPDATE (without scrub GUC) and early DELETE (before 90d) are rejected.
    with pytest.raises((IntegrityError, SQLAlchemyError, sqlite3.IntegrityError)):
        with audit_env["migrate_engine"].begin() as conn:
            conn.execute(
                text("UPDATE rafiq_fixture.admin_audit_events SET outcome = 'failed' WHERE id = :id"),
                {"id": event_id},
            )

    with pytest.raises((IntegrityError, SQLAlchemyError, sqlite3.IntegrityError)):
        with audit_env["migrate_engine"].begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.audit_scrub', 'on', true)"))
            conn.execute(
                text("UPDATE rafiq_fixture.admin_audit_events SET action = 'admin_access_denied' WHERE id = :id"),
                {"id": event_id},
            )

    with pytest.raises((IntegrityError, SQLAlchemyError, sqlite3.IntegrityError)):
        with audit_env["migrate_engine"].begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.audit_purge', 'on', true)"))
            conn.execute(
                text("DELETE FROM rafiq_fixture.admin_audit_events WHERE id = :id"),
                {"id": event_id},
            )

    if audit_env["using_postgres"]:
        with audit_env["migrate_engine"].connect() as conn:
            triggers = set(
                conn.execute(
                    text("""
                        SELECT t.tgname FROM pg_trigger t
                        JOIN pg_class c ON c.oid = t.tgrelid
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = 'rafiq_fixture'
                          AND c.relname IN ('admin_audit_events', 'lifecycle_events')
                    """)
                ).scalars().all()
            )
            assert "admin_audit_immutability" in triggers
            assert "admin_audit_no_truncate" in triggers
            assert "audit_scrub_on_account_deletion" in triggers

        with pytest.raises(SQLAlchemyError):
            with audit_env["migrate_engine"].begin() as conn:
                conn.execute(text("TRUNCATE rafiq_fixture.admin_audit_events"))

        with pytest.raises(ProgrammingError):
            with audit_env["auth_engine"].connect() as conn:
                conn.execute(text("SELECT target_account_id FROM rafiq_fixture.admin_audit_events LIMIT 1"))

        with pytest.raises(ProgrammingError):
            with audit_env["auth_engine"].begin() as conn:
                conn.execute(text("DELETE FROM rafiq_fixture.admin_audit_events"))

        with pytest.raises(ProgrammingError):
            with audit_env["api_engine"].connect() as conn:
                conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_audit_events"))

        with pytest.raises(ProgrammingError):
            with audit_env["worker_engine"].connect() as conn:
                conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_audit_events"))


def test_full_audit_emission_owner_only_and_strict_privacy_hygiene(audit_env, caplog):
    caplog.set_level(logging.DEBUG)
    client = audit_env["client"]
    owner_id, owner_sub, _, owner_headers, _, owner_codes = _bootstrap_active_owner(audit_env)

    # Non-owner Staff with ALL THREE grants (viewMetrics, accountSupport, suspension)
    staff_id, _, _, staff_headers, staff_secret, _ = _invite_and_enroll_staff(
        audit_env,
        owner_headers,
        email="full-staff@example.net",
        permissions=["viewMetrics", "accountSupport", "suspension"],
    )

    # Non-Owner Staff is strictly 403 on listAdminAudit and getAdminAuditOptions and generates denied audit
    for path in (f"{ADMIN}/audit", f"{ADMIN}/audit/options"):
        denied = client.get(path, headers=staff_headers)
        assert denied.status_code == 403
        assert denied.headers["cache-control"] == "private, no-store"
        assert denied.json()["code"] == "owner_required"

    # Duplicate invite -> 409 audited
    dup_invite = client.post(
        f"{ADMIN}/invitations",
        headers=owner_headers,
        json={"registeredEmail": "full-staff@example.net", "permissions": ["viewMetrics"]},
    )
    assert dup_invite.status_code == 409

    # Staff MFA reset (self fail + success on staff) & access conflict fail
    assert client.post(f"{ADMIN}/staff/{owner_id}/mfa/reset", headers=owner_headers).status_code == 409
    assert client.put(
        f"{ADMIN}/staff/{staff_id}/access",
        headers=owner_headers,
        json={"role": "staff", "permissions": ["accountSupport"], "enabled": True, "expectedVersion": 999},
    ).status_code == 409

    # Driver lookup (matched + unmatched email miss) & support message & suspend/reinstate
    driver_id, _, _ = _seed_driver(audit_env, email="driver-audit@example.net", verified=True)
    unmatched_email = "never-stored-unmatched-lookup@example.net"
    miss = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=staff_headers,
        json={"registeredEmail": unmatched_email},
    )
    assert miss.status_code == 404

    hit = client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=staff_headers,
        json={"registeredEmail": "driver-audit@example.net"},
    )
    assert hit.status_code == 200

    msg = client.post(
        f"{ADMIN}/support/accounts/{driver_id}/messages",
        headers={**staff_headers, "Idempotency-Key": str(uuid4())},
        json={"kind": "recovery"},
    )
    assert msg.status_code == 202

    # Fresh MFA for staff to suspend & reinstate
    step_now = int(datetime.now(timezone.utc).timestamp()) // 30
    assert client.post(
        f"{ADMIN}/mfa/verification",
        headers=staff_headers,
        json={"code": _hotp_code(staff_secret, step_now)},
    ).status_code == 204

    bad_reason = client.put(
        f"{ADMIN}/support/accounts/{driver_id}/status",
        headers={**staff_headers, "Idempotency-Key": str(uuid4())},
        json={"action": "suspend", "reasonCode": "free-text-private-reason-should-not-leak"},
    )
    assert bad_reason.status_code == 422

    susp = client.put(
        f"{ADMIN}/support/accounts/{driver_id}/status",
        headers={**staff_headers, "Idempotency-Key": str(uuid4())},
        json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
    )
    assert susp.status_code == 200

    # Owner reads A09 audit & options
    resp = client.get(f"{ADMIN}/audit?limit=100", headers=owner_headers)
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "private, no-store"
    body = resp.json()
    items = body["items"]
    assert len(items) >= 10

    expected_keys = {"actorId", "action", "outcome", "at", "requestId", "targetReference", "reasonCode"}
    for item in items:
        assert set(item.keys()) == expected_keys
        assert item["action"] in AUDIT_ACTIONS

    # Verify expected emitted events exist
    assert any(i["action"] == "admin_bootstrap_owner" and i["outcome"] == "succeeded" for i in items)
    assert any(i["action"] == "admin_invite_create" and i["outcome"] == "failed" and i["reasonCode"] == "admin_already_exists" for i in items)
    assert any(i["action"] == "admin_audit_read" and i["outcome"] == "denied" and i["actorId"] == str(staff_id) for i in items)
    assert any(
        i["action"] == "admin_support_lookup"
        and i["outcome"] == "failed"
        and i["targetReference"] is None
        and i["reasonCode"] == "not_found"
        for i in items
    )
    assert any(
        i["action"] == "admin_support_suspend"
        and i["outcome"] == "succeeded"
        and i["targetReference"] == f"account:{driver_id}"
        and i["reasonCode"] == "controlledUseEligibility"
        for i in items
    )

    # Privacy hygiene: no emails, codes, secrets, tokens, or free-text reason anywhere in audit or logs
    options_resp = client.get(f"{ADMIN}/audit/options", headers=owner_headers)
    assert options_resp.status_code == 200
    assert options_resp.headers["cache-control"] == "private, no-store"
    raw_dump = resp.text + options_resp.text + caplog.text
    for forbidden in (
        unmatched_email,
        "driver-audit@example.net",
        "owner@example.net",
        "full-staff@example.net",
        staff_secret,
        "free-text-private-reason-should-not-leak",
        *owner_codes,
    ):
        assert forbidden.lower() not in raw_dump.lower()


def test_list_admin_audit_filtering_clamping_equal_timestamp_cursors_and_expired_cursors(audit_env):
    client = audit_env["client"]
    owner1_id, _, _, owner1_headers, _, _ = _bootstrap_active_owner(audit_env, email="owner1@example.net")
    owner2_id, _, _, owner2_headers, _, _ = _invite_and_enroll_staff(
        audit_env, owner1_headers, email="owner2@example.net", permissions=["viewMetrics", "accountSupport", "suspension"]
    )
    assert client.put(
        f"{ADMIN}/staff/{owner2_id}/access",
        headers=owner1_headers,
        json={"role": "owner", "permissions": ["viewMetrics", "accountSupport", "suspension"], "enabled": True},
    ).status_code == 200
    revoked_staff_id, _, _, _, _, _ = _invite_and_enroll_staff(
        audit_env, owner1_headers, email="revoked-hist@example.net", permissions=["accountSupport"]
    )
    assert client.put(
        f"{ADMIN}/staff/{revoked_staff_id}/access",
        headers=owner1_headers,
        json={"role": "staff", "permissions": [], "enabled": False},
    ).status_code == 200

    now = datetime.now(timezone.utc)
    same_ts = (now - timedelta(hours=2)).replace(microsecond=0)
    equal_ids = sorted(
        [
            UUID("11111111-1111-4111-8111-000000000001"),
            UUID("11111111-1111-4111-8111-000000000002"),
            UUID("11111111-1111-4111-8111-000000000003"),
            UUID("11111111-1111-4111-8111-000000000004"),
            UUID("11111111-1111-4111-8111-000000000005"),
        ],
        reverse=True,
    )
    expired_ts = now - timedelta(days=95)
    near_edge_ts = now - timedelta(days=89)

    with audit_env["migrate_engine"].begin() as conn:
        for idx, eid in enumerate(equal_ids):
            conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_audit_events
                        (id, actor_id, action, outcome, at, request_id, target_reference, reason_code, retention_expires_at)
                    VALUES
                        (:id, :actor_id, 'admin_support_lookup', 'succeeded', :at, :req, :tref, NULL, :exp)
                """),
                {
                    "id": eid,
                    "actor_id": revoked_staff_id,
                    "at": same_ts,
                    "req": f"req-eq-{idx}",
                    "tref": f"account:{UUID(int=100 + idx)}",
                    "exp": same_ts + timedelta(days=AUDIT_RETENTION_DAYS),
                },
            )
        # Expired (>90d) row
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_audit_events
                    (id, actor_id, action, outcome, at, request_id, target_reference, reason_code, retention_expires_at)
                VALUES
                    (:id, :actor_id, 'admin_support_lookup', 'failed', :at, 'req-expired-95d', NULL, 'not_found', :exp)
            """),
            {
                "id": uuid4(),
                "actor_id": revoked_staff_id,
                "at": expired_ts,
                "exp": expired_ts + timedelta(days=AUDIT_RETENTION_DAYS),
            },
        )
        # Retained near-90d edge row
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_audit_events
                    (id, actor_id, action, outcome, at, request_id, target_reference, reason_code, retention_expires_at)
                VALUES
                    (:id, :actor_id, 'admin_support_lookup', 'failed', :at, 'req-retained-89d', NULL, 'not_found', :exp)
            """),
            {
                "id": uuid4(),
                "actor_id": revoked_staff_id,
                "at": near_edge_ts,
                "exp": near_edge_ts + timedelta(days=AUDIT_RETENTION_DAYS),
            },
        )

    # Options include revoked historical staff by opaque ID without email
    options = client.get(f"{ADMIN}/audit/options", headers=owner1_headers).json()
    revoked_opt = next((a for a in options["actors"] if a["actorId"] == str(revoked_staff_id)), None)
    assert revoked_opt is not None
    assert revoked_opt["state"] == "revoked"
    assert set(revoked_opt.keys()) == {"actorId", "role", "state"}

    # Equal-timestamp pagination across limit=2 pages with combined filter
    p1 = client.get(
        f"{ADMIN}/audit",
        headers=owner1_headers,
        params={
            "actorId": str(revoked_staff_id),
            "action": "admin_support_lookup",
            "outcome": "succeeded",
            "limit": 2,
        },
    )
    assert p1.status_code == 200
    assert len(p1.json()["items"]) == 2
    assert p1.json()["nextCursor"] is not None

    p2 = client.get(
        f"{ADMIN}/audit",
        headers=owner1_headers,
        params={
            "actorId": str(revoked_staff_id),
            "action": "admin_support_lookup",
            "outcome": "succeeded",
            "limit": 2,
            "cursor": p1.json()["nextCursor"],
        },
    )
    assert p2.status_code == 200
    assert len(p2.json()["items"]) == 2
    assert p2.json()["nextCursor"] is not None

    p3 = client.get(
        f"{ADMIN}/audit",
        headers=owner1_headers,
        params={
            "actorId": str(revoked_staff_id),
            "action": "admin_support_lookup",
            "outcome": "succeeded",
            "limit": 2,
            "cursor": p2.json()["nextCursor"],
        },
    )
    assert p3.status_code == 200
    assert len(p3.json()["items"]) == 1
    assert p3.json()["nextCursor"] is None

    collected_reqs = [item["requestId"] for item in p1.json()["items"] + p2.json()["items"] + p3.json()["items"]]
    assert collected_reqs == [f"req-eq-{idx}" for idx in range(5)]

    # Caller-bound & filter-bound cursor rejection (422)
    other_caller = client.get(
        f"{ADMIN}/audit",
        headers=owner2_headers,
        params={
            "actorId": str(revoked_staff_id),
            "action": "admin_support_lookup",
            "outcome": "succeeded",
            "limit": 2,
            "cursor": p1.json()["nextCursor"],
        },
    )
    assert other_caller.status_code == 422
    assert other_caller.json()["code"] == "invalid_audit_cursor"

    changed_filter = client.get(
        f"{ADMIN}/audit",
        headers=owner1_headers,
        params={
            "actorId": str(revoked_staff_id),
            "action": "admin_support_lookup",
            "outcome": "failed",
            "limit": 2,
            "cursor": p1.json()["nextCursor"],
        },
    )
    assert changed_filter.status_code == 422
    assert changed_filter.json()["code"] == "invalid_audit_cursor"

    # Clamping: from older than 90 days still excludes 95-day expired row and includes 89-day row
    clamped = client.get(
        f"{ADMIN}/audit",
        headers=owner1_headers,
        params={
            "actorId": str(revoked_staff_id),
            "action": "admin_support_lookup",
            "outcome": "failed",
            "from": (now - timedelta(days=120)).isoformat().replace("+00:00", "Z"),
            "before": now.isoformat().replace("+00:00", "Z"),
        },
    )
    assert clamped.status_code == 200
    clamped_reqs = [item["requestId"] for item in clamped.json()["items"]]
    assert "req-retained-89d" in clamped_reqs
    assert "req-expired-95d" not in clamped_reqs

    # Validation failures: unrecognized action & inverted range
    assert client.get(f"{ADMIN}/audit", headers=owner1_headers, params={"action": "unknown_action"}).status_code == 422
    assert client.get(
        f"{ADMIN}/audit",
        headers=owner1_headers,
        params={
            "from": now.isoformat().replace("+00:00", "Z"),
            "before": (now - timedelta(hours=1)).isoformat().replace("+00:00", "Z"),
        },
    ).status_code == 422

    # Expired cursor (timestamp older than 90 days) returns safe empty page without leaking expired rows
    import base64
    from hashlib import sha256

    scope = sha256(repr((str(owner1_id), None, None, None, None, None)).encode("utf-8")).hexdigest()
    old_cursor_payload = json.dumps(
        {"scope": scope, "at": expired_ts.isoformat(), "id": str(uuid4())},
        separators=(",", ":"),
    ).encode("utf-8")
    expired_cursor = base64.urlsafe_b64encode(old_cursor_payload).decode("ascii").rstrip("=")
    expired_page = client.get(f"{ADMIN}/audit", headers=owner1_headers, params={"cursor": expired_cursor})
    assert expired_page.status_code == 200
    assert expired_page.json() == {"items": [], "nextCursor": None}


def test_deleted_driver_linked_identifier_scrub_and_90_day_purge_and_restore_replay(audit_env):
    client = audit_env["client"]
    owner_id, _, _, owner_headers, _, _ = _bootstrap_active_owner(audit_env)

    driver_a_id, driver_a_sub, driver_a_headers = _seed_driver(audit_env, email="driver-a@example.net")
    driver_b_id, _, _ = _seed_driver(audit_env, email="driver-b@example.net")

    # Owner looks up and sends support messages to both drivers
    assert client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=owner_headers,
        json={"accountId": str(driver_a_id)},
    ).status_code == 200
    assert client.post(
        f"{ADMIN}/support/accounts/lookup",
        headers=owner_headers,
        json={"accountId": str(driver_b_id)},
    ).status_code == 200

    # Driver A deletes their own account -> scrubs Driver A's linked identifier from audit while preserving audit rows
    del_resp = client.delete(f"{ACCOUNT}", headers=driver_a_headers)
    assert del_resp.status_code == 202

    rows = client.get(f"{ADMIN}/audit?action=admin_support_lookup&actorId={owner_id}", headers=owner_headers).json()["items"]
    assert not any(r["targetReference"] == f"account:{driver_a_id}" for r in rows)
    assert any(r["targetReference"] == f"account:{driver_b_id}" for r in rows)

    with audit_env["auth_engine"].connect() as conn:
        scrubbed_rows = conn.execute(
            text("SELECT target_reference, scrubbed_at FROM rafiq_fixture.admin_audit_events WHERE action = 'admin_support_lookup' AND actor_id = :aid"),
            {"aid": owner_id},
        ).mappings().all()
    assert any(r["target_reference"] is None and r["scrubbed_at"] is not None for r in scrubbed_rows)

    # Restore replay re-applies Driver A scrub if an earlier pre-deletion audit row is restored
    with audit_env["migrate_engine"].begin() as conn:
        restored_event_id = uuid4()
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_audit_events
                    (id, actor_id, action, outcome, at, request_id, target_reference, target_account_id, reason_code, retention_expires_at)
                VALUES
                    (:id, :actor_id, 'admin_support_suspend', 'succeeded', :at, 'req-restored-snapshot', :tref, :taid, 'controlledUseEligibility', :exp)
            """),
            {
                "id": restored_event_id,
                "actor_id": uuid4(),
                "at": datetime.now(timezone.utc) - timedelta(days=1),
                "tref": f"account:{driver_a_id}",
                "taid": driver_a_id,
                "exp": datetime.now(timezone.utc) + timedelta(days=89),
            },
        )
    begin_recovery(audit_env["migrate_engine"])
    while replay_batch(audit_env["migrate_engine"], limit=50):
        pass
    reopen_reads(audit_env["migrate_engine"])

    with audit_env["auth_engine"].connect() as conn:
        re_scrubbed = conn.execute(
            text("SELECT target_reference, scrubbed_at FROM rafiq_fixture.admin_audit_events WHERE id = :id"),
            {"id": restored_event_id},
        ).mappings().one()
    assert re_scrubbed["target_reference"] is None
    assert re_scrubbed["scrubbed_at"] is not None

    # 90-day expiry purge deletes only rows past retention_expires_at
    old_at = datetime.now(timezone.utc) - timedelta(days=91)
    with audit_env["migrate_engine"].begin() as conn:
        expired_id = uuid4()
        conn.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_audit_events
                    (id, actor_id, action, outcome, at, request_id, target_reference, reason_code, retention_expires_at)
                VALUES
                    (:id, :actor_id, 'admin_mfa_verify', 'succeeded', :at, 'req-purge-old', NULL, NULL, :exp)
            """),
            {
                "id": expired_id,
                "actor_id": uuid4(),
                "at": old_at,
                "exp": old_at + timedelta(days=AUDIT_RETENTION_DAYS),
            },
        )

    with audit_env["worker_engine"].begin() as conn:
        purged = purge_expired_admin_audit(conn, limit=100)
    assert purged >= 1

    with audit_env["auth_engine"].connect() as conn:
        remaining_old = conn.execute(
            text("SELECT id FROM rafiq_fixture.admin_audit_events WHERE id = :id"),
            {"id": expired_id},
        ).scalar_one_or_none()
        remaining_new = conn.execute(
            text("SELECT count(*) FROM rafiq_fixture.admin_audit_events")
        ).scalar_one()
    assert remaining_old is None
    assert remaining_new >= 1
