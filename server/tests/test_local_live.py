"""Tests at the highest observable seams for the `local-live` runtime profile."""

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import json
import os
from time import monotonic, time
from uuid import uuid4

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import text

from fixture.accounts import AccountSettings, create_account_app, from_environment
from fixture.database import database_role, engine_for
from fixture.emergency_dispatch import (
    CHALLENGE_LIFETIME, OBSERVATION_AGE, SEQUENCE_LIFETIME, Confirmation, LiveEmergencyRecipient, check_observation,
)
from fixture.sessions import SessionProblem
from fixture.emergency_receipts import ResendChannel
from fixture.resend_alert import ResendAlert
from fixture.storage import StorageDenied, StorageUnavailable, SupabaseClipStorage
from test_accounts import accounts, published_conditions  # noqa: F401


@dataclass(frozen=True)
class ClockedLiveRecipient(LiveEmergencyRecipient):
    """Live allowlist with a test clock that can skip the cancellation countdown."""

    skew: list = field(default_factory=lambda: [timedelta(0)])

    def now(self) -> datetime:
        return datetime.now(timezone.utc) + self.skew[0]

LOCAL_WEB = "http://127.0.0.1:3000"
CLERK_DEV_ISSUER = "https://rafiq-dev.clerk.accounts.dev"
SUPABASE_ORIGIN = "https://exampleproj.supabase.co"
SUPABASE_SECRET = "sb_secret_local_live_test_key_0123456789"


def _rsa_pair():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_pem = private_key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")
    return private_key, public_pem


def test_local_live_settings_require_loopback_web_and_clerk_dev_secret():
    _, public_pem = _rsa_pair()
    base = {
        "RAFIQ_MODE": "local-live",
        "RAFIQ_WEB_ORIGIN": LOCAL_WEB,
        "CLERK_ISSUER": CLERK_DEV_ISSUER,
        "CLERK_JWT_KEY": public_pem,
        "CLERK_SECRET_KEY": "sk_test_local_live_example",
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
        "RAFIQ_SUPPORT_CONTACT": "support@example.net",
    }
    settings = AccountSettings.from_environment(base)
    assert settings.local_live is True
    assert settings.local_fixture is False
    assert settings.monitoring_enabled is True
    assert settings.web_origin == LOCAL_WEB

    for bad in (
        {"CLERK_SECRET_KEY": "sk_live_production_disallowed"},
        {"RAFIQ_WEB_ORIGIN": "http://untrusted.example:3000"},
        {"CLERK_ISSUER": "http://clerk.example.test"},
    ):
        with pytest.raises(ValueError):
            AccountSettings.from_environment({**base, **bad})


def test_supabase_clip_storage_validates_config_and_streams_range_without_leaking_keys():
    with pytest.raises(ValueError):
        SupabaseClipStorage.from_environment({
            "RAFIQ_SUPABASE_URL": "http://exampleproj.supabase.co",
            "RAFIQ_SUPABASE_SECRET_KEY": SUPABASE_SECRET,
        })
    with pytest.raises(ValueError):
        SupabaseClipStorage.from_environment({
            "RAFIQ_SUPABASE_URL": SUPABASE_ORIGIN,
            "RAFIQ_SUPABASE_SECRET_KEY": "sb_publishable_not_a_secret",
        })
    with pytest.raises(ValueError):
        SupabaseClipStorage.from_environment({
            "RAFIQ_SUPABASE_URL": SUPABASE_ORIGIN,
            "RAFIQ_SUPABASE_SECRET_KEY": SUPABASE_SECRET,
            "RAFIQ_SUPABASE_STORAGE_BUCKET": "../escape",
        })

    objects: dict[str, bytes] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == f"Bearer {SUPABASE_SECRET}"
        assert request.headers["apikey"] == SUPABASE_SECRET
        key = request.url.path.removeprefix("/storage/v1/object/rafiq-clips/")
        if request.method == "POST":
            assert request.headers["content-type"] == "video/webm"
            objects[key] = request.content
            return httpx.Response(200, json={"Key": f"rafiq-clips/{key}"})
        if request.method == "GET":
            if key not in objects:
                return httpx.Response(404, json={"error": "not_found"})
            data = objects[key]
            range_header = request.headers.get("range", "")
            assert range_header.startswith("bytes=")
            start_s, end_s = range_header.removeprefix("bytes=").split("-")
            start, end = int(start_s), int(end_s)
            slice_bytes = data[start : end + 1]
            return httpx.Response(
                206,
                content=slice_bytes,
                headers={"Content-Range": f"bytes {start}-{end}/{len(data)}"},
            )
        if request.method == "DELETE":
            objects.pop(key, None)
            return httpx.Response(200, json={"message": "Deleted"})
        return httpx.Response(405)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        storage = SupabaseClipStorage.from_environment(
            {
                "RAFIQ_SUPABASE_URL": SUPABASE_ORIGIN,
                "RAFIQ_SUPABASE_SECRET_KEY": SUPABASE_SECRET,
                "RAFIQ_SUPABASE_STORAGE_BUCKET": "rafiq-clips",
            },
            client=client,
        )
        assert storage is not None
        owner, session_id, clip_id = uuid4(), uuid4(), uuid4()
        payload = b"WEBM-CLIP-PAYLOAD-BYTES"
        storage.put_clip(owner, session_id, clip_id, payload)
        assert f"{owner}/{session_id}/{clip_id}.webm" in objects
        partial = storage.get_clip_range(owner, session_id, clip_id, start=5, end=16, max_bytes=1024)
        assert partial == payload[5:17]
        storage.delete_clip(owner, session_id, clip_id)
        with pytest.raises(StorageDenied):
            storage.get_clip_range(owner, session_id, clip_id, start=0, end=3, max_bytes=1024)


