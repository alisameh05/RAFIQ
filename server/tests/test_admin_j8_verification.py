"""Phase 8 J8 verification: HTTP & PostgreSQL isolation, FR-22 metrics boundaries, and operator CLI drills."""

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

import jwt
import pytest
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError

from fixture import mcp_recovery_operator as mcp_recovery
from fixture.admin_auth import _hotp_code
from fixture.admin_metrics import record_emergency_delivery_event
from fixture.admin_operator import bootstrap_first_owner
from fixture.adoption import (
    AdoptionRequest,
    purge_expired_adoption_facts,
    record_adoption_session_completion,
    record_adoption_signup,
    record_adoption_verification,
    resolve_adoption_from_db,
    scrub_adoption_driver,
)
from fixture.database import engine_for
from fixture.lifecycle_operator import begin_recovery, reopen_reads, replay_batch
from fixture.mcp_local import create_app as create_mcp_app
from test_accounts import ACCOUNT, accounts, published_conditions  # noqa: F401
from test_clips import CLIPS, admitted_session, clip_registration, enable_recording, padded_webm, register_incident
from test_sessions import SESSIONS, admitted_driver, start_body
from test_sync import DEVICE_KEYS, registration

UTC = timezone.utc
ADMIN = "/api/v1/admin"
SERVER_ROOT = Path(__file__).resolve().parents[1]

PRIVATE_DRIVER_TABLES = (
    "driver_accounts",
    "driver_identity_lifecycle",
    "workspace_links",
    "sessions",
    "device_keys",
    "session_items",
    "session_dataset_rows",
    "sync_receipts",
    "analytics_results",
    "session_incidents",
    "clips",
    "emergency_contacts",
    "emergency_admissions",
    "emergency_sequences",
    "emergency_confirmations",
    "emergency_attempts",
    "session_analysis_jobs",
    "paired_study_jobs",
    "overview_jobs",
    "what_if_runs",
    "chat_connections",
    "chat_link_states",
    "mcp_clients",
    "mcp_oauth_requests",
    "mcp_grants",
    "mcp_tokens",
    "mcp_report_jobs",
    "mcp_report_submissions",
    "mcp_report_snapshots",
    "mcp_report_exports",
    "mcp_report_export_requests",
)


def _require_postgres_admin():
    required = (
        "RAFIQ_MIGRATE_DATABASE_URL",
        "RAFIQ_API_DATABASE_URL",
        "RAFIQ_ADMIN_AUTH_DATABASE_URL",
        "RAFIQ_ADMIN_SUPPORT_DATABASE_URL",
        "RAFIQ_ADMIN_METRICS_DATABASE_URL",
    )
    if os.environ.get("RAFIQ_MODE") != "local-fixture" or any(not os.environ.get(name) for name in required):
        pytest.skip("Requires live multi-role PostgreSQL fixture environment")


