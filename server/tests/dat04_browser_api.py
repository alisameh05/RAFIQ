"""Serve authenticated durable fixtures to the isolated Playwright run."""

from base64 import urlsafe_b64encode
from collections import deque
from contextlib import ExitStack
from dataclasses import dataclass, field
from hashlib import sha256
import json
import logging
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from os import environ, getenv, urandom
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Lock
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import pytest
import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
from sqlalchemy import text

from fixture.analytics import ValidatedAnalytics
from fixture.benchmark_publication import read_benchmark
from fixture.chat_adapters import (
    DEFAULT_TEST_DISCLOSURE,
    DEFAULT_TEST_DISCLOSURE_VERSION,
    LocalTestChatAdapter,
    ProviderLinkExpired,
)
from fixture.lifecycle_operator import begin_recovery, reopen_reads, replay_batch
from fixture.mcp_local import create_app as create_mcp_app
from fixture.studies import APPROVAL_ENVIRONMENT, FORMAT_ID
from resend_fixture import ResendInbox, resend_receipt
from test_accounts import accounts, published_conditions
from test_clips import (
    CLIPS, admitted_session, clip_registration, enable_recording, padded_webm, register_incident,
)
from test_emergency_dispatch import signed_receipt
from test_session_analytics import finalized_fixture
from test_sessions import SESSIONS, VERSIONS, admitted_driver, start_body
from test_sync import DEVICE_KEYS, registration, sync_item, token
from test_what_if_sources import retained_session


class BrowserRecipient:
    def __init__(self):
        self.owners = set()
        self._calls = []
        self._lock = Lock()
        self._clock_offset = timedelta()

    def now(self):
        with self._lock:
            return datetime.now(timezone.utc) + self._clock_offset

    def expire_sequences(self, expired):
        with self._lock:
            self._clock_offset = timedelta(seconds=120 if expired else 0)

    def allows_driver(self, owner):
        return owner in self.owners

    def accepts(self, channel, destination):
        return (channel, destination) in {
            ("email", "eme03-browser@example.net"), ("email", "eme03-fallback@example.net"),
            ("email", "eme03-outcomes@example.net"),
        }

    def send(self, *, attempt_id, session_id, channel, destination, message):
        if not self.accepts(channel, destination):
            raise ValueError("Synthetic destination unavailable")
        with self._lock:
            self._calls.append({
                "channel": channel, "attemptId": str(attempt_id), "sessionId": str(session_id),
                "recipient": "fallback" if destination == "eme03-fallback@example.net" else "primary",
                "fixedMessage": (message.startswith("RAFIQ observed sustained signs of drowsiness")
                                 and message.endswith("Location unavailable.")),
            })

    def record_email(self, message):
        destination, = message["to"]
        if not self.accepts("email", destination):
            raise AssertionError("Resend received a destination outside the synthetic allowlist")
        with self._lock:
            self._calls.append({
                "channel": "email", "email": message,
                "recipient": "fallback" if destination == "eme03-fallback@example.net" else "primary",
                "fixedMessage": message["text"].startswith("RAFIQ observed sustained signs of drowsiness"),
            })

    def email(self, index):
        with self._lock:
            if 0 <= index < len(self._calls):
                return self._calls[index].get("email")
        return None

    def evidence(self):
        with self._lock:
            return [{key: row[key] for key in ("channel", "recipient", "fixedMessage")} for row in self._calls]

    def receipt(self, client, index, state):
        with self._lock:
            if not 0 <= index < len(self._calls):
                return 404
            row = self._calls[index]
        if row["channel"] == "email":
            kind = {"accepted": "email.sent", "delivered": "email.delivered", "failed": "email.bounced"}[state]
            response = resend_receipt(client, row["email"], kind, self.now())
            return 204 if response.status_code == 200 else response.status_code
        return signed_receipt(client, session=row["sessionId"], attempt=row, occurred=self.now(), state=state).status_code


@pytest.fixture
def synthetic_recipient():
    return BrowserRecipient()


@pytest.fixture
def resend_inbox(synthetic_recipient):
    class BrowserInbox(ResendInbox):
        def receive(self, request):
            response = super().receive(request)
            message_id = response.json()["id"]
            message = next(message for message in self.messages if message["id"] == message_id)
            synthetic_recipient.record_email(message)
            if message["to"] == ["eme03-outcomes@example.net"]:
                raise httpx.ReadTimeout("Synthetic Resend reply lost")
            return response

    inbox = BrowserInbox()
    with inbox.http:
        yield inbox


class MemoryLogCapture(logging.Handler):
    def __init__(self, maxlen: int = 2000):
        super().__init__(level=logging.DEBUG)
        self._records: deque[str] = deque(maxlen=maxlen)
        self._lock = Lock()

    def emit(self, record: logging.LogRecord) -> None:
        try:
            rendered = self.format(record)
        except Exception:
            rendered = str(record.getMessage())
        with self._lock:
            self._records.append(rendered)

    def lines(self) -> list[str]:
        with self._lock:
            return list(self._records)

    def clear(self) -> None:
        with self._lock:
            self._records.clear()


@dataclass
class SendController:
    hold: bool = False
    expire: bool = False
    held: bool = False
    entered: Event = field(default_factory=Event)
    release: Event = field(default_factory=Event)

    def __post_init__(self) -> None:
        self.release.set()


def _setup_j7_mcp(j7_stack: ExitStack) -> tuple[str, TestClient, TestClient]:
    mcp_dir = j7_stack.enter_context(TemporaryDirectory())
    mcp_origin = "http://127.0.0.1:8765"
    mcp_app = create_mcp_app(mcp_origin, Path(mcp_dir) / "j7_mcp.sqlite3")
    mcp_client_a = j7_stack.enter_context(TestClient(mcp_app, base_url=mcp_origin))
    mcp_client_b = j7_stack.enter_context(TestClient(mcp_app, base_url=mcp_origin))
    assert mcp_client_a.post(
        "/sign-in",
        data={"driver": "driver-a", "continue": "/account/connections"},
        headers={"Origin": mcp_origin},
        follow_redirects=False,
    ).status_code == 303
    verifier = "j7-valid-pkce-verifier-for-reference-client-01"
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    auth_resp = mcp_client_a.get(
        "/oauth/authorize",
        params={
            "client_id": "https://reference-client.example/metadata.json",
            "redirect_uri": "http://127.0.0.1:8766/callback",
            "response_type": "code",
            "state": "j7-mcp-state",
            "code_challenge_method": "S256",
            "code_challenge": challenge,
            "resource": mcp_origin + "/mcp",
            "scope": "driving:read reports:author",
        },
        follow_redirects=False,
    )
    assert auth_resp.status_code == 303
    assert mcp_client_a.post(
        auth_resp.headers["location"],
        data={"decision": "allow", "scope": ["driving:read", "reports:author"], "attempt": "0"},
        headers={"Origin": mcp_origin},
        follow_redirects=False,
    ).status_code == 303
    assert mcp_client_b.post(
        "/sign-in",
        data={"driver": "driver-b", "continue": "/account/connections"},
        headers={"Origin": mcp_origin},
        follow_redirects=False,
    ).status_code == 303
    return mcp_origin, mcp_client_a, mcp_client_b