def test_live_emergency_recipient_enforces_approved_test_allowlist():
    empty = LiveEmergencyRecipient.from_environment({})
    assert empty.allows_driver(uuid4()) is True
    assert empty.now().tzinfo == timezone.utc
    assert empty.accepts("email", "anyone@example.net") is False

    recipient = LiveEmergencyRecipient.from_environment({
        "RAFIQ_RESEND_ALLOWED_RECIPIENTS": " Test-One@Example.Net , second@example.org ",
    })
    assert recipient.accepts("email", "test-one@example.net") is True
    assert recipient.accepts("email", "SECOND@example.org") is True
    assert recipient.accepts("email", "unapproved@example.net") is False


def test_live_emergency_windows_ignore_the_8s_observation_limit_and_use_sequence_lifetime():
    assert CHALLENGE_LIFETIME == timedelta(seconds=2)
    assert OBSERVATION_AGE == timedelta(seconds=1)
    recipient = LiveEmergencyRecipient.from_environment({})
    assert recipient.challenge_lifetime == SEQUENCE_LIFETIME == timedelta(seconds=120)
    assert recipient.observation_age is None

    # Legacy env vars in .env.local must not re-impose the old 8s/10s cutoff in local-live.
    legacy_env = LiveEmergencyRecipient.from_environment({
        "RAFIQ_EMERGENCY_CHALLENGE_SECONDS": "10",
        "RAFIQ_EMERGENCY_OBSERVATION_SECONDS": "8",
    })
    assert legacy_env.challenge_lifetime == SEQUENCE_LIFETIME
    assert legacy_env.observation_age is None


def _confirmation(observed_at: datetime) -> Confirmation:
    return Confirmation(
        challenge="c", observedAt=observed_at, usableCamera=True, supervisorAuthorized=True,
        qualifyingDrowsiness=True, uncanceled=True, location=None,
        target={"monitoringTabId": str(uuid4()), "sequenceId": str(uuid4()), "contactId": str(uuid4()),
                "destinationVersion": str(uuid4()), "channel": "email", "countdownStartedAt": observed_at},
    )


def test_observation_age_does_not_block_local_live_but_non_local_keeps_1s_limit():
    class ProtocolRecipient:
        pass

    now = datetime.now(timezone.utc)
    aged = _confirmation(now - timedelta(seconds=25))
    # Non-local-live recipients keep the strict 1-second protocol observation limit.
    with pytest.raises(SessionProblem):
        check_observation(aged, now, ProtocolRecipient())  # type: ignore[arg-type]

    # local-live does not withhold an eligible alert on observation age after slow cloud round trips.
    live = LiveEmergencyRecipient.from_environment({"RAFIQ_RESEND_ALLOWED_RECIPIENTS": "supervisor@example.net"})
    check_observation(aged, now, live)
    # Future timestamps and false qualification flags are still refused.
    with pytest.raises(SessionProblem):
        check_observation(_confirmation(now + timedelta(seconds=1)), now, live)
    canceled = _confirmation(now - timedelta(seconds=2)).model_copy(update={"uncanceled": False})
    with pytest.raises(SessionProblem):
        check_observation(canceled, now, live)