def _clean_admin_tables(migrate_engine) -> None:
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
                     rafiq_fixture.admin_health_series,
                     rafiq_fixture.admin_health_signals,
                     rafiq_fixture.admin_emergency_delivery_events,
                     rafiq_fixture.admin_emergency_callback_dedup,
                     rafiq_fixture.admin_emergency_channel_state,
                     rafiq_fixture.admin_release_gates,
                     rafiq_fixture.adoption_completion_facts,
                     rafiq_fixture.adoption_facts,
                     rafiq_fixture.adoption_published_buckets,
                     rafiq_fixture.adoption_jobs,
                     rafiq_fixture.adoption_publication_revisions,
                     rafiq_fixture.driver_identity_lifecycle,
                     rafiq_fixture.lifecycle_events,
                     rafiq_fixture.driver_accounts
            CASCADE
        """))
        conn.execute(text("SELECT set_config('rafiq.audit_purge', 'on', true)"))
        conn.execute(text("UPDATE rafiq_fixture.lifecycle_recovery SET closed = false, replayed_through = 0 WHERE singleton"))


def _enroll_totp(client, headers: dict[str, str]) -> tuple[str, list[str]]:
    start = client.post(f"{ADMIN}/mfa/enrollment", headers=headers)
    assert start.status_code == 201, start.text
    uri = start.json()["setupUri"]
    secret = uri.split("secret=")[1].split("&")[0]
    step = int(datetime.now(UTC).timestamp()) // 30 - 1
    code = _hotp_code(secret, step)
    verify = client.post(
        f"{ADMIN}/mfa/enrollment/verification",
        headers=headers,
        json={"enrollmentId": start.json()["enrollmentId"], "code": code},
    )
    assert verify.status_code == 200, verify.text
    return secret, verify.json()["codes"]


def test_j8_negative_isolation_http_and_postgres_roles(accounts, published_conditions, tmp_path):
    _require_postgres_admin()
    client, session, _ = accounts
    migrate_engine = engine_for("migrate")
    auth_engine = engine_for("admin_auth")
    support_engine = engine_for("admin_support")
    metrics_engine = engine_for("admin_metrics")
    try:
        _clean_admin_tables(migrate_engine)

        # 1. Provision Owner Rana and two drivers (Nour and Driver B)
        rana_sub, rana_headers = session(email="rana.iso@example.net")
        rana_id = bootstrap_first_owner(migrate_engine, clerk_subject=rana_sub, email="rana.iso@example.net")
        rana_secret, _ = _enroll_totp(client, rana_headers)

        nour_headers, nour_owner = admitted_driver(
            client, lambda: session(email="nour.iso@example.net")
        )
        driver_b_headers, _ = admitted_driver(
            client, lambda: session(email="other.iso@example.net")
        )

        # Seed Nour's private data: session, device key, clip, emergency contact + precise location
        consent = enable_recording(client, nour_headers, behaviors=["drowsiness"])
        nour_sid = admitted_session(client, nour_headers, consent=consent["revision"])
        inc_id = str(uuid4())
        register_incident(client, nour_headers, nour_sid, inc_id)
        clip_id = str(uuid4())
        assert client.put(
            f"{CLIPS}/{clip_id}",
            headers=nour_headers,
            json=clip_registration(inc_id, consent["revision"]),
        ).status_code == 201
        assert client.put(
            f"{CLIPS}/{clip_id}/content",
            headers={**nour_headers, "Content-Type": "video/webm"},
            content=padded_webm(),
        ).status_code == 200
        assert client.put(
            f"/api/v1/emergency/contacts/{uuid4()}",
            headers=nour_headers,
            json={"name": "Private Contact", "email": "private.contact@example.net"},
        ).status_code == 201
        assert client.put(
            "/api/v1/emergency/location-consent",
            headers=nour_headers,
            json={"sharePreciseLocation": True},
        ).status_code == 200

        # Seed a release gate to verify read-only enforcement
        with migrate_engine.begin() as conn:
            conn.execute(text("""
                INSERT INTO rafiq_fixture.admin_release_gates (gate_id, display_order, status)
                VALUES ('public-launch', 1, 'pending')
            """))

        # 2. PostgreSQL role-level isolation: admin roles have zero direct access to private driver tables
        # and cannot mutate release gates or operational telemetry.
        for role_name, eng in (
            ("rafiq_admin_auth", auth_engine),
            ("rafiq_admin_support", support_engine),
            ("rafiq_admin_metrics", metrics_engine),
        ):
            for tbl in PRIVATE_DRIVER_TABLES:
                with eng.connect() as conn:
                    with pytest.raises(ProgrammingError, match="permission denied"):
                        conn.execute(text(f"SELECT count(*) FROM rafiq_fixture.{tbl}"))

            with eng.connect() as conn:
                with pytest.raises(ProgrammingError, match="permission denied|read-only"):
                    conn.execute(text(
                        "UPDATE rafiq_fixture.admin_release_gates SET status = 'passed' WHERE gate_id = 'public-launch'"
                    ))
            with eng.connect() as conn:
                with pytest.raises(ProgrammingError, match="permission denied|read-only"):
                    conn.execute(text(
                        "INSERT INTO rafiq_fixture.admin_release_gates (gate_id, display_order, status) "
                        "VALUES ('rogue-gate', 99, 'passed')"
                    ))
            with eng.connect() as conn:
                with pytest.raises(ProgrammingError, match="permission denied|read-only"):
                    conn.execute(text("DELETE FROM rafiq_fixture.admin_health_signals"))

        # rafiq_admin_support cannot read admin audit or admin principals
        for forbidden_admin_tbl in ("admin_audit_events", "admin_principals", "admin_invitations"):
            with support_engine.connect() as conn:
                with pytest.raises(ProgrammingError, match="permission denied"):
                    conn.execute(text(f"SELECT count(*) FROM rafiq_fixture.{forbidden_admin_tbl}"))

        # 3. HTTP-level isolation for Owner Rana (full admin grants)
        # Owner cannot access driver sessions, observations, clips, emergency contacts, precise locations, or chat
        for method, path, payload in (
            ("GET", "/api/v1/sessions", None),
            ("GET", f"{SESSIONS}/{nour_sid}", None),
            ("GET", f"{SESSIONS}/{nour_sid}/sync", None),
            ("PUT", f"{SESSIONS}/{nour_sid}/sync", {"keyId": str(uuid4()), "items": []}),
            ("GET", f"{SESSIONS}/{nour_sid}/analytics", None),
            ("GET", "/api/v1/clips", None),
            ("GET", f"{CLIPS}/{clip_id}", None),
            ("GET", f"{CLIPS}/{clip_id}/content", None),
            ("GET", "/api/v1/emergency/settings", None),
            ("PUT", f"/api/v1/emergency/contacts/{uuid4()}", {"name": "Blocked", "email": "blocked@example.net"}),
            ("PUT", "/api/v1/emergency/location-consent", {"sharePreciseLocation": True}),
            ("GET", "/api/v1/connections/chat", None),
        ):
            resp = client.request(method, path, headers=rana_headers, json=payload)
            assert resp.status_code == 403, f"Owner unexpectedly accessed {method} {path}: {resp.status_code}"
            assert resp.json()["code"] == "controlled_use_required"
            assert "private.contact@example.net" not in resp.text

        # Owner cannot impersonate via Clerk `act` claim
        act_token = jwt.encode(
            {
                "iss": "https://identity.example",
                "azp": "https://entry.example",
                "sub": rana_sub,
                "sid": "sess_rana_act",
                "act": {"sub": "user_impersonated"},
                "iat": 1,
                "exp": 9999999999,
            },
            "ignored",
            algorithm="HS256",
        )
        assert client.get(ACCOUNT, headers={"Authorization": f"Bearer {act_token}"}).status_code == 401
        assert client.get(f"{ADMIN}/entry", headers={"Authorization": f"Bearer {act_token}"}).status_code == 401

        # Owner cannot issue MCP grants or read/author MCP reports
        mcp_app = create_mcp_app("http://127.0.0.1:8765", tmp_path / "iso_mcp.sqlite3")
        from fastapi.testclient import TestClient as McpClient
        with McpClient(mcp_app, base_url="http://127.0.0.1:8765") as mcp:
            assert mcp.post(
                "/mcp",
                headers={
                    **rana_headers,
                    "Mcp-Protocol-Version": "2026-07-28",
                    "Mcp-Method": "tools/list",
                    "Accept": "application/json, text/event-stream",
                },
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/list",
                    "params": {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}},
                },
            ).status_code == 401
            assert mcp.get("/api/v1/reports", headers=rana_headers).status_code == 401
            assert mcp.get("/api/v1/connections/mcp", headers=rana_headers).status_code == 401
            oauth_auth = mcp.get(
                "/oauth/authorize",
                params={
                    "client_id": "https://reference-client.example/metadata.json",
                    "redirect_uri": "http://127.0.0.1:8766/callback",
                    "response_type": "code",
                    "state": "iso-state",
                    "code_challenge_method": "S256",
                    "code_challenge": "A" * 43,
                    "resource": "http://127.0.0.1:8765/mcp",
                    "scope": "driving:read",
                },
                headers=rana_headers,
                follow_redirects=False,
            )
            assert oauth_auth.status_code == 200
            assert 'action="/sign-in"' in oauth_auth.text
            assert "code=" not in oauth_auth.text
            assert mcp.post(
                "/oauth/token",
                data={"grant_type": "authorization_code", "code": "invalid", "client_id": "https://reference-client.example/metadata.json", "redirect_uri": "http://127.0.0.1:8766/callback", "resource": "http://127.0.0.1:8765/mcp", "code_verifier": "x" * 43},
            ).status_code == 400

        # Owner cannot delete driver accounts or mutate release gates via admin API
        step_code = _hotp_code(rana_secret, int(datetime.now(UTC).timestamp()) // 30)
        assert client.post(f"{ADMIN}/mfa/verification", headers=rana_headers, json={"code": step_code}).status_code == 204
        assert client.delete(f"{ADMIN}/support/accounts/{nour_owner}", headers=rana_headers).status_code == 404
        assert client.delete(f"{ADMIN}/support/accounts/{nour_owner}/status", headers=rana_headers).status_code == 405
        bad_lifecycle = client.put(
            f"{ADMIN}/support/accounts/{nour_owner}/status",
            headers={**rana_headers, "Idempotency-Key": f"del-{uuid4()}"},
            json={"action": "delete", "reasonCode": "misuseOrAbuse"},
        )
        assert bad_lifecycle.status_code == 422
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            assert client.request(method, f"{ADMIN}/release-readiness", headers=rana_headers, json={}).status_code == 405
            assert client.request(method, f"{ADMIN}/release-readiness/public-launch", headers=rana_headers, json={}).status_code == 404

        # 4. Public / social drivers cannot access ANY admin route
        for driver_hdrs in (nour_headers, driver_b_headers):
            entry = client.get(f"{ADMIN}/entry", headers=driver_hdrs)
            assert entry.status_code == 200
            assert entry.json() == {"state": "invitationRequired", "adminId": None, "role": None, "permissions": []}

            for method, path, payload in (
                ("GET", f"{ADMIN}/session", None),
                ("POST", f"{ADMIN}/invitations", {"registeredEmail": "x@example.net", "permissions": ["viewMetrics"]}),
                ("POST", f"{ADMIN}/mfa/enrollment", None),
                ("POST", f"{ADMIN}/mfa/verification", {"code": "123456"}),
                ("POST", f"{ADMIN}/mfa/recovery", {"code": "ABCD-EFGH-JKLM"}),
                ("GET", f"{ADMIN}/staff", None),
                ("PUT", f"{ADMIN}/staff/{rana_id}/access", {"role": "staff", "permissions": [], "enabled": False}),
                ("POST", f"{ADMIN}/staff/{rana_id}/mfa/reset", None),
                ("GET", f"{ADMIN}/health", None),
                ("GET", f"{ADMIN}/release-readiness", None),
                ("POST", f"{ADMIN}/adoption", {"timeZone": "UTC", "range": {"kind": "last7Days"}}),
                ("POST", f"{ADMIN}/support/accounts/lookup", {"registeredEmail": "nour.iso@example.net"}),
                ("POST", f"{ADMIN}/support/accounts/{nour_owner}/messages", {"kind": "recovery"}),
                ("PUT", f"{ADMIN}/support/accounts/{nour_owner}/status", {"action": "suspend", "reasonCode": "misuseOrAbuse"}),
                ("GET", f"{ADMIN}/audit", None),
                ("GET", f"{ADMIN}/audit/options", None),
            ):
                denied = client.request(method, path, headers=driver_hdrs, json=payload)
                assert denied.status_code == 403, f"Driver accessed {method} {path}: {denied.status_code}"
                assert denied.json()["code"] == "staff_access_required"
    finally:
        _clean_admin_tables(migrate_engine)
        for eng in (migrate_engine, auth_engine, support_engine, metrics_engine):
            eng.dispose()


def test_j8_fr22_metrics_acceptance_and_r_boundaries(accounts):
    _require_postgres_admin()
    client, session, _ = accounts
    migrate_engine = engine_for("migrate")
    try:
        _clean_admin_tables(migrate_engine)
        owner_sub, owner_headers = session(email="rana.metrics@example.net")
        bootstrap_first_owner(migrate_engine, clerk_subject=owner_sub, email="rana.metrics@example.net")
        _enroll_totp(client, owner_headers)

        # Seed deterministic adoption facts using dates anchored to current UTC date:
        # 1) Historical day (> 90 days ago, 10 drivers) -> published then expired past 90d
        # 2) Active cohort (~15 days ago):
        #    - 10 drivers signing up on cohort_start, verifying in 1h, completing 1st session in 2h
        #    - 10 signup-only drivers (diff = 10 >= 10, so funnel counts stay un-suppressed)
        #    - 1 late driver signing up on cohort_start, verifying at +8d, completing at +9d
        #      (excluded from 7-day firstSession cohort, counted in activeDrivers/completedSessions!)
        now_utc = datetime.now(UTC)
        old_day = (now_utc - timedelta(days=100)).date()
        day_old = datetime(old_day.year, old_day.month, old_day.day, 12, 0, tzinfo=UTC)
        cohort_start = (now_utc - timedelta(days=15)).date()
        day_cohort = datetime(cohort_start.year, cohort_start.month, cohort_start.day, 12, 0, tzinfo=UTC)

        with migrate_engine.begin() as conn:
            for _ in range(10):
                d = uuid4()
                record_adoption_signup(conn, d, day_old)
                record_adoption_verification(conn, d, day_old + timedelta(minutes=5))
                record_adoption_session_completion(conn, d, uuid4(), day_old + timedelta(hours=1))

            # Publish expired bucket before purging
            resolve_adoption_from_db(
                conn,
                AdoptionRequest.model_validate({
                    "timeZone": "UTC",
                    "range": {"kind": "custom", "from": old_day.isoformat(), "through": old_day.isoformat()},
                }),
                now=day_old + timedelta(days=8),
            )
            assert purge_expired_adoption_facts(conn, now=now_utc) == 10

            # 10 full-funnel drivers + duplicate completion sync (same session_id)
            for _ in range(10):
                d = uuid4()
                sid = uuid4()
                record_adoption_signup(conn, d, day_cohort)
                record_adoption_verification(conn, d, day_cohort + timedelta(hours=1))
                record_adoption_session_completion(conn, d, sid, day_cohort + timedelta(hours=2))
                record_adoption_session_completion(conn, d, sid, day_cohort + timedelta(hours=3))  # duplicate sync

            # 10 signup-only drivers (so funnel diff >= 10)
            for _ in range(10):
                d = uuid4()
                record_adoption_signup(conn, d, day_cohort + timedelta(minutes=30))

            # 1 late-completing driver (>7 days after signup)
            late_d = uuid4()
            record_adoption_signup(conn, late_d, day_cohort + timedelta(minutes=45))
            record_adoption_verification(conn, late_d, day_cohort + timedelta(days=8))
            record_adoption_session_completion(conn, late_d, uuid4(), day_cohort + timedelta(days=9))

            # 1 deleted driver scrubbed cleanly
            del_d = uuid4()
            record_adoption_signup(conn, del_d, day_cohort + timedelta(minutes=50))
            scrub_adoption_driver(conn, del_d)

        # In-progress cohort (through today-2d -> <7d elapsed -> cohortComplete=False)
        in_progress = client.post(
            f"{ADMIN}/adoption",
            headers=owner_headers,
            json={
                "timeZone": "UTC",
                "range": {
                    "kind": "custom",
                    "from": cohort_start.isoformat(),
                    "through": (now_utc.date() - timedelta(days=2)).isoformat(),
                },
            },
        )
        assert in_progress.status_code == 200, in_progress.text
        body_ip = in_progress.json()
        assert body_ip["cohortComplete"] is False
        assert body_ip["cards"]["signups"]["value"] == 21
        assert body_ip["cards"]["verified"]["value"] == 10
        assert body_ip["cards"]["firstSession"]["value"] == 10
        assert body_ip["cards"]["activeDrivers"]["value"] == 11
        assert body_ip["cards"]["completedSessions"]["value"] == 11

        # Completed cohort (through cohort_start+2d -> >7d elapsed -> cohortComplete=True)
        complete_res = client.post(
            f"{ADMIN}/adoption",
            headers=owner_headers,
            json={
                "timeZone": "UTC",
                "range": {
                    "kind": "custom",
                    "from": cohort_start.isoformat(),
                    "through": (cohort_start + timedelta(days=2)).isoformat(),
                },
            },
        )
        assert complete_res.status_code == 200
        assert complete_res.json()["cohortComplete"] is True

        # Overlapping 31-day custom range crosses daily->weekly boundary
        r31 = client.post(
            f"{ADMIN}/adoption",
            headers=owner_headers,
            json={
                "timeZone": "UTC",
                "range": {
                    "kind": "custom",
                    "from": (now_utc.date() - timedelta(days=31)).isoformat(),
                    "through": (now_utc.date() - timedelta(days=1)).isoformat(),
                },
            },
        )
        assert r31.status_code == 200
        assert len(r31.json()["trend"]) < 31  # weekly Monday-starting buckets

        expired_read = client.post(
            f"{ADMIN}/adoption",
            headers=owner_headers,
            json={"timeZone": "UTC", "range": {"kind": "custom", "from": old_day.isoformat(), "through": old_day.isoformat()}},
        )
        assert expired_read.status_code == 200
        assert expired_read.json()["cards"]["activeDrivers"]["status"] == "unavailable"
        assert expired_read.json()["cards"]["activeDrivers"]["reason"] == "expired"
        assert expired_read.json()["trend"][0]["activeDrivers"]["status"] == "available"
        assert expired_read.json()["trend"][0]["activeDrivers"]["value"] == 10

        # Duplicate emergency callback deduplication + fresh zero vs outage vs stale health signals
        now = datetime.now(UTC)
        with migrate_engine.begin() as conn:
            conn.execute(text("""
                INSERT INTO rafiq_fixture.admin_emergency_channel_state
                    (channel, qualification, telemetry_complete, last_sample_at)
                VALUES ('email', 'qualified', true, :fresh)
            """), {"fresh": (now - timedelta(minutes=1)).isoformat()})
            att = uuid4()
            assert record_emergency_delivery_event(
                conn, channel="email", event_id="dup-j8-1", attempt_id=att,
                created_at=now - timedelta(minutes=5), state="delivered", occurred_at=now - timedelta(minutes=4),
            ) is True
            assert record_emergency_delivery_event(
                conn, channel="email", event_id="dup-j8-1", attempt_id=att,
                created_at=now - timedelta(minutes=5), state="delivered", occurred_at=now - timedelta(minutes=4),
            ) is False

        health = client.get(f"{ADMIN}/health?window=1h", headers=owner_headers)
        assert health.status_code == 200
        assert health.json()["delivery"] == [{
            "channel": "email",
            "qualification": "qualified",
            "counts": {"pending": 0, "accepted": 0, "delivered": 1, "failed": 0, "unconfirmed": 0},
        }]
    finally:
        _clean_admin_tables(migrate_engine)
        migrate_engine.dispose()


def test_j8_operator_cli_drills_subprocess(accounts, published_conditions, tmp_path):
    _require_postgres_admin()
    client, session, _ = accounts
    migrate_engine = engine_for("migrate")
    try:
        _clean_admin_tables(migrate_engine)
        rana_sub, rana_headers = session(email="rana.cli@example.net")

        env = {**os.environ, "RAFIQ_MODE": "local-fixture"}
        boot = subprocess.run(
            [sys.executable, "-m", "fixture.admin_operator", "bootstrap-owner",
             "--subject", rana_sub, "--email", "rana.cli@example.net"],
            cwd=str(SERVER_ROOT),
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        assert "enrollmentRequired" in boot.stdout

        dup_boot = subprocess.run(
            [sys.executable, "-m", "fixture.admin_operator", "bootstrap-owner",
             "--subject", "user_secondOwnerCli", "--email", "second.cli@example.net"],
            cwd=str(SERVER_ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        assert dup_boot.returncode != 0

        _enroll_totp(client, rana_headers)

        # Last-owner recovery CLI resets MFA and active sessions without leaking secrets
        rec = subprocess.run(
            [sys.executable, "-m", "fixture.admin_operator", "recover-last-owner",
             "--email", "rana.cli@example.net"],
            cwd=str(SERVER_ROOT),
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        assert "enrollmentRequired" in rec.stdout
        assert "otpauth://" not in rec.stdout

        # Re-enroll and verify audit purge CLI removes only >90d expired audit rows
        _enroll_totp(client, rana_headers)
        with migrate_engine.begin() as conn:
            conn.execute(text("""
                INSERT INTO rafiq_fixture.admin_audit_events
                    (actor_id, action, outcome, at, request_id, retention_expires_at)
                SELECT id, 'admin_audit_read', 'succeeded', clock_timestamp() - interval '95 days',
                       'old-req-j8', clock_timestamp() - interval '5 days'
                FROM rafiq_fixture.admin_principals WHERE clerk_subject = :sub
            """), {"sub": rana_sub})

        purged = subprocess.run(
            [sys.executable, "-m", "fixture.admin_operator", "purge-audit", "--limit", "100"],
            cwd=str(SERVER_ROOT),
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        assert "Purged " in purged.stdout and "expired admin audit records" in purged.stdout
        with migrate_engine.connect() as conn:
            assert conn.execute(text(
                "SELECT count(*) FROM rafiq_fixture.admin_audit_events WHERE request_id = 'old-req-j8'"
            )).scalar_one() == 0
            assert conn.execute(text(
                "SELECT count(*) FROM rafiq_fixture.admin_audit_events WHERE retention_expires_at > clock_timestamp()"
            )).scalar_one() >= 1

        # Backup-restore replay drill: suspend a driver & revoke MCP grant, restore pre-suspension state,
        # replay both suspension and revocations, then reopen reads.
        from base64 import urlsafe_b64encode
        from hashlib import sha256
        from time import time as now_epoch
        from urllib.parse import parse_qs, urlsplit
        from fastapi.testclient import TestClient as McpClient

        mcp_db = tmp_path / "cli_restore_mcp.sqlite3"
        mcp_origin = "http://127.0.0.1:8765"
        mcp_app = create_mcp_app(mcp_origin, mcp_db)
        with McpClient(mcp_app, base_url=mcp_origin) as mcp:
            assert mcp.post(
                "/sign-in",
                data={"driver": "driver-a", "continue": "/account/connections"},
                headers={"Origin": mcp_origin},
                follow_redirects=False,
            ).status_code == 303
            verifier = "j8-cli-restore-pkce-verifier-for-reference-01"
            challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
            auth_resp = mcp.get(
                "/oauth/authorize",
                params={
                    "client_id": "https://reference-client.example/metadata.json",
                    "redirect_uri": "http://127.0.0.1:8766/callback",
                    "response_type": "code",
                    "state": "cli-restore-state",
                    "code_challenge_method": "S256",
                    "code_challenge": challenge,
                    "resource": mcp_origin + "/mcp",
                    "scope": "driving:read",
                },
                follow_redirects=False,
            )
            assert auth_resp.status_code == 303
            ticket = auth_resp.headers["location"]
            approved = mcp.post(
                ticket,
                data={"decision": "allow", "scope": ["driving:read"], "attempt": "0"},
                headers={"Origin": mcp_origin},
                follow_redirects=False,
            )
            assert approved.status_code == 303
            handoff = mcp.get(ticket + "/return", follow_redirects=False)
            assert handoff.status_code == 303
            code = parse_qs(urlsplit(handoff.headers["location"]).query)["code"][0]
            mcp_token = mcp.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "code_verifier": verifier,
                    "client_id": "https://reference-client.example/metadata.json",
                    "redirect_uri": "http://127.0.0.1:8766/callback",
                    "resource": mcp_origin + "/mcp",
                },
            ).json()["access_token"]
            mcp_backup = mcp_recovery.create_backup(mcp_db, now=now_epoch())

            nour_sub, nour_init_headers = session(email="nour.restore@example.net")
            nour_headers, nour_id = admitted_driver(client, lambda: (nour_sub, nour_init_headers))
            assert client.get(f"{ADMIN}/entry", headers=rana_headers).json()["state"] == "active"
            assert client.put(
                f"{ADMIN}/support/accounts/{nour_id}/status",
                headers={**rana_headers, "Idempotency-Key": f"susp-{uuid4()}"},
                json={"action": "suspend", "reasonCode": "controlledUseEligibility"},
            ).status_code == 200
            mcp_recovery.suspend_driver(mcp_db, "driver-a", now=now_epoch())
            assert client.get(ACCOUNT, headers=nour_headers).status_code == 403
            mcp_rpc_headers = {
                "Authorization": f"Bearer {mcp_token}",
                "Mcp-Protocol-Version": "2026-07-28",
                "Mcp-Method": "tools/call",
                "Mcp-Name": "list_sessions",
                "Accept": "application/json, text/event-stream",
            }
            mcp_rpc_body = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"},
                    "name": "list_sessions",
                    "arguments": {},
                },
            }
            assert mcp.post("/mcp", headers=mcp_rpc_headers, json=mcp_rpc_body).status_code == 401

            # Simulate Clerk ban flag lagging behind while verifying PostgreSQL + MCP restore-replay
            client.app.state.synthetic_users[nour_sub]["banned"] = False
            mcp_recovery.close_reads(mcp_db)
            mcp_recovery.restore_backup(mcp_db, mcp_backup.stem, now=now_epoch())
            while mcp_recovery.replay_batch(mcp_db):
                pass
            mcp_recovery.reopen_reads(mcp_db, now=now_epoch())

            begin_recovery(migrate_engine)
            with migrate_engine.begin() as conn:
                conn.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
                conn.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = false WHERE id = :id"), {"id": nour_id})
                conn.execute(text(
                    "DELETE FROM rafiq_fixture.driver_identity_lifecycle "
                    "WHERE clerk_subject = :sub"
                ), {"sub": nour_sub})
            while replay_batch(migrate_engine, limit=100):
                pass
            reopen_reads(migrate_engine)
            resumed = client.get(ACCOUNT, headers=nour_headers)
            assert resumed.status_code == 403
            assert resumed.json()["code"] == "account_restricted"
            assert mcp.post("/mcp", headers=mcp_rpc_headers, json=mcp_rpc_body).status_code == 401
            assert mcp.get("/api/v1/connections/mcp").status_code == 401
            mcp_recovery.reinstate_driver(mcp_db, "driver-a", now=now_epoch())
            assert mcp.post(
                "/sign-in",
                data={"driver": "driver-a", "continue": "/account/connections"},
                headers={"Origin": mcp_origin},
                follow_redirects=False,
            ).status_code == 303
            assert mcp.get("/api/v1/connections/mcp").json()["grants"] == []
            assert mcp.post("/mcp", headers=mcp_rpc_headers, json=mcp_rpc_body).status_code == 401
    finally:
        _clean_admin_tables(migrate_engine)
        migrate_engine.dispose()