def _j7_restore_drill(client, engine, owner_a: str, owner_b: str, headers_a: dict[str, str], disclosure_version: str):
    with engine.begin() as conn:
        snapshot = {}
        for table, where in (
            ("driver_accounts", "id IN (:a, :b)"),
            ("device_keys", "driver_id IN (:a, :b)"),
            ("sessions", "driver_id IN (:a, :b)"),
            ("chat_connections", "driver_id IN (:a, :b)"),
            ("chat_link_states", "driver_id IN (:a, :b) AND consumed_at IS NULL"),
        ):
            snapshot[table] = conn.execute(text(f"""
                SELECT row_to_json(record) FROM rafiq_fixture.{table} record WHERE {where}
            """), {"a": owner_a, "b": owner_b}).scalars().all()

    assert client.put(
        "/api/v1/connections/chat/chatgpt/consent",
        headers=headers_a,
        json={"decision": "revoke", "disclosureVersion": disclosure_version},
    ).status_code == 200

    begin_recovery(engine)
    try:
        with engine.begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
            for table, col in (
                ("chat_link_states", "driver_id"),
                ("chat_connections", "driver_id"),
                ("sessions", "driver_id"),
                ("device_keys", "driver_id"),
                ("driver_accounts", "id"),
            ):
                conn.execute(
                    text(f"DELETE FROM rafiq_fixture.{table} WHERE {col} IN (:a, :b)"),
                    {"a": owner_a, "b": owner_b},
                )
            for table in ("driver_accounts", "device_keys", "sessions", "chat_connections", "chat_link_states"):
                for row in snapshot[table]:
                    conn.execute(text(f"""
                        INSERT INTO rafiq_fixture.{table}
                        SELECT * FROM json_populate_record(NULL::rafiq_fixture.{table}, CAST(:row AS json))
                        ON CONFLICT DO NOTHING
                    """), {"row": json.dumps(row)})
    finally:
        while replay_batch(engine, limit=100):
            pass
        reopen_reads(engine)
    return client.get("/api/v1/connections/chat", headers=headers_a).json()


@pytest.fixture
def chat_adapter():
    return LocalTestChatAdapter(qualified_providers=set())