def test_from_environment_rejects_incomplete_local_live_storage_or_resend_config(monkeypatch):
    _, public_pem = _rsa_pair()
    base = {
        "RAFIQ_MODE": "local-live",
        "RAFIQ_WEB_ORIGIN": LOCAL_WEB,
        "CLERK_ISSUER": CLERK_DEV_ISSUER,
        "CLERK_JWT_KEY": public_pem,
        "CLERK_SECRET_KEY": "sk_test_local_live_example",
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
        "RAFIQ_API_DATABASE_URL": "postgresql+psycopg://rafiq_local_api:secret@db.example.supabase.co:5432/postgres?sslmode=require",
        "RAFIQ_SUPABASE_URL": SUPABASE_ORIGIN,
        "RAFIQ_SUPABASE_SECRET_KEY": SUPABASE_SECRET,
    }
    for key, value in base.items():
        monkeypatch.setenv(key, value)
    for drop in ("RAFIQ_CALLBACK_DATABASE_URL", "RESEND_API_KEY", "RESEND_WEBHOOK_SIGNING_SECRET",
                 "CLERK_INSTANCE_ID", "CLERK_WEBHOOK_SIGNING_SECRET", "RAFIQ_ADMIN_AUTH_DATABASE_URL"):
        monkeypatch.delenv(drop, raising=False)

    # Valid local-live without optional tunnel webhooks or Resend boots cleanly.
    app = from_environment()
    assert app is not None

    # Resend key without sender fails fast.
    monkeypatch.setenv("RESEND_API_KEY", "re_test_12345")
    monkeypatch.delenv("RAFIQ_RESEND_FROM", raising=False)
    with pytest.raises(ValueError):
        from_environment()

    # Storage URL without secret fails fast in local-live.
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    monkeypatch.delenv("RAFIQ_SUPABASE_SECRET_KEY", raising=False)
    with pytest.raises(ValueError):
        from_environment()


@pytest.mark.skipif(not os.environ.get("RAFIQ_API_DATABASE_URL"), reason="Requires PostgreSQL database")
def test_local_live_clips_use_private_supabase_storage_and_resend_dispatch(monkeypatch):
    from resend_fixture import RESEND_TEST_SECRET, ResendInbox, resend_receipt
    from test_accounts import CONDITIONS
    from test_clips import enable_recording, valid_webm
    from test_sync import registration, sync_item

    private_key, public_pem = _rsa_pair()
    settings = AccountSettings.from_environment({
        "RAFIQ_MODE": "local-live",
        "RAFIQ_WEB_ORIGIN": LOCAL_WEB,
        "CLERK_ISSUER": CLERK_DEV_ISSUER,
        "CLERK_JWT_KEY": public_pem,
        "CLERK_SECRET_KEY": "sk_test_local_live_example",
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
        "RAFIQ_SUPPORT_CONTACT": "support@example.net",
    })

    subjects, users = {}, {}

    def issue_session(email: str):
        subject = f"user_{uuid4().hex}"
        sid = f"sess_{uuid4().hex}"
        now = int(time())
        subjects[sid] = (subject, "active", now * 1000)
        users[subject] = {"id": subject, "email": email, "verified": True}
        token = jwt.encode(
            {"iss": CLERK_DEV_ISSUER, "azp": LOCAL_WEB, "sub": subject, "sid": sid,
             "iat": now, "nbf": now - 1, "exp": now + 60},
            private_key,
            algorithm="RS256",
        )
        return subject, {"Authorization": f"Bearer {token}"}

    def clerk_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path.lstrip("/")
        if path.startswith("v1/"):
            path = path[3:]
        identifier = path.rsplit("/", 1)[1]
        if path.startswith("sessions/"):
            entry = subjects.get(identifier)
            if entry is None:
                return httpx.Response(404)
            sub, status, created_at = entry
            return httpx.Response(200, json={"id": identifier, "user_id": sub, "status": status, "created_at": created_at})
        user = users.get(identifier)
        if user is None:
            return httpx.Response(404)
        return httpx.Response(200, json={
            "id": user["id"],
            "banned": False,
            "locked": False,
            "primary_email_address_id": "idn_1",
            "email_addresses": [{
                "id": "idn_1",
                "email_address": user["email"],
                "verification": {"status": "verified"},
            }],
        })

    bucket_objects: dict[str, bytes] = {}

    def storage_handler(request: httpx.Request) -> httpx.Response:
        key = request.url.path.removeprefix("/storage/v1/object/rafiq-clips/")
        if request.method == "POST":
            bucket_objects[key] = request.content
            return httpx.Response(200, json={"Key": f"rafiq-clips/{key}"})
        if request.method == "GET":
            if key not in bucket_objects:
                return httpx.Response(404)
            data = bucket_objects[key]
            rng = request.headers.get("range", "")
            if rng.startswith("bytes="):
                s_str, e_str = rng.removeprefix("bytes=").split("-")
                s, e = int(s_str), int(e_str)
                return httpx.Response(206, content=data[s : e + 1], headers={"Content-Range": f"bytes {s}-{e}/{len(data)}"})
            return httpx.Response(200, content=data)
        if request.method == "DELETE":
            bucket_objects.pop(key, None)
            return httpx.Response(200, json={"message": "Deleted"})
        return httpx.Response(405)

    migrate = engine_for("migrate")
    api_engine = engine_for("api")
    callback_engine = engine_for("callback")
    try:
        with migrate.begin() as conn:
            conn.execute(text("""
                INSERT INTO rafiq_fixture.controlled_use_publication (singleton, version, conditions)
                VALUES (true, 'controlled-use-1', CAST(:conditions AS jsonb))
                ON CONFLICT (singleton) DO NOTHING
            """), {"conditions": json.dumps(CONDITIONS)})
            conn.execute(text("UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'eligible' WHERE channel = 'email'"))

        inbox = ResendInbox()
        with (
            httpx.Client(transport=httpx.MockTransport(clerk_handler), base_url="https://api.clerk.com/v1/") as clerk_http,
            httpx.Client(transport=httpx.MockTransport(storage_handler)) as storage_http,
            inbox.http,
        ):
            clip_storage = SupabaseClipStorage(SUPABASE_ORIGIN, SUPABASE_SECRET, "rafiq-clips", client=storage_http)
            live_recipient = ClockedLiveRecipient(frozenset({"approved-test@example.net"}))
            resend_channel = ResendChannel(inbox.alert, callback_engine, RESEND_TEST_SECRET)
            app = create_account_app(
                settings,
                api_engine,
                clerk_http,
                clip_storage=clip_storage,
                live_recipient=live_recipient,
                resend_channel=resend_channel,
            )
            with TestClient(app) as client:
                assert client.get("/internal/readyz").status_code == 200
                _, headers_a = issue_session("driver-a@example.net")
                _, headers_b = issue_session("driver-b@example.net")
                for h in (headers_a, headers_b):
                    assert client.put("/api/v1/account/controlled-use", headers=h,
                                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200

                consent = enable_recording(client, headers_a)
                session_id = str(uuid4())
                device_id = session_id
                tab_id = str(uuid4())
                assert client.put(f"/api/v1/sessions/{session_id}", headers=headers_a, json={
                    "deviceId": device_id,
                    "startedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                    "versions": {"catalog": "cpu-v1", "model": "a" * 64, "policy": "policy-1"},
                    "readiness": {
                        "cameraReady": True, "assetsReady": True, "stationary": True,
                        "recordingDecision": "granted", "operatingMode": "supervised", "supervisorDelegated": True,
                    },
                    "consentRevision": consent["revision"],
                    "monitoringTabId": tab_id,
                }).status_code == 201

                ctx = client.get("/api/v1/account/session-context", headers=headers_a,
                                 params={"sessionId": session_id, "destination": "session"})
                assert ctx.status_code == 200
                assert ctx.json()["emergencyDispatch"] is True

                # Register incident + clip, upload to private Supabase Storage, and replay via byte-range.
                incident_id = str(uuid4())
                key = registration(session_id, key_id=session_id)
                assert client.put("/api/v1/device-keys", headers=headers_a, json=key).status_code == 200
                item = {**sync_item(incident_id, versions={"catalog": "cpu-v1", "model": "a" * 64, "policy": "policy-1"}), "kind": "incident"}
                assert client.put(f"/api/v1/sessions/{session_id}/sync", headers=headers_a,
                                  json={"keyId": key["keyId"], "items": [item]}).status_code == 200
                assert client.put(f"/api/v1/sessions/{session_id}/incidents/{incident_id}", headers=headers_a,
                                  params={"behaviors": "drowsiness"}).status_code == 200

                clip_id = str(uuid4())
                webm = valid_webm(5)
                assert client.put(f"/api/v1/clips/{clip_id}", headers=headers_a, json={
                    "incidentId": incident_id,
                    "consentRevision": consent["revision"],
                    "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
                    "durationMs": 5000,
                    "byteLength": len(webm),
                    "truncated": False,
                }).status_code == 201

                uploaded = client.put(f"/api/v1/clips/{clip_id}/content", headers={**headers_a, "Content-Type": "video/webm"}, content=webm)
                assert uploaded.status_code == 200
                assert uploaded.json()["state"] == "available"
                assert len(bucket_objects) == 1
                assert SUPABASE_ORIGIN not in uploaded.text and SUPABASE_SECRET not in uploaded.text

                # Byte-range playback succeeds for owner, fails 404 for cross-driver, and 401 unauthenticated.
                part = client.get(f"/api/v1/clips/{clip_id}/content", headers={**headers_a, "Range": "bytes=0-15"})
                assert part.status_code == 206
                assert part.content == webm[:16]
                assert part.headers["content-range"] == f"bytes 0-15/{len(webm)}"
                assert client.get(f"/api/v1/clips/{clip_id}/content", headers=headers_b).status_code == 404
                assert client.get(f"/api/v1/clips/{clip_id}/content").status_code == 401

                # Delete clip removes both DB access and Storage object.
                assert client.delete(f"/api/v1/clips/{clip_id}", headers=headers_a).status_code == 204
                assert bucket_objects == {}
                assert client.get(f"/api/v1/clips/{clip_id}/content", headers=headers_a).status_code == 404

                # Emergency email contact: unapproved recipient denied, approved recipient accepted via Resend + confirmed via webhook.
                seq_id = str(uuid4())
                opened = client.put(f"/api/v1/sessions/{session_id}/emergency/sequences/{seq_id}", headers=headers_a, json={
                    "monitoringTabId": tab_id, "incidentId": incident_id,
                })
                assert opened.status_code == 200, opened.json()
                bad_contact_id, good_contact_id = str(uuid4()), str(uuid4())
                bad_contact = client.put(f"/api/v1/emergency/contacts/{bad_contact_id}", headers=headers_a, json={
                    "name": "Unapproved", "email": "stranger@example.net",
                })
                assert bad_contact.status_code == 201
                good_contact = client.put(f"/api/v1/emergency/contacts/{good_contact_id}", headers=headers_a, json={
                    "name": "Approved Test", "email": "approved-test@example.net",
                })
                assert good_contact.status_code == 201
                # Move the dispatch clock past the cancellation countdown instead of editing rows.
                live_recipient.skew[0] = timedelta(seconds=15)
                base = {"monitoringTabId": tab_id, "sequenceId": seq_id, "channel": "email",
                        "countdownStartedAt": opened.json()["countdownStartedAt"]}
                refused = client.post(f"/api/v1/sessions/{session_id}/emergency/confirmation", headers=headers_a, json={
                    **base, "contactId": bad_contact_id, "destinationVersion": bad_contact.json()["destinationVersion"],
                })
                assert refused.status_code == 409, refused.json()
                assert inbox.messages == []
                target = {**base, "contactId": good_contact_id,
                          "destinationVersion": good_contact.json()["destinationVersion"]}
                prep = client.post(f"/api/v1/sessions/{session_id}/emergency/confirmation", headers=headers_a, json=target)
                assert prep.status_code == 200, prep.json()
                attempt = client.post(f"/api/v1/sessions/{session_id}/emergency/attempts", headers=headers_a, json={
                    "challenge": prep.json()["challenge"],
                    "target": target,
                    "observedAt": live_recipient.now().isoformat(),
                    "usableCamera": True,
                    "supervisorAuthorized": True,
                    "qualifyingDrowsiness": True,
                    "uncanceled": True,
                    "location": None,
                })
                assert attempt.status_code == 202, attempt.json()
                assert attempt.json()["state"] == "accepted"
                assert len(inbox.messages) == 1
                attempt_id = attempt.json()["attemptId"]

                def projected():
                    with migrate.connect() as conn:
                        event = conn.execute(text("""
                            SELECT accepted_at, terminal_state FROM rafiq_fixture.admin_emergency_delivery_events
                            WHERE channel = 'email' AND attempt_id = :id
                        """), {"id": attempt_id}).mappings().one()
                        receipts = conn.execute(text("""
                            SELECT event_id FROM rafiq_fixture.admin_emergency_callback_dedup
                            WHERE channel = 'email' AND attempt_id = :id ORDER BY event_id
                        """), {"id": attempt_id}).scalars().all()
                    return event, receipts

                # A04 counts the live attempt as accepted until the signed receipt confirms delivery.
                event, receipts = projected()
                assert event["accepted_at"] is not None and event["terminal_state"] is None
                assert receipts == [f"dispatch:{attempt_id}:accepted"]
                delivered_at, delivery_event = live_recipient.now(), f"msg_{uuid4().hex}"
                for _ in range(2):  # Resend redelivers webhooks. The repeat must not count twice.
                    assert resend_receipt(client, inbox.messages[0], "email.delivered", delivered_at,
                                          event_id=delivery_event).status_code == 200
                event, receipts = projected()
                assert event["terminal_state"] == "delivered"
                assert receipts == [f"dispatch:{attempt_id}:accepted", f"resend:{delivery_event}"]
                saved = client.get(f"/api/v1/sessions/{session_id}/emergency/attempts", headers=headers_a,
                                   params={"incidentId": incident_id}).json()["attempts"][0]
                assert saved["state"] == "delivered"
    finally:
        with migrate.begin() as conn:
            conn.execute(text("DELETE FROM rafiq_fixture.controlled_use_publication"))
            conn.execute(text("UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'notQualified'"))
        migrate.dispose()
        api_engine.dispose()
        callback_engine.dispose()


WORKER_SIGNALS = {"workerAvailability", "queueDepth", "oldestPendingJob", "reportQueueDepth", "purgeOverdue"}


def _queued_replay_and_study(client, session):
    """Queue one What-If replay and one Studio run and return their status paths."""
    from test_paired_study import schedule
    from test_sessions import admitted_driver
    from test_what_if_runs import draft, submit
    from test_what_if_sources import retained_session

    headers, owner = admitted_driver(client, session)
    replay = submit(client, headers, draft(client, headers, retained_session(client, headers, owner)))
    study = schedule(client, headers, "synthetic-paired")
    assert (replay.status_code, study.status_code) == (202, 202), (replay.text, study.text)
    return headers, (replay.json()["statusPath"], study.json()["statusPath"])


def _run_worker_loop(monkeypatch, mode, finished):
    """Run the real claim loop in `mode`, keeping the login names of the database under test."""
    from fixture.worker import claim_loop

    worker = engine_for("worker")
    database_mode = os.environ.get("RAFIQ_MODE")
    deadline = monotonic() + 60
    try:
        with monkeypatch.context() as live:
            live.setenv("RAFIQ_MODE", mode)
            live.setattr("fixture.database.database_role", lambda _mode, role: database_role(database_mode, role))
            claim_loop(worker, lambda: finished() or monotonic() > deadline)
    finally:
        worker.dispose()


def _one_worker_iteration(monkeypatch, mode):
    """Run one pass of the real claim loop in `mode`, keeping the login names of the database under test."""
    checks = []

    def stopping():
        checks.append(None)
        return len(checks) > 2  # Past the schema check and the periodic maintenance, before claims.

    _run_worker_loop(monkeypatch, mode, stopping)


def _clear_worker_telemetry(migrate):
    with migrate.begin() as conn:
        for table in ("admin_health_series", "admin_health_signals", "admin_emergency_channel_state"):
            conn.execute(text(f"DELETE FROM rafiq_fixture.{table}"))


@pytest.mark.skipif(not os.environ.get("RAFIQ_WORKER_DATABASE_URL"), reason="Requires PostgreSQL database")
def test_worker_writes_health_snapshot_in_local_live_only(monkeypatch):
    migrate = engine_for("migrate")
    try:
        _clear_worker_telemetry(migrate)
        # local-fixture keeps the seeded synthetic A04 telemetry that the browser suites read.
        _one_worker_iteration(monkeypatch, "local-fixture")
        with migrate.connect() as conn:
            assert conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_health_signals")).scalar_one() == 0

        started = datetime.now(timezone.utc)
        _one_worker_iteration(monkeypatch, "local-live")
        with migrate.connect() as conn:
            signals = {row["signal"]: row for row in conn.execute(text("""
                SELECT signal, last_sample_at, reading_status, reading_value, reading_denominator
                FROM rafiq_fixture.admin_health_signals
            """)).mappings()}
            points = conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_health_series")).scalar_one()
            channel = conn.execute(text("""
                SELECT count(*) FROM rafiq_fixture.admin_emergency_channel_state WHERE channel = 'email'
            """)).scalar_one()
        assert set(signals) == WORKER_SIGNALS
        assert all(row["reading_status"] == "available" for row in signals.values())
        assert all(row["last_sample_at"] >= started - timedelta(seconds=1) for row in signals.values())
        assert (signals["workerAvailability"]["reading_value"], signals["workerAvailability"]["reading_denominator"]) == (100.0, 1.0)
        assert points == len(WORKER_SIGNALS)
        assert channel == 1
    finally:
        _clear_worker_telemetry(migrate)
        migrate.dispose()


@pytest.mark.skipif(not os.environ.get("RAFIQ_WORKER_DATABASE_URL"), reason="Requires PostgreSQL database")
def test_failed_health_snapshot_leaves_the_worker_transaction_usable(monkeypatch):
    from fixture import worker as worker_module

    def broken_snapshot(connection, **_):
        connection.execute(text("SELECT * FROM rafiq_fixture.missing_m10_source"))

    monkeypatch.setattr(worker_module, "record_worker_health_snapshot", broken_snapshot)
    engine = engine_for("worker")
    try:
        with engine.begin() as connection:
            assert worker_module.record_health_snapshot(connection) is False
            assert connection.execute(text("SELECT 1")).scalar_one() == 1
    finally:
        engine.dispose()


@pytest.mark.skipif(not os.environ.get("RAFIQ_WORKER_DATABASE_URL"), reason="Requires PostgreSQL database")
@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_worker_completes_replays_and_studies_in_local_live_but_not_hosted_mode(accounts, published_conditions, monkeypatch):
    client, session, _ = accounts
    headers, paths = _queued_replay_and_study(client, session)

    def states():
        return [client.get(path, headers=headers).json()["job"]["state"] for path in paths]

    stop_at = monotonic() + 2
    _run_worker_loop(monkeypatch, "hosted-validation", lambda: monotonic() > stop_at)
    assert states() == ["queued", "queued"]

    _run_worker_loop(monkeypatch, "local-live", lambda: not {"queued", "processing"} & set(states()))
    assert states() == ["ready", "ready"]
    replay = client.get(paths[0], headers=headers).json()["result"]
    assert replay["reproduced"] is True and replay["comparison"][0]["simulated"]["episodes"] == 1
    study = client.get(paths[1], headers=headers).json()["result"]
    assert study["inference"]["pValue"] == 0.001953125


@pytest.mark.skipif(not os.environ.get("RAFIQ_API_DATABASE_URL"), reason="Requires PostgreSQL database")
@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_local_live_benchmark_defaults_to_the_controlled_release_and_accepts_a_registry(
    accounts, published_conditions, tmp_path,
):
    from test_benchmark_publication import held_out_registry
    from test_sessions import admitted_driver

    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    path = "/api/v1/analysis/benchmark"
    current = client.get(path, headers=headers).json()
    assert current["state"] == "approved"
    assert current["result"]["releaseId"] == "synthetic-controlled-release-v1"
    assert client.get(path).status_code == 401

    registry, artifact = held_out_registry(tmp_path)
    with client.app.state.fresh_account_app(benchmark_registry=str(registry)) as (overridden, _):
        assert overridden.get(path, headers=headers).json() == {"state": "approved", "result": artifact}
    with client.app.state.fresh_account_app(local_live=False) as (hosted, _):
        assert hosted.get(path, headers=headers).json() == {"state": "pending"}


@pytest.mark.skipif(not os.environ.get("RAFIQ_WORKER_DATABASE_URL"), reason="Requires PostgreSQL database")
@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_worker_completes_local_live_camera_what_if_replay(accounts, published_conditions, monkeypatch):
    from test_sessions import admitted_driver
    from test_what_if_runs import RUNS, submit
    from test_what_if_sources import SOURCES, retained_live_camera_session

    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    session_id = retained_live_camera_session(client, headers, owner)
    source = client.get(f"{SOURCES}/{session_id}", headers=headers).json()
    queued = submit(client, headers, {
        "sessionId": session_id,
        "sourceRevision": source["sourceRevision"],
        "thresholds": [{"behavior": "drowsiness", "score": 0.55}],
    })
    assert queued.status_code == 202, queued.json()
    path = queued.json()["statusPath"]

    stop_at = monotonic() + 2
    _run_worker_loop(monkeypatch, "hosted-validation", lambda: monotonic() > stop_at)
    assert client.get(path, headers=headers).json()["job"]["state"] == "queued"

    _run_worker_loop(
        monkeypatch,
        "local-live",
        lambda: client.get(path, headers=headers).json()["job"]["state"] == "ready",
    )
    ready = client.get(path, headers=headers).json()
    assert ready["input"]["methodVersion"] == "local-live-score-replay-v1"
    assert ready["input"]["cadenceMs"] == 250
    assert ready["result"]["reproduced"] is True
    assert ready["result"]["comparison"][0]["sampleSize"] == 11
    assert client.get(path, headers=other).status_code == 404
    assert client.get(RUNS, headers=other).json()["items"] == []


def test_engine_for_sets_local_live_timeouts(monkeypatch):
    import fixture.database as database

    captured = []
    real_create_engine = database.create_engine

    def capture_create_engine(url, **kwargs):
        captured.append(kwargs)
        return real_create_engine(url, **kwargs)

    monkeypatch.setattr(database, "create_engine", capture_create_engine)
    for role in ("API", "CALLBACK", "WORKER", "MIGRATE"):
        monkeypatch.setenv(
            f"RAFIQ_{role}_DATABASE_URL", "postgresql+psycopg://u:p@db.example:5432/rafiq?sslmode=require",
        )

    for mode, role, expected_timeout, listens in (
        ("local-live", "api", "-c statement_timeout=15000", True),
        ("local-live", "callback", "-c statement_timeout=15000", True),
        # Other roles keep the limits that bootstrap-supabase.sql sets, and migrations stay unlimited.
        ("local-live", "worker", "-c statement_timeout=5000", False),
        ("local-live", "migrate", "-c statement_timeout=5000", False),
        ("local-fixture", "api", "-c statement_timeout=5000", False),
    ):
        monkeypatch.setenv("RAFIQ_MODE", mode)
        engine = database.engine_for(role)
        assert captured[-1]["connect_args"]["options"] == expected_timeout
        assert database.event.contains(engine, "connect", database.set_local_live_timeouts) is listens


@pytest.mark.parametrize("autocommit", (False, True))
def test_local_live_timeout_listener_leaves_the_connection_idle(autocommit):
    from fixture.database import set_local_live_timeouts

    calls = []

    class Cursor:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def execute(self, statement):
            calls.append(statement)

    class Connection:
        def __init__(self):
            self.autocommit = autocommit

        def cursor(self):
            return Cursor()

        def commit(self):
            calls.append("commit")

    set_local_live_timeouts(Connection(), None)
    assert calls == [
        "SET statement_timeout = 15000", "SET idle_in_transaction_session_timeout = 60000",
    ] + ([] if autocommit else ["commit"])


def test_local_live_ends_an_abandoned_transaction_that_holds_a_drivers_lock(monkeypatch):
    import fixture.database as database

    monkeypatch.setattr(database, "LOCAL_LIVE_IDLE_TRANSACTION_TIMEOUT_MS", 300)
    abandoned = database.engine_for("api")
    database.event.listen(abandoned, "connect", database.set_local_live_timeouts)
    waiting = database.engine_for("api")
    lock = text("SELECT pg_advisory_xact_lock(224001)")
    try:
        # Like a dropped network, this leaves the transaction open with nobody to finish it.
        connection = abandoned.connect()
        connection.execute(lock)
        with waiting.begin() as other:
            assert not other.execute(text("SELECT pg_try_advisory_xact_lock(224001)")).scalar_one()
        with waiting.begin() as other:
            other.execute(text("SET LOCAL statement_timeout = 3000"))
            other.execute(lock)
        connection.invalidate()
        connection.close()
    finally:
        abandoned.dispose()
        waiting.dispose()


def test_verified_identity_fetches_clerk_session_and_user_in_parallel():
    from threading import Barrier
    from fixture.accounts import verified_identity

    private_key, public_pem = _rsa_pair()
    settings = AccountSettings.from_environment({
        "RAFIQ_MODE": "local-live",
        "RAFIQ_WEB_ORIGIN": LOCAL_WEB,
        "CLERK_ISSUER": CLERK_DEV_ISSUER,
        "CLERK_JWT_KEY": public_pem,
        "CLERK_SECRET_KEY": "sk_test_parallel_check",
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
    })
    subject = f"user_{uuid4().hex}"
    sid = f"sess_{uuid4().hex}"
    now = int(time())
    token = jwt.encode({
        "iss": CLERK_DEV_ISSUER, "azp": LOCAL_WEB, "sub": subject, "sid": sid,
        "iat": now, "nbf": now - 1, "exp": now + 60,
    }, private_key, algorithm="RS256")
    # Both requests must be in flight together or the barrier times out.
    both_in_flight = Barrier(2, timeout=2.0)

    def handler(request: httpx.Request) -> httpx.Response:
        both_in_flight.wait()
        if request.url.path.endswith(f"/sessions/{sid}"):
            return httpx.Response(200, json={"id": sid, "user_id": subject, "status": "active", "created_at": now * 1000})
        if request.url.path.endswith(f"/users/{subject}"):
            return httpx.Response(200, json={
                "id": subject, "banned": False, "locked": False, "primary_email_address_id": "idn_1",
                "email_addresses": [{"id": "idn_1", "email_address": "driver@example.net",
                                     "verification": {"status": "verified"}}],
            })
        return httpx.Response(404)

    with httpx.Client(transport=httpx.MockTransport(handler), base_url="https://api.clerk.com/v1/") as clerk:
        identity = verified_identity(f"Bearer {token}", settings, clerk)
    assert identity.subject == subject
    assert identity.email == "driver@example.net"


def test_account_access_stays_within_round_trip_budget(accounts, published_conditions):
    from sqlalchemy import event
    from test_sessions import admitted_driver

    client, identity, engine = accounts
    driver, _ = admitted_driver(client, identity)
    # Warm up driver account so this measures the steady-state path.
    assert client.get("/api/v1/account", headers=driver).status_code == 200

    statements = []

    def count(_conn, _cursor, statement, _params, _context, _many):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", count)
    try:
        statements.clear()
        assert client.get("/api/v1/account", headers=driver).status_code == 200
        # Existing driver account check must stay at <= 3 SQL round trips (was 13).
        assert len(statements) <= 3, f"Expected <= 3 statements for GET /account, got {len(statements)}"
    finally:
        event.remove(engine, "before_cursor_execute", count)