def test_serve_dat04_browser(accounts, published_conditions, synthetic_recipient, chat_adapter):
    client, identity, engine = accounts
    log_capture = MemoryLogCapture()
    root_logger = logging.getLogger()
    previous_log_level = root_logger.level
    root_logger.setLevel(logging.DEBUG)
    root_logger.addHandler(log_capture)

    def credentials():
        return identity(claims={"exp": int(datetime.now(timezone.utc).timestamp()) + 300})

    subject_a, credentials_a = credentials()
    headers_a, owner_a = admitted_driver(client, lambda: (subject_a, credentials_a))
    headers_b, _ = admitted_driver(client, credentials)
    consent = enable_recording(client, headers_a)
    started = datetime.now(timezone.utc).replace(microsecond=123456) - timedelta(minutes=5)
    finished = started + timedelta(seconds=30)
    ids = sorted(str(uuid4()) for _ in range(26))
    oldest, driver_b_session = ids[0], str(uuid4())
    device = uuid4()
    raw_key = b"t" * 32
    key = registration(device, raw_key=raw_key)

    def start(session_id, headers, when, device_id=None):
        body = start_body(device=device_id, startedAt=when.isoformat())
        if session_id == oldest:
            body["readiness"]["recordingDecision"] = "granted"
            body["consentRevision"] = consent["revision"]
        response = client.put(f"{SESSIONS}/{session_id}", headers=headers,
                              json=body)
        assert response.status_code == 201, response.json()

    for session_id in ids:
        start(session_id, headers_a, started, device if session_id == oldest else None)
    start(driver_b_session, headers_b, started)
    assert client.put(DEVICE_KEYS, headers=headers_a, json=key).status_code == 200
    path = f"{SESSIONS}/{oldest}"
    def evidence_item(kind, **fields):
        return {"itemId": str(uuid4()), "sessionId": oldest, "schemaVersion": "local-item-1",
                "versions": VERSIONS, "captureTime": started.isoformat(), "kind": kind, **fields}

    observation = evidence_item("observationInterval", startMs=0, endMs=12000, status="usable",
                                reason=None, observableBehaviors=["drowsiness", "phoneUse"])
    drowsiness = evidence_item("detection", behavior="drowsiness", startMs=3000, endMs=6000,
                               confidence=0.9, measurementRefs=[])
    phone_use = evidence_item("detection", behavior="phoneUse", startMs=5000, endMs=8000,
                               confidence=0.8, measurementRefs=[])
    detection_ids = [drowsiness["itemId"], phone_use["itemId"]]
    incident = evidence_item("incident", startMs=3000, endMs=8000, detectionIds=detection_ids)
    warning = evidence_item("warning", incidentId=incident["itemId"], detectionIds=detection_ids,
                            level=2, atMs=6000)
    evidence = [observation, drowsiness, phone_use, incident, warning]

    def sync_envelope(item):
        aad = json.dumps({"ownerId": owner_a, "sessionId": oldest, "deviceId": str(device),
                          "keyId": key["keyId"], "itemId": item["itemId"]}, separators=(",", ":")).encode()
        iv = urandom(12)
        ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(item).encode(), aad)
        payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
        envelope = sync_item(item["itemId"], payload=payload, end_ms=item.get("endMs", item.get("atMs")))
        return {**envelope, "kind": item["kind"]}

    recorded = client.put(f"{path}/sync", headers=headers_a, json={
        "keyId": key["keyId"], "items": [sync_envelope(item) for item in evidence],
    })
    assert recorded.status_code == 200, recorded.json()
    assert [receipt["status"] for receipt in recorded.json()["receipts"]] == ["committed"] * len(evidence)
    assert client.put(f"{path}/finalization", headers=headers_a, json={
        "kind": "normal", "endedAt": finished.isoformat(), "elapsedMs": 30000,
        "requiredItemIds": [item["itemId"] for item in evidence],
    }).status_code == 200

    # Publish a synthetic validated result through the same fixture runtime role
    # used by the existing analytics contract tests.
    provenance = {
        "inputRevision": "dat04-browser-1", "methodVersion": "fixture-1",
        "analysisVersion": "fixture-1", "observationUnit": "session", "seed": None,
        "validation": {"independentRerun": True, "matchingCounts": True, "maxAbsoluteError": 0.0,
                       "reviewer": "fixture-reviewer", "reviewedAt": finished.isoformat(),
                       "publicationRevision": "fixture-1"},
    }
    result = {
        "sessionId": oldest, "versions": VERSIONS, "provenance": provenance, "behaviors": ["drowsiness"],
        "metrics": [{"code": "monitoredMs", "value": 12000.0, "unit": "ms", "denominator": None}],
        "limitations": [],
    }
    result = ValidatedAnalytics.model_validate(result).model_dump(mode="json")
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject_a})
        connection.execute(text("UPDATE rafiq_fixture.sessions SET state = 'syncing' WHERE id = :session"),
                           {"session": ids[-1]})
        connection.execute(text("""
            UPDATE rafiq_fixture.sessions SET analytics_state = 'ready' WHERE id = :session
        """), {"session": oldest})
        connection.execute(text("""
            INSERT INTO rafiq_fixture.analytics_results (session_id, driver_id, versions, provenance, result)
            VALUES (:session, :owner, CAST(:versions AS jsonb), CAST(:provenance AS jsonb), CAST(:result AS jsonb))
        """), {"session": oldest, "owner": owner_a, "versions": json.dumps(VERSIONS),
               "provenance": json.dumps(result["provenance"]), "result": json.dumps(result)})

    assert client.get(f"{path}/analytics", headers=headers_a).json()["state"] == "ready"
    incident_id = incident["itemId"]
    clip_id = str(uuid4())
    clip_path = f"{CLIPS}/{clip_id}"
    incident_path = f"{path}/incidents/{incident_id}"
    registered = client.put(incident_path, headers=headers_a,
                            params={"behaviors": "drowsiness,phoneUse", "startMs": 3000})
    assert registered.status_code == 200, registered.content
    lifecycle_a, lifecycle_owner = admitted_driver(client, credentials)
    lifecycle_b, lifecycle_other = admitted_driver(client, credentials)
    lifecycle_consent = enable_recording(client, lifecycle_a)["revision"]
    lifecycle_session = admitted_session(client, lifecycle_a, consent=lifecycle_consent)
    lifecycle_survivor = admitted_session(client, lifecycle_b, recording=False)
    lifecycle_incident, lifecycle_clip = str(uuid4()), str(uuid4())
    register_incident(client, lifecycle_a, lifecycle_session, lifecycle_incident)
    lifecycle_clip_path = f"{CLIPS}/{lifecycle_clip}"
    assert client.put(lifecycle_clip_path, headers=lifecycle_a,
                      json=clip_registration(lifecycle_incident, lifecycle_consent)).status_code == 201
    assert client.put(lifecycle_clip_path + "/content", content=padded_webm(),
                      headers={**lifecycle_a, "Content-Type": "video/webm"}).status_code == 200
    analytics_a, analytics_owner_a = admitted_driver(client, credentials)
    analytics_b, analytics_owner_b = admitted_driver(client, credentials)
    studio_a, _ = admitted_driver(client, credentials)
    studio_b, _ = admitted_driver(client, credentials)
    replay_a, replay_owner = admitted_driver(client, credentials)
    replay_b, _ = admitted_driver(client, credentials)
    j4_a, j4_owner_a = admitted_driver(client, credentials)
    j4_b, _ = admitted_driver(client, credentials)
    j4_lock = Lock()
    j4_state: dict[str, object] = {}
    j7_lock = Lock()
    j7_state: dict[str, object] = {}
    j7_stack = ExitStack()
    j7_send_lock = Lock()
    j7_send_ctrl = SendController()
    benchmark_mode = "approved"
    withheld_dir = TemporaryDirectory()
    withheld_registry = Path(withheld_dir.name) / "benchmark_releases.json"
    withheld_registry.write_text(json.dumps({
        "current": "synthetic-controlled-release-v1",
        "releases": {"synthetic-controlled-release-v1": {"state": "withheld"}},
    }), encoding="utf-8")

    def setup_j4():
        with j4_lock:
            if j4_state:
                return j4_state["fixture"]
            j4_consent = enable_recording(client, j4_a, behaviors=["drowsiness", "phoneUse"])
            j4_device = uuid4()
            j4_raw_key = b"j" * 32
            j4_key = registration(j4_device, raw_key=j4_raw_key)
            assert client.put(DEVICE_KEYS, headers=j4_a, json=j4_key).status_code == 200
            base_now = datetime.now(timezone.utc)
            yesterday_10 = (base_now - timedelta(days=1)).replace(hour=10, minute=0, second=0, microsecond=0)
            yesterday_12 = yesterday_10 + timedelta(hours=2)
            two_days_ago = yesterday_10 - timedelta(days=1)
            ten_days_ago = (base_now - timedelta(days=10)).replace(hour=12, minute=0, second=0, microsecond=0)

            def create_session(session_started, elapsed_ms, specs, *, finalize=True, clip_incident=None):
                session_id = str(uuid4())
                body = start_body(device=j4_device, startedAt=session_started.isoformat())
                if clip_incident is not None:
                    body["readiness"]["recordingDecision"] = "granted"
                    body["consentRevision"] = j4_consent["revision"]
                assert client.put(f"{SESSIONS}/{session_id}", headers=j4_a, json=body).status_code == 201
                items = []
                envelopes = []
                for spec in specs:
                    item_id = str(uuid4())
                    item = {"itemId": item_id, "sessionId": session_id, "schemaVersion": "local-item-1",
                            "versions": VERSIONS, "captureTime": session_started.isoformat(), **spec}
                    if "presetId" in item:
                        item_id = item.pop("presetId")
                        item["itemId"] = item_id
                    items.append(item)
                    aad = json.dumps({"ownerId": j4_owner_a, "sessionId": session_id, "deviceId": str(j4_device),
                                      "keyId": j4_key["keyId"], "itemId": item_id}, separators=(",", ":")).encode()
                    iv = urandom(12)
                    ciphertext = AESGCM(j4_raw_key).encrypt(iv, json.dumps(item).encode(), aad)
                    payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
                    envelopes.append({**sync_item(item_id, payload=payload, end_ms=item.get("endMs", item.get("atMs"))),
                                      "kind": item["kind"]})
                synced = client.put(f"{SESSIONS}/{session_id}/sync", headers=j4_a,
                                    json={"keyId": j4_key["keyId"], "ending": not finalize, "items": envelopes})
                assert synced.status_code == 200, synced.json()
                assert all(row["status"] == "committed" for row in synced.json()["receipts"])
                if finalize:
                    ended_at = session_started + timedelta(milliseconds=elapsed_ms)
                    finalized = client.put(f"{SESSIONS}/{session_id}/finalization", headers=j4_a, json={
                        "kind": "normal", "endedAt": ended_at.isoformat(), "elapsedMs": elapsed_ms,
                        "requiredItemIds": [row["itemId"] for row in envelopes],
                    })
                    assert finalized.status_code == 200, finalized.json()
                    started_job = client.post(f"{SESSIONS}/{session_id}/analytics",
                                              headers={**j4_a, "Idempotency-Key": str(uuid4())},
                                              json={"schemaVersion": 1})
                    assert started_job.status_code == 202, started_job.json()
                    if clip_incident is not None:
                        reg = client.put(f"{SESSIONS}/{session_id}/incidents/{clip_incident}", headers=j4_a,
                                         params={"behaviors": "drowsiness", "startMs": 70000})
                        assert reg.status_code == 200, reg.content
                return session_id, items, envelopes, session_started

            clip_started = base_now - timedelta(minutes=5)
            clip_d1, clip_p1, clip_d2 = str(uuid4()), str(uuid4()), str(uuid4())
            clip_inc1, clip_inc2 = str(uuid4()), str(uuid4())
            clip_specs = [
                {"kind": "observationInterval", "startMs": 0, "endMs": 810000, "status": "usable",
                 "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
                {"kind": "observationInterval", "startMs": 810000, "endMs": 860000, "status": "deliberatePause",
                 "reason": "Deliberate pause", "observableBehaviors": []},
                {"kind": "observationInterval", "startMs": 860000, "endMs": 950000, "status": "observationLoss",
                 "reason": "cameraLost", "observableBehaviors": []},
                {"presetId": clip_d1, "kind": "detection", "behavior": "drowsiness", "startMs": 20000,
                 "endMs": 50000, "confidence": 0.92, "measurementRefs": []},
                {"presetId": clip_p1, "kind": "detection", "behavior": "phoneUse", "startMs": 40000,
                 "endMs": 60000, "confidence": 0.85, "measurementRefs": []},
                {"presetId": clip_d2, "kind": "detection", "behavior": "drowsiness", "startMs": 70000,
                 "endMs": 80000, "confidence": 0.88, "measurementRefs": []},
                {"presetId": clip_inc1, "kind": "incident", "startMs": 20000, "endMs": 60000,
                 "detectionIds": [clip_d1, clip_p1]},
                {"presetId": clip_inc2, "kind": "incident", "startMs": 70000, "endMs": 80000,
                 "detectionIds": [clip_d2]},
                {"kind": "warning", "incidentId": clip_inc1, "detectionIds": [clip_d1, clip_p1],
                 "level": 1, "atMs": 41000},
                {"kind": "warning", "incidentId": clip_inc2, "detectionIds": [clip_d2],
                 "level": 1, "atMs": 71000},
            ]
            clip_session_id, clip_items, _, _ = create_session(
                clip_started, 950000, clip_specs, clip_incident=clip_inc2,
            )

            fifteen_d1, fifteen_p1, fifteen_d2 = str(uuid4()), str(uuid4()), str(uuid4())
            fifteen_inc1, fifteen_inc2 = str(uuid4()), str(uuid4())
            fifteen_specs = [
                {"kind": "observationInterval", "startMs": 0, "endMs": 810000, "status": "usable",
                 "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
                {"kind": "observationInterval", "startMs": 810000, "endMs": 860000, "status": "deliberatePause",
                 "reason": "Deliberate pause", "observableBehaviors": []},
                {"kind": "observationInterval", "startMs": 860000, "endMs": 950000, "status": "observationLoss",
                 "reason": "cameraLost", "observableBehaviors": []},
                {"presetId": fifteen_d1, "kind": "detection", "behavior": "drowsiness", "startMs": 20000,
                 "endMs": 50000, "confidence": 0.92, "measurementRefs": []},
                {"presetId": fifteen_p1, "kind": "detection", "behavior": "phoneUse", "startMs": 40000,
                 "endMs": 60000, "confidence": 0.85, "measurementRefs": []},
                {"presetId": fifteen_d2, "kind": "detection", "behavior": "drowsiness", "startMs": 70000,
                 "endMs": 80000, "confidence": 0.88, "measurementRefs": []},
                {"presetId": fifteen_inc1, "kind": "incident", "startMs": 20000, "endMs": 60000,
                 "detectionIds": [fifteen_d1, fifteen_p1]},
                {"presetId": fifteen_inc2, "kind": "incident", "startMs": 70000, "endMs": 80000,
                 "detectionIds": [fifteen_d2]},
                {"kind": "warning", "incidentId": fifteen_inc1, "detectionIds": [fifteen_d1, fifteen_p1],
                 "level": 1, "atMs": 41000},
                {"kind": "warning", "incidentId": fifteen_inc2, "detectionIds": [fifteen_d2],
                 "level": 1, "atMs": 71000},
            ]
            fifteen_id, fifteen_items, _, _ = create_session(yesterday_10, 950000, fifteen_specs)

            thirty_d1, thirty_p1, thirty_inc = str(uuid4()), str(uuid4()), str(uuid4())
            thirty_specs = [
                {"kind": "observationInterval", "startMs": 0, "endMs": 1800000, "status": "usable",
                 "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
                {"presetId": thirty_d1, "kind": "detection", "behavior": "drowsiness", "startMs": 20000,
                 "endMs": 50000, "confidence": 0.9, "measurementRefs": []},
                {"presetId": thirty_p1, "kind": "detection", "behavior": "phoneUse", "startMs": 40000,
                 "endMs": 60000, "confidence": 0.8, "measurementRefs": []},
                {"presetId": thirty_inc, "kind": "incident", "startMs": 20000, "endMs": 60000,
                 "detectionIds": [thirty_d1, thirty_p1]},
                {"kind": "warning", "incidentId": thirty_inc, "detectionIds": [thirty_d1, thirty_p1],
                 "level": 1, "atMs": 41000},
            ]
            thirty_id, thirty_items, _, _ = create_session(yesterday_12, 1800000, thirty_specs)

            prior_eligible_id, _, _, _ = create_session(two_days_ago, 900000, [
                {"kind": "observationInterval", "startMs": 0, "endMs": 810000, "status": "usable",
                 "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
                {"kind": "observationInterval", "startMs": 810000, "endMs": 900000, "status": "observationLoss",
                 "reason": "poorLight", "observableBehaviors": []},
            ])
            prior_low_cov_id, _, _, _ = create_session(ten_days_ago, 900000, [
                {"kind": "observationInterval", "startMs": 0, "endMs": 720000, "status": "usable",
                 "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
                {"kind": "observationInterval", "startMs": 720000, "endMs": 900000, "status": "observationLoss",
                 "reason": "poorLight", "observableBehaviors": []},
            ])
            newer_started = datetime.now(timezone.utc) - timedelta(minutes=1)
            newer_id, newer_items, newer_envelopes, _ = create_session(newer_started, 900000, [
                {"kind": "observationInterval", "startMs": 0, "endMs": 900000, "status": "usable",
                 "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
            ], finalize=False)

            deadline = monotonic() + 30
            for ready_id in (clip_session_id, fifteen_id, thirty_id, prior_eligible_id, prior_low_cov_id):
                while True:
                    status = client.get(f"{SESSIONS}/{ready_id}/analytics", headers=j4_a).json()
                    if status["state"] == "ready":
                        break
                    assert monotonic() < deadline, f"Timed out waiting for R job on {ready_id}: {status}"
                    sleep(0.25)

            j4_clip_id = str(uuid4())
            j4_fixture = {
                "yesterdayDate": yesterday_10.date().isoformat(),
                "twoDaysAgoDate": two_days_ago.date().isoformat(),
                "storage": {"ownerId": j4_owner_a, "dataKey": token(j4_raw_key), **j4_key},
                "clipSession": {
                    "sessionId": clip_session_id, "record": client.get(f"{SESSIONS}/{clip_session_id}", headers=j4_a).json(),
                    "evidence": clip_items, "missingMediaIncidentId": clip_inc1,
                    "clipIncidentId": clip_inc2, "clipId": j4_clip_id,
                    "capturedAt": (clip_started + timedelta(seconds=72)).isoformat(),
                },
                "fifteen": {
                    "sessionId": fifteen_id, "record": client.get(f"{SESSIONS}/{fifteen_id}", headers=j4_a).json(),
                    "evidence": fifteen_items, "incidentId": fifteen_inc1,
                },
                "thirty": {
                    "sessionId": thirty_id, "record": client.get(f"{SESSIONS}/{thirty_id}", headers=j4_a).json(),
                    "evidence": thirty_items, "incidentId": thirty_inc,
                },
                "priorEligibleId": prior_eligible_id,
                "priorLowCovId": prior_low_cov_id,
                "newerId": newer_id,
            }
            j4_state["fixture"] = j4_fixture
            j4_state["newer"] = {
                "id": newer_id, "started": newer_started, "items": newer_envelopes,
                "consentRevision": j4_consent["revision"], "fifteenStarted": yesterday_10,
            }
            return j4_fixture
    fixture = {
        "replaySession": retained_session(client, replay_a, replay_owner),
        "analytics": {
            "a": finalized_fixture(client, analytics_a, analytics_owner_a).split("/")[-2],
            "b": finalized_fixture(client, analytics_b, analytics_owner_b).split("/")[-2],
        },
        "privateRecord": client.get(path, headers=headers_a).json(),
        "driverBSessionId": driver_b_session,
        "storage": {"ownerId": owner_a, "dataKey": token(raw_key), **key},
        "evidence": evidence,
        "clipId": clip_id,
        "incidentId": incident_id,
        "capturedAt": (started + timedelta(seconds=2)).isoformat(),
        "lifecycle": {"owner": lifecycle_owner, "other": lifecycle_other, "session": lifecycle_session,
                      "survivor": lifecycle_survivor, "incident": lifecycle_incident, "clip": lifecycle_clip},
    }
    emergency_a, _ = admitted_driver(client, credentials)
    emergency_b, _ = admitted_driver(client, credentials)
    supervision_a, _ = admitted_driver(client, credentials)
    supervision_b, _ = admitted_driver(client, credentials)
    dispatch_a, dispatch_owner = admitted_driver(client, credentials)
    dispatch_b, _ = admitted_driver(client, credentials)
    outcomes_a, outcomes_owner = admitted_driver(client, credentials)
    assert client.patch("/api/v1/account", headers=dispatch_a, json={
        "displayName": "Synthetic " + "A" * 80,
    }).status_code == 200
    synthetic_recipient.owners.update((UUID(dispatch_owner), UUID(outcomes_owner)))
    contact = client.put(f"/api/v1/emergency/contacts/{uuid4()}", headers=dispatch_a, json={
        "name": "Synthetic Contact", "email": "eme03-browser@example.net",
    })
    assert contact.status_code == 201
    for headers, primary_email in ((dispatch_a, None), (outcomes_a, "eme03-outcomes@example.net")):
        if primary_email:
            primary = client.put(f"/api/v1/emergency/contacts/{uuid4()}", headers=headers, json={
                "name": "Synthetic Contact", "email": primary_email,
            })
            assert primary.status_code == 201
        fallback = client.put(f"/api/v1/emergency/contacts/{uuid4()}", headers=headers, json={
            "name": "Synthetic Fallback", "email": "eme03-fallback@example.net",
        })
        assert fallback.status_code == 201
    credentials_by_driver = {
        "analytics-a": analytics_a, "analytics-b": analytics_b,
        "studio-a": studio_a, "studio-b": studio_b,
        "replay-a": replay_a, "replay-b": replay_b,
        "a": headers_a, "b": headers_b, "lifecycle-a": lifecycle_a, "lifecycle-b": lifecycle_b,
        "emergency-a": emergency_a, "emergency-b": emergency_b,
        "supervision-a": supervision_a, "supervision-b": supervision_b,
        "dispatch-a": dispatch_a, "dispatch-b": dispatch_b, "outcomes-a": outcomes_a,
        "j4-a": j4_a, "j4-b": j4_b,
    }

    def j7_credentials(subject: str | None = None):
        return identity(subject=subject, claims={"exp": int(datetime.now(timezone.utc).timestamp()) + 1800})

    def setup_j7():
        with j7_lock:
            if j7_state:
                return j7_state["fixture"]

            j7_subject_a, j7_a_headers = j7_credentials()
            j7_a_auth, j7_owner_a = admitted_driver(client, lambda: (j7_subject_a, j7_a_headers))
            _, j7_a_reauth = j7_credentials(subject=j7_subject_a)
            j7_subject_b, j7_b_headers = j7_credentials()
            j7_b_auth, j7_owner_b = admitted_driver(client, lambda: (j7_subject_b, j7_b_headers))
            j7_signup_subject, j7_signup_headers = j7_credentials()

            credentials_by_driver["j7-a"] = j7_a_auth
            credentials_by_driver["j7-a-reauth"] = j7_a_reauth
            credentials_by_driver["j7-b"] = j7_b_auth
            credentials_by_driver["j7-signup"] = j7_signup_headers

            assert client.patch("/api/v1/account", headers=j7_a_auth, json={
                "displayName": "Synthetic J7 Driver",
            }).status_code == 200
            assert client.put(f"/api/v1/emergency/contacts/{uuid4()}", headers=j7_a_auth, json={
                "name": "Private J7 Contact", "email": "j7-private-contact@example.net",
            }).status_code == 201

            j7_consent = enable_recording(client, j7_a_auth, behaviors=["drowsiness", "phoneUse"])
            j7_device_a = uuid4()
            j7_raw_key_a = b"7" * 32
            j7_key_a = registration(j7_device_a, raw_key=j7_raw_key_a)
            assert client.put(DEVICE_KEYS, headers=j7_a_auth, json=j7_key_a).status_code == 200

            j7_device_b = uuid4()
            j7_raw_key_b = b"8" * 32
            j7_key_b = registration(j7_device_b, raw_key=j7_raw_key_b)
            assert client.put(DEVICE_KEYS, headers=j7_b_auth, json=j7_key_b).status_code == 200

            base_now = datetime.now(timezone.utc)

            def create_j7_session(headers, owner_id, device_id, raw_key, key_obj, started_at, elapsed_ms, *,
                                  with_incident: bool = False, with_clip: bool = False, consent_rev: str | None = None):
                sid = str(uuid4())
                body = start_body(device=device_id, startedAt=started_at.isoformat())
                if with_clip and consent_rev is not None:
                    body["readiness"]["recordingDecision"] = "granted"
                    body["consentRevision"] = consent_rev
                assert client.put(f"{SESSIONS}/{sid}", headers=headers, json=body).status_code == 201
                specs: list[dict[str, object]] = [
                    {"kind": "observationInterval", "startMs": 0, "endMs": elapsed_ms - 10000,
                     "status": "usable", "reason": None, "observableBehaviors": ["drowsiness", "phoneUse"]},
                    {"kind": "observationInterval", "startMs": elapsed_ms - 10000, "endMs": elapsed_ms,
                     "status": "deliberatePause", "reason": "Deliberate pause", "observableBehaviors": []},
                    {"kind": "measurement", "atMs": 15000,
                     "samples": [{"atMs": 15000, "ear": 0.14, "rawSecretSample": "EXCLUDED_RAW_SERIES_J7"}]},
                ]
                inc_id = None
                if with_incident:
                    det_d = str(uuid4())
                    det_p = str(uuid4())
                    inc_id = str(uuid4())
                    specs.extend([
                        {"presetId": det_d, "kind": "detection", "behavior": "drowsiness",
                         "startMs": 20000, "endMs": 50000, "confidence": 0.92, "measurementRefs": []},
                        {"presetId": det_p, "kind": "detection", "behavior": "phoneUse",
                         "startMs": 40000, "endMs": 60000, "confidence": 0.85, "measurementRefs": []},
                        {"presetId": inc_id, "kind": "incident", "startMs": 20000, "endMs": 60000,
                         "detectionIds": [det_d, det_p]},
                        {"kind": "warning", "incidentId": inc_id, "detectionIds": [det_d, det_p],
                         "level": 1, "atMs": 41000},
                    ])
                envelopes = []
                for spec in specs:
                    item_id = str(spec.pop("presetId", None) or uuid4())
                    item = {
                        "itemId": item_id, "sessionId": sid, "schemaVersion": "local-item-1",
                        "versions": VERSIONS, "captureTime": started_at.isoformat(), **spec,
                    }
                    aad = json.dumps({
                        "ownerId": owner_id, "sessionId": sid, "deviceId": str(device_id),
                        "keyId": key_obj["keyId"], "itemId": item_id,
                    }, separators=(",", ":")).encode()
                    iv = urandom(12)
                    ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(item).encode(), aad)
                    payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
                    envelopes.append({
                        **sync_item(item_id, payload=payload, end_ms=item.get("endMs", item.get("atMs"))),
                        "kind": item["kind"],
                    })
                synced = client.put(f"{SESSIONS}/{sid}/sync", headers=headers, json={
                    "keyId": key_obj["keyId"], "ending": False, "items": envelopes,
                })
                assert synced.status_code == 200, synced.json()
                assert all(row["status"] == "committed" for row in synced.json()["receipts"])
                ended_at = started_at + timedelta(milliseconds=elapsed_ms)
                finalized = client.put(f"{SESSIONS}/{sid}/finalization", headers=headers, json={
                    "kind": "normal", "endedAt": ended_at.isoformat(), "elapsedMs": elapsed_ms,
                    "requiredItemIds": [row["itemId"] for row in envelopes],
                })
                assert finalized.status_code == 200, finalized.json()
                started_job = client.post(f"{SESSIONS}/{sid}/analytics",
                                          headers={**headers, "Idempotency-Key": str(uuid4())},
                                          json={"schemaVersion": 1})
                assert started_job.status_code == 202, started_job.json()
                if with_clip and inc_id is not None and consent_rev is not None:
                    assert client.put(f"{SESSIONS}/{sid}/incidents/{inc_id}", headers=headers,
                                      params={"behaviors": "drowsiness", "startMs": 20000}).status_code == 200
                    clip_id = str(uuid4())
                    reg = client.put(f"{CLIPS}/{clip_id}", headers=headers, json=clip_registration(
                        inc_id, consent_rev, capturedAt=(started_at + timedelta(seconds=20)).isoformat(),
                    ))
                    assert reg.status_code == 201, reg.json()
                    assert client.put(f"{CLIPS}/{clip_id}/content", headers={**headers, "Content-Type": "video/webm"},
                                      content=padded_webm()).status_code == 200
                return sid

            s1 = create_j7_session(j7_a_auth, j7_owner_a, j7_device_a, j7_raw_key_a, j7_key_a,
                                   base_now - timedelta(hours=3), 120000,
                                   with_incident=True, with_clip=True, consent_rev=j7_consent["revision"])
            s2 = create_j7_session(j7_a_auth, j7_owner_a, j7_device_a, j7_raw_key_a, j7_key_a,
                                   base_now - timedelta(days=2), 180000, with_incident=False)
            s_del = create_j7_session(j7_a_auth, j7_owner_a, j7_device_a, j7_raw_key_a, j7_key_a,
                                      base_now - timedelta(days=3), 60000, with_incident=False)
            s_exp = create_j7_session(j7_a_auth, j7_owner_a, j7_device_a, j7_raw_key_a, j7_key_a,
                                      base_now - timedelta(days=4), 60000, with_incident=False)
            s_b = create_j7_session(j7_b_auth, j7_owner_b, j7_device_b, j7_raw_key_b, j7_key_b,
                                    base_now - timedelta(hours=2), 120000, with_incident=True)

            deadline = monotonic() + 45
            for hdrs, sid in ((j7_a_auth, s1), (j7_a_auth, s2), (j7_a_auth, s_del), (j7_a_auth, s_exp), (j7_b_auth, s_b)):
                while True:
                    status = client.get(f"{SESSIONS}/{sid}/analytics", headers=hdrs).json()
                    if status["state"] == "ready":
                        break
                    job = status.get("job") or {}
                    if job.get("state") == "failed":
                        import traceback
                        from fixture.analytics_jobs import BEHAVIOR_ANALYSIS_VERSION, FORMAT_VERSION, METHOD_VERSION, canonical
                        from fixture.analytics_worker import prepare, run_r, validate_response, R_TIMEOUT_SECONDS
                        detail = ""
                        try:
                            with engine.begin() as conn:
                                row = conn.execute(text("""
                                    SELECT id, lease_generation, lease_until, input_revision, snapshot, scope
                                    FROM rafiq_fixture.session_analysis_jobs WHERE id = :id
                                """), {"id": job["jobId"]}).mappings().one()
                            prepared = prepare(row["snapshot"], row["input_revision"], row["scope"])
                            req = {
                                "schemaVersion": FORMAT_VERSION, "kind": "sessionDetail", "methodVersion": METHOD_VERSION,
                                "lease": {"jobId": str(row["id"]), "leaseGeneration": row["lease_generation"],
                                          "leaseExpiresAt": (row["lease_until"] or datetime.now(timezone.utc)).isoformat(),
                                          "inputRevision": row["input_revision"]},
                                "inputs": {"session": prepared[0], "filter": row["scope"]},
                            }
                            raw_r = run_r(canonical(req).encode(), R_TIMEOUT_SECONDS)
                            validate_response(
                                raw_r, req, prepared,
                                require_behavior_analysis="behaviorAnalysisVersion" in row["snapshot"]
                                and row["snapshot"]["behaviorAnalysisVersion"] == BEHAVIOR_ANALYSIS_VERSION,
                            )
                        except Exception:
                            detail = traceback.format_exc()
                        raise AssertionError(f"R job failed on {sid}: {status}\n{detail}")
                    assert monotonic() < deadline, f"Timed out waiting for R job on {sid}: {status}"
                    sleep(0.25)

            mcp_origin, mcp_client_a, mcp_client_b = _setup_j7_mcp(j7_stack)

            j7_fixture = {
                "j7A": {
                    "ownerId": j7_owner_a,
                    "subject": j7_subject_a,
                    "session1": s1,
                    "session2": s2,
                    "sessionDelete": s_del,
                    "sessionExpire": s_exp,
                },
                "j7B": {
                    "ownerId": j7_owner_b,
                    "subject": j7_subject_b,
                    "sessionB": s_b,
                },
                "j7Signup": {
                    "subject": j7_signup_subject,
                },
            }
            j7_state["fixture"] = j7_fixture
            j7_state["mcpOrigin"] = mcp_origin
            j7_state["mcpClientA"] = mcp_client_a
            j7_state["mcpClientB"] = mcp_client_b
            log_capture.clear()
            return j7_fixture

    def _on_j7_send(payload: dict[str, object]) -> str | None:
        provider = str(payload.get("provider"))
        with j7_send_lock:
            expire = j7_send_ctrl.expire
            hold = j7_send_ctrl.hold
            if expire:
                j7_send_ctrl.expire = False
            if hold:
                j7_send_ctrl.hold = False
                j7_send_ctrl.held = True
                j7_send_ctrl.entered.set()
        if expire:
            raise ProviderLinkExpired(provider)
        if hold:
            j7_send_ctrl.release.wait(timeout=15)
            with j7_send_lock:
                j7_send_ctrl.held = False
        return None

    class FixtureHandler(BaseHTTPRequestHandler):
        def send_content(self, status, content, headers=None):
            self.send_response(status)
            self.send_header("Content-Type", (headers or {}).get("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(content)))
            for name in ("Cache-Control", "Content-Disposition", "Content-Range", "Accept-Ranges", "Retry-After",
                         "X-Content-Type-Options"):
                if headers and name in headers:
                    self.send_header(name, headers[name])
            self.end_headers()
            self.wfile.write(content)

        def relay(self):
            # The two fixture labels select real, independently authenticated
            # API credentials. Ownership and pagination are decided by FastAPI.
            driver = self.headers.get("X-RAFIQ-Fixture-Driver")
            if driver not in credentials_by_driver or not self.path.startswith("/api/v1/"):
                self.send_content(404, b"{}")
                return
            headers = dict(credentials_by_driver[driver])
            headers["Content-Type"] = "application/json"
            for name in ("Range", "Idempotency-Key"):
                if self.headers.get(name):
                    headers[name] = self.headers[name]
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            response = client.request(self.command, self.path, headers=headers, content=body)
            self.send_content(response.status_code, response.content, response.headers)

        def do_GET(self):
            if self.path == "/fixture":
                self.send_content(200, json.dumps(fixture).encode())
                return
            if self.path == "/fixture/j4":
                self.send_content(200, json.dumps(setup_j4()).encode())
                return
            if self.path == "/fixture/j7":
                self.send_content(200, json.dumps(setup_j7()).encode())
                return
            if self.path == "/fixture/j7/send-held":
                with j7_send_lock:
                    held = j7_send_ctrl.held
                self.send_content(200, json.dumps({"held": held}).encode())
                return
            if self.path.startswith("/api/v1/connections/mcp") and j7_state:
                driver = self.headers.get("X-RAFIQ-Fixture-Driver")
                mcp_client = j7_state["mcpClientA"] if driver in ("j7-a", "j7-a-reauth") else j7_state["mcpClientB"]
                resp = mcp_client.get(self.path)
                self.send_content(resp.status_code, resp.content, resp.headers)
                return
            if self.path.startswith("/api/v1/analysis/benchmark") and benchmark_mode != "approved":
                driver = self.headers.get("X-RAFIQ-Fixture-Driver")
                if driver not in credentials_by_driver:
                    self.send_content(404, b"{}")
                    return
                auth_check = client.get("/api/v1/account", headers=credentials_by_driver[driver])
                if auth_check.status_code != 200:
                    self.send_content(auth_check.status_code, auth_check.content, auth_check.headers)
                    return
                query = parse_qs(urlsplit(self.path).query)
                release_id = query.get("releaseId", [None])[0]
                if benchmark_mode == "pending":
                    payload = read_benchmark(local_fixture=False, release_id=release_id)
                else:
                    payload = read_benchmark(local_fixture=True, registry_path=withheld_registry,
                                             release_id=release_id)
                self.send_content(200, json.dumps(payload).encode(), {"Cache-Control": "private, no-store"})
                return
            if self.path == "/fixture/emergency-deliveries":
                self.send_content(200, json.dumps(synthetic_recipient.evidence()).encode())
                return
            if self.path.startswith("/fixture/resend-message/"):
                index = self.path.rsplit("/", 1)[1]
                message = synthetic_recipient.email(int(index)) if index.isascii() and index.isdecimal() else None
                self.send_content(200 if message else 404, json.dumps(message).encode())
                return
            self.relay()

        def do_POST(self):
            if self.path == "/fixture/emergency-receipt":
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 512:
                    self.send_content(400, b"{}")
                    return
                data = json.loads(self.rfile.read(size))
                self.send_content(synthetic_recipient.receipt(client, data["index"], data["state"]), b"")
                return
            if self.path == "/fixture/j7/mcp-revoke":
                setup_j7()
                mcp_client_a = j7_state["mcpClientA"]
                mcp_origin = j7_state["mcpOrigin"]
                grants = mcp_client_a.get("/api/v1/connections/mcp").json()["grants"]
                if not grants:
                    self.send_content(404, b"{}")
                    return
                target_id = grants[0]["grantId"]
                deleted = mcp_client_a.delete(f"/api/v1/connections/mcp/grants/{target_id}", headers={"Origin": mcp_origin})
                assert deleted.status_code == 204
                remaining = mcp_client_a.get("/api/v1/connections/mcp").json()["grants"]
                self.send_content(200, json.dumps({"revokedGrantId": target_id, "remainingGrants": remaining}).encode())
                return
            if self.path == "/fixture/j7/audit":
                setup_j7()
                size = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(size)) if size > 0 else {}
                forbidden = [str(item) for item in (body.get("forbidden") or []) if item]
                logs_joined = "\n".join(log_capture.lines())
                sensitive_hits = [item for item in forbidden if item in logs_joined]
                with published_conditions.begin() as conn:
                    columns = conn.execute(text("""
                        SELECT column_name
                        FROM information_schema.columns
                        WHERE table_schema = 'rafiq_fixture' AND table_name = 'chat_connections'
                        ORDER BY ordinal_position
                    """)).scalars().all()
                    rows = [
                        dict(row)
                        for row in conn.execute(text("""
                            SELECT provider, connection_status, consent_decision,
                                   accepted_disclosure_version, encrypted_credentials IS NOT NULL AS has_credentials
                            FROM rafiq_fixture.chat_connections
                            WHERE driver_id IN (:a, :b)
                            ORDER BY driver_id, provider
                        """), {
                            "a": j7_state["fixture"]["j7A"]["ownerId"],
                            "b": j7_state["fixture"]["j7B"]["ownerId"],
                        }).mappings().all()
                    ]
                payload_summary = [
                    {
                        "provider": entry.get("provider"),
                        "historyLength": len(entry.get("history") or []),
                        "drivingContext": entry.get("drivingContext"),
                    }
                    for entry in chat_adapter.sent_payloads
                ]
                self.send_content(200, json.dumps({
                    "outboundPayloads": payload_summary,
                    "disconnectCalls": [prov for prov, _ in chat_adapter.disconnect_calls],
                    "sensitiveLogHits": sensitive_hits,
                    "chatConnectionColumns": list(columns),
                    "chatConnectionRows": rows,
                }).encode())
                return
            if self.path == "/fixture/j7/restore-drill":
                setup_j7()
                reinstated = _j7_restore_drill(
                    client,
                    published_conditions,
                    j7_state["fixture"]["j7A"]["ownerId"],
                    j7_state["fixture"]["j7B"]["ownerId"],
                    credentials_by_driver["j7-a"],
                    chat_adapter.disclosure_version,
                )
                self.send_content(200, json.dumps(reinstated).encode())
                return
            self.relay()

        def do_DELETE(self):
            self.relay()

        def do_PUT(self):
            if self.path in ("/fixture/benchmark-mode/approved", "/fixture/benchmark-mode/pending",
                             "/fixture/benchmark-mode/withheld"):
                nonlocal benchmark_mode
                benchmark_mode = self.path.rsplit("/", 1)[1]
                self.send_content(204, b"")
                return
            if self.path == "/fixture/j4-finalize-newer":
                setup_j4()
                newer = j4_state["newer"]
                newer_id = newer["id"]
                finalized = client.put(f"{SESSIONS}/{newer_id}/finalization", headers=j4_a, json={
                    "kind": "normal",
                    "endedAt": (newer["started"] + timedelta(milliseconds=900000)).isoformat(),
                    "elapsedMs": 900000,
                    "requiredItemIds": [row["itemId"] for row in newer["items"]],
                })
                assert finalized.status_code == 200, finalized.json()
                started_job = client.post(f"{SESSIONS}/{newer_id}/analytics",
                                          headers={**j4_a, "Idempotency-Key": str(uuid4())},
                                          json={"schemaVersion": 1})
                assert started_job.status_code == 202, started_job.json()
                self.send_content(200, json.dumps({"sessionId": newer_id, "job": started_job.json()}).encode())
                return
            if self.path == "/fixture/j4-clip":
                j4_fix = setup_j4()
                j4_length = int(self.headers.get("Content-Length", "0"))
                if not 0 < j4_length <= 250_000:
                    self.send_content(413, b"{}")
                    return
                j4_data = self.rfile.read(j4_length)
                j4_clip_info = j4_fix["clipSession"]
                j4_target_clip = f"{CLIPS}/{j4_clip_info['clipId']}"
                j4_metadata = clip_registration(
                    j4_clip_info["clipIncidentId"], j4_state["newer"]["consentRevision"],
                    durationMs=12000, byteLength=j4_length, capturedAt=j4_clip_info["capturedAt"], truncated=True,
                )
                j4_registered = client.put(j4_target_clip, headers=j4_a, json=j4_metadata)
                if j4_registered.status_code not in (200, 201):
                    self.send_content(j4_registered.status_code, j4_registered.content, j4_registered.headers)
                    return
                j4_published = client.put(j4_target_clip + "/content", headers={**j4_a, "Content-Type": "video/webm"},
                                          content=j4_data)
                self.send_content(j4_published.status_code, j4_published.content, j4_published.headers)
                return
            if self.path in ("/fixture/emergency-clock/expired", "/fixture/emergency-clock/current"):
                synthetic_recipient.expire_sequences(self.path.endswith("/expired"))
                self.send_content(204, b"")
                return
            if self.path in ("/fixture/enable-synthetic-study-export", "/fixture/disable-synthetic-study-export"):
                # Exercises the gated release in this synthetic process. It records no owner approval.
                if self.path.split("/")[-1].startswith("enable"):
                    environ[APPROVAL_ENVIRONMENT] = FORMAT_ID
                else:
                    environ.pop(APPROVAL_ENVIRONMENT, None)
                self.send_content(204, b"")
                return
            if self.path == "/fixture/enable-synthetic-email":
                with published_conditions.begin() as connection:
                    connection.execute(text("""
                        UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'eligible' WHERE channel = 'email'
                    """))
                self.send_content(204, b"")
                return
            if self.path == "/fixture/enable-synthetic-outcomes":
                with published_conditions.begin() as connection:
                    connection.execute(text("""
                        UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'eligible' WHERE channel = 'email';
                    """))
                self.send_content(204, b"")
                return
            if self.path == "/fixture/j7/adapter":
                size = int(self.headers.get("Content-Length", "0"))
                cfg = json.loads(self.rfile.read(size)) if size > 0 else {}
                if "qualifiedProviders" in cfg:
                    chat_adapter.qualified_providers = set(cfg["qualifiedProviders"])
                if "outageProviders" in cfg:
                    chat_adapter.outage_providers = set(cfg["outageProviders"])
                if "allowanceExhausted" in cfg:
                    chat_adapter.allowance_exhausted_providers = dict(cfg["allowanceExhausted"])
                if "timeoutProviders" in cfg:
                    chat_adapter.timeout_providers = set(cfg["timeoutProviders"])
                if "dependencyErrorProviders" in cfg:
                    chat_adapter.dependency_error_providers = set(cfg["dependencyErrorProviders"])
                if "disclosureVersion" in cfg:
                    chat_adapter.disclosure_version = str(cfg["disclosureVersion"])
                if "disclosure" in cfg:
                    chat_adapter.disclosure = str(cfg["disclosure"])
                if cfg.get("resetDisclosure"):
                    chat_adapter.disclosure_version = DEFAULT_TEST_DISCLOSURE_VERSION
                    chat_adapter.disclosure = DEFAULT_TEST_DISCLOSURE
                if cfg.get("resetSentPayloads"):
                    chat_adapter.sent_payloads.clear()
                    log_capture.clear()
                with j7_send_lock:
                    if "holdNextSend" in cfg:
                        hold = bool(cfg["holdNextSend"])
                        j7_send_ctrl.hold = hold
                        j7_send_ctrl.held = False
                        j7_send_ctrl.entered.clear()
                        if hold:
                            j7_send_ctrl.release.clear()
                        else:
                            j7_send_ctrl.release.set()
                    if "expireNextSend" in cfg:
                        j7_send_ctrl.expire = bool(cfg["expireNextSend"])
                    use_hook = j7_send_ctrl.hold or j7_send_ctrl.expire
                chat_adapter.on_send = _on_j7_send if use_hook else None
                self.send_content(204, b"")
                return
            if self.path == "/fixture/j7/release-send":
                with j7_send_lock:
                    j7_send_ctrl.release.set()
                self.send_content(204, b"")
                return
            if self.path == "/fixture/j7/expire-session":
                setup_j7()
                j7a = j7_state["fixture"]["j7A"]
                with published_conditions.begin() as conn:
                    conn.execute(text("""
                        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason, effective_at)
                        VALUES ('session_expiry', :ref, :actor, :owner, 'expired', clock_timestamp() - interval '1 minute')
                    """), {"ref": j7a["sessionExpire"], "actor": j7a["subject"], "owner": j7a["ownerId"]})
                self.send_content(204, b"")
                return
            if self.path.startswith("/api/v1/emergency/") or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in ("supervision-a", "dispatch-a", "outcomes-a")
                and self.path.startswith((SESSIONS + "/", DEVICE_KEYS))
            ) or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in ("j7-a", "j7-a-reauth", "j7-b", "j7-signup")
                and self.path.startswith(("/api/v1/connections/chat/", "/api/v1/account/"))
            ):
                self.relay()
                return
            if self.path != "/fixture/clip":
                self.send_content(404, b"{}")
                return
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 250_000:
                self.send_content(413, b"{}")
                return
            data = self.rfile.read(length)
            metadata = clip_registration(incident_id, consent["revision"], durationMs=12000, byteLength=length,
                                         capturedAt=(started + timedelta(seconds=2)).isoformat(), truncated=True)
            registered_clip = client.put(clip_path, headers=headers_a, json=metadata)
            if registered_clip.status_code not in (200, 201):
                self.send_content(registered_clip.status_code, registered_clip.content, registered_clip.headers)
                return
            published = client.put(clip_path + "/content", headers={**headers_a, "Content-Type": "video/webm"},
                                   content=data)
            self.send_content(published.status_code, published.content, published.headers)

    port = int(getenv("RAFIQ_BROWSER_FIXTURE_PORT", "3188"))
    try:
        with ThreadingHTTPServer((getenv("RAFIQ_BROWSER_FIXTURE_BIND", "0.0.0.0"), port), FixtureHandler) as bridge:
            bridge.serve_forever()
    finally:
        root_logger.removeHandler(log_capture)
        root_logger.setLevel(previous_log_level)
        j7_stack.close()
