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
from time import monotonic, sleep, time
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import pytest
import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
from sqlalchemy import text

from fixture import mcp_recovery_operator as mcp_recovery
from fixture.admin_metrics import record_emergency_delivery_event
from fixture.admin_operator import bootstrap_first_owner
from fixture.adoption import (
    AdoptionRequest,
    purge_expired_adoption_facts,
    record_adoption_session_completion,
    record_adoption_signup,
    record_adoption_verification,
    resolve_adoption_from_db,
)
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


def _setup_j8_mcp(j8_stack: ExitStack) -> tuple[str, Path, TestClient, str]:
    mcp_dir = j8_stack.enter_context(TemporaryDirectory())
    mcp_origin = "http://127.0.0.1:8765"
    mcp_db = Path(mcp_dir) / "j8_mcp.sqlite3"
    mcp_app = create_mcp_app(mcp_origin, mcp_db)
    mcp_client = j8_stack.enter_context(TestClient(mcp_app, base_url=mcp_origin))
    assert mcp_client.post(
        "/sign-in",
        data={"driver": "driver-a", "continue": "/account/connections"},
        headers={"Origin": mcp_origin},
        follow_redirects=False,
    ).status_code == 303
    verifier = "j8-valid-pkce-verifier-for-reference-client-01"
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    auth_resp = mcp_client.get(
        "/oauth/authorize",
        params={
            "client_id": "https://reference-client.example/metadata.json",
            "redirect_uri": "http://127.0.0.1:8766/callback",
            "response_type": "code",
            "state": "j8-mcp-state",
            "code_challenge_method": "S256",
            "code_challenge": challenge,
            "resource": mcp_origin + "/mcp",
            "scope": "driving:read reports:author",
        },
        follow_redirects=False,
    )
    assert auth_resp.status_code == 303
    ticket = auth_resp.headers["location"]
    approved = mcp_client.post(
        ticket,
        data={"decision": "allow", "scope": ["driving:read", "reports:author"], "attempt": "0"},
        headers={"Origin": mcp_origin},
        follow_redirects=False,
    )
    assert approved.status_code == 303
    handoff = mcp_client.get(ticket + "/return", follow_redirects=False)
    assert handoff.status_code == 303
    code = parse_qs(urlsplit(handoff.headers["location"]).query)["code"][0]
    token_resp = mcp_client.post(
        "/oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": verifier,
            "client_id": "https://reference-client.example/metadata.json",
            "redirect_uri": "http://127.0.0.1:8766/callback",
            "resource": mcp_origin + "/mcp",
        },
    )
    assert token_resp.status_code == 200, token_resp.text
    access_token = token_resp.json()["access_token"]
    return mcp_origin, mcp_db, mcp_client, access_token


def _j8_restore_drill(client, engine, state: dict, nour_headers: dict[str, str], users_map: dict):
    mcp_db = state["mcpDb"]
    mcp_client = state["mcpClient"]
    access_token = state["mcpAccessToken"]
    mcp_backup_stem = state["mcpBackupStem"]
    snapshot = state["snapshot"]
    nour = state["fixture"]["nour"]
    nour_owner = nour["ownerId"]
    nour_sub = nour["subject"]

    mcp_recovery.close_reads(mcp_db)
    try:
        mcp_recovery.restore_backup(mcp_db, mcp_backup_stem, now=time())
        while mcp_recovery.replay_batch(mcp_db):
            pass
    finally:
        mcp_recovery.reopen_reads(mcp_db, now=time())

    # Isolate PostgreSQL recovery + replay enforcement even if Clerk banned flag temporarily lags behind
    previous_banned = users_map[nour_sub]["banned"]
    users_map[nour_sub]["banned"] = False
    begin_recovery(engine)
    try:
        with engine.begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
            conn.execute(text("DELETE FROM rafiq_fixture.chat_link_states WHERE driver_id = :id"), {"id": nour_owner})
            conn.execute(text("DELETE FROM rafiq_fixture.chat_connections WHERE driver_id = :id"), {"id": nour_owner})
            conn.execute(text("DELETE FROM rafiq_fixture.driver_identity_lifecycle WHERE clerk_subject = :sub"), {"sub": nour_sub})
            conn.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = false WHERE id = :id"), {"id": nour_owner})
            for row in snapshot["chat_connections"]:
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.chat_connections
                    SELECT * FROM json_populate_record(NULL::rafiq_fixture.chat_connections, CAST(:row AS json))
                    ON CONFLICT DO NOTHING
                """), {"row": json.dumps(row)})
            for row in snapshot["chat_link_states"]:
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.chat_link_states
                    SELECT * FROM json_populate_record(NULL::rafiq_fixture.chat_link_states, CAST(:row AS json))
                    ON CONFLICT DO NOTHING
                """), {"row": json.dumps(row)})
    finally:
        while replay_batch(engine, limit=100):
            pass
        reopen_reads(engine)

    account_res = client.get("/api/v1/account", headers=nour_headers)
    users_map[nour_sub]["banned"] = previous_banned
    mcp_tool_res = mcp_client.post(
        "/mcp",
        headers={
            "Authorization": f"Bearer {access_token}",
            "Mcp-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": "list_sessions",
            "Accept": "application/json, text/event-stream",
        },
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"},
                "name": "list_sessions",
                "arguments": {},
            },
        },
    )
    grants_resp = mcp_client.get("/api/v1/connections/mcp")
    grants = grants_resp.json().get("grants", []) if grants_resp.status_code == 200 else []
    return {
        "accountStatus": account_res.status_code,
        "accountCode": account_res.json().get("code"),
        "mcpToolStatus": mcp_tool_res.status_code,
        "mcpGrants": grants,
    }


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
            for table in ("chat_link_states", "chat_connections"):
                conn.execute(
                    text(f"DELETE FROM rafiq_fixture.{table} WHERE driver_id IN (:a, :b)"),
                    {"a": owner_a, "b": owner_b},
                )
            for table in ("chat_connections", "chat_link_states"):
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
    j8_lock = Lock()
    j8_state: dict[str, object] = {}
    j8_stack = ExitStack()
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
        "dataset-anonymous": {},
        "analytics-a": analytics_a, "analytics-b": analytics_b,
        "studio-a": studio_a, "studio-b": studio_b,
        "replay-a": replay_a, "replay-b": replay_b,
        "a": headers_a, "b": headers_b, "lifecycle-a": lifecycle_a, "lifecycle-b": lifecycle_b,
        "emergency-a": emergency_a, "emergency-b": emergency_b,
        "supervision-a": supervision_a, "supervision-b": supervision_b,
        "dispatch-a": dispatch_a, "dispatch-b": dispatch_b, "outcomes-a": outcomes_a,
        "j4-a": j4_a, "j4-b": j4_b,
    }

    # Issue #186: one driver records a real browser session, the other proves
    # isolation, and the empty credential proves the unauthenticated denial.
    # They are created on first use with 30-minute identities because CI runs
    # this spec after the longer journeys, past the five-minute startup tokens.
    dataset_lock = Lock()
    dataset_state = {}

    def setup_dataset():
        def lasting_credentials():
            return identity(claims={"exp": int(datetime.now(timezone.utc).timestamp()) + 1800})

        with dataset_lock:
            if not dataset_state:
                dataset_state["a"], dataset_state["owner"] = admitted_driver(client, lasting_credentials)
                dataset_state["b"], _ = admitted_driver(client, lasting_credentials)
                credentials_by_driver["dataset-a"] = dataset_state["a"]
                credentials_by_driver["dataset-b"] = dataset_state["b"]
            return dataset_state["owner"]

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

    def j8_credentials(subject: str | None = None, *, email: str = "driver.j8@example.net",
                       verified: bool = True, created_at: int | None = None):
        return identity(
            subject=subject,
            email=email,
            verified=verified,
            created_at=created_at,
            claims={"exp": int(datetime.now(timezone.utc).timestamp()) + 1800},
        )

    def setup_j8():
        with j8_lock:
            if j8_state:
                return j8_state["fixture"]

            with published_conditions.begin() as conn:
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
                             rafiq_fixture.adoption_publication_revisions
                    CASCADE
                """))

            # 1. Principals & drivers
            j8_tag = uuid4().hex[:6]
            rana_email = f"rana.j8.{j8_tag}@example.net"
            omar_email = f"omar.j8.{j8_tag}@example.net"
            wrong_email = f"wrong.j8.{j8_tag}@example.net"
            nour_email = f"nour.j8.{j8_tag}@example.net"
            unverified_email = f"unverified.j8.{j8_tag}@example.net"

            rana_sub, rana_headers = j8_credentials(email=rana_email)
            rana_id = bootstrap_first_owner(
                published_conditions, clerk_subject=rana_sub, email=rana_email,
            )
            omar_sub, omar_headers = j8_credentials(email=omar_email)
            wrong_sub, wrong_headers = j8_credentials(email=wrong_email)
            nour_sub, nour_init_headers = j8_credentials(
                email=nour_email,
                created_at=int(time() * 1000) - 60000,
            )
            nour_headers, nour_owner = admitted_driver(client, lambda: (nour_sub, nour_init_headers))
            assert client.patch("/api/v1/account", headers=nour_headers, json={
                "displayName": "Nour J8 Driver",
            }).status_code == 200
            assert client.put(f"/api/v1/emergency/contacts/{uuid4()}", headers=nour_headers, json={
                "name": "Nour Emergency Contact", "email": "nour-contact.j8@example.net",
            }).status_code == 201
            nour_device = uuid4()
            assert client.put(
                DEVICE_KEYS,
                headers=nour_headers,
                json=registration(nour_device, raw_key=b"8" * 32),
            ).status_code == 200
            nour_sid = admitted_session(client, nour_headers, recording=False)

            # Seed an unverified driver account row for verification-message testing
            unverified_id = uuid4()
            unverified_sub = f"user_unverified_{unverified_id.hex[:12]}"
            with published_conditions.begin() as conn:
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.driver_accounts
                        (id, clerk_subject, registered_email, email_verified, accepted_version, created_at)
                    VALUES (:id, :sub, :email, false, 'controlled-use-1', clock_timestamp() - interval '2 days')
                """), {"id": unverified_id, "sub": unverified_sub, "email": unverified_email})

            # Seed Nour's active ChatGPT M08 connection + consent + MCP OAuth grants
            chat_adapter.qualified_providers = {"chatgpt"}
            chat_adapter.disclosure_version = DEFAULT_TEST_DISCLOSURE_VERSION
            chat_adapter.outage_providers.clear()
            chat_adapter.allowance_exhausted_providers.clear()
            chat_adapter.timeout_providers.clear()
            chat_adapter.dependency_error_providers.clear()
            chat_adapter.on_send = None
            link_start = client.post("/api/v1/connections/chat/chatgpt/link", headers=nour_headers)
            assert link_start.status_code == 200
            link_state = parse_qs(urlsplit(link_start.json()["authorizationUrl"]).query)["state"][0]
            assert client.post(
                "/api/v1/connections/chat/chatgpt/link/completion",
                headers=nour_headers,
                json={"state": link_state, "code": "local_test_primary_ok"},
            ).status_code == 200
            assert client.put(
                "/api/v1/connections/chat/chatgpt/consent",
                headers=nour_headers,
                json={"decision": "grant", "disclosureVersion": chat_adapter.disclosure_version},
            ).status_code == 200

            mcp_origin, mcp_db, mcp_client, mcp_access_token = _setup_j8_mcp(j8_stack)
            mcp_backup = mcp_recovery.create_backup(mcp_db, now=time())

            def _on_j8_lifecycle(account_id: UUID, _subject: str, action: str) -> None:
                if str(account_id) == str(nour_owner):
                    if action == "suspend":
                        mcp_recovery.suspend_driver(mcp_db, "driver-a", now=time())
                    elif action == "reinstate":
                        mcp_recovery.reinstate_driver(mcp_db, "driver-a", now=time())

            client.app.state.admin_lifecycle_hooks.append(_on_j8_lifecycle)

            with published_conditions.begin() as conn:
                j8_snapshot = {
                    "chat_connections": conn.execute(text("""
                        SELECT row_to_json(record) FROM rafiq_fixture.chat_connections record WHERE driver_id = :id
                    """), {"id": nour_owner}).scalars().all(),
                    "chat_link_states": conn.execute(text("""
                        SELECT row_to_json(record) FROM rafiq_fixture.chat_link_states record WHERE driver_id = :id
                    """), {"id": nour_owner}).scalars().all(),
                }

            # 2. Seed M10 Service Health signals + Release Readiness gates
            now_utc = datetime.now(timezone.utc)
            fresh = (now_utc - timedelta(minutes=2)).isoformat()
            stale = (now_utc - timedelta(minutes=25)).isoformat()
            with published_conditions.begin() as conn:
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.admin_health_signals
                        (signal, last_sample_at, as_of, reading_status, reading_value, reading_unit,
                         reading_denominator, reading_sample_size, source_outage_confirmed)
                    VALUES
                        ('frontendAvailability', :fresh, :fresh, 'available', 99.95, '%', 2000, 2000, false),
                        ('apiAvailability', :stale, :stale, 'available', 99.8, '%', 1000, 1000, false),
                        ('workerAvailability', :fresh, :fresh, 'available', 0.0, '%', 120, 120, true),
                        ('apiErrorRate', :fresh, :fresh, 'available', 0.0, '%', 500, 500, false),
                        ('apiLatencyP95', :fresh, :fresh, 'available', 112.0, 'ms', NULL, 500, false),
                        ('queueDepth', :fresh, :fresh, 'available', 0.0, 'jobs', NULL, 1, false),
                        ('oldestPendingJob', :fresh, :fresh, 'available', 0.0, 'seconds', NULL, 1, false),
                        ('reportQueueDepth', :fresh, :fresh, 'available', 1.0, 'jobs', NULL, 1, false),
                        ('uploadOutcomes', :fresh, :fresh, 'available', 100.0, '%', 40, 40, false),
                        ('syncOutcomes', :fresh, :fresh, 'available', 100.0, '%', 50, 50, false),
                        ('storageUsed', :fresh, :fresh, 'available', 120.0, 'MB', NULL, 1, false),
                        ('storageLimit', :fresh, :fresh, 'available', 500.0, 'MB', NULL, 1, false),
                        ('backupLag', :fresh, :fresh, 'available', 90.0, 'seconds', NULL, 1, false),
                        ('purgeOverdue', :fresh, :fresh, 'available', 0.0, 'items', NULL, 1, false)
                """), {"fresh": fresh, "stale": stale})
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.admin_health_series
                        (signal, bucket_at, reading_status, reading_value, reading_unit, reading_denominator, reading_sample_size)
                    VALUES
                        ('apiLatencyP95', :b1, 'available', 135.0, 'ms', NULL, 200),
                        ('apiLatencyP95', :b2, 'available', 118.0, 'ms', NULL, 250),
                        ('apiLatencyP95', :b3, 'available', 112.0, 'ms', NULL, 500),
                        ('apiAvailability', :b1, 'available', 100.0, '%', 200, 200),
                        ('apiAvailability', :b2, 'unavailable', NULL, '%', NULL, NULL),
                        ('apiAvailability', :b3, 'available', 99.8, '%', 1000, 1000)
                """), {
                    "b1": (now_utc - timedelta(minutes=45)).isoformat(),
                    "b2": (now_utc - timedelta(minutes=30)).isoformat(),
                    "b3": (now_utc - timedelta(minutes=15)).isoformat(),
                })
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.admin_emergency_channel_state
                        (channel, qualification, telemetry_complete, last_sample_at)
                    VALUES ('email', 'notQualified', true, :fresh)
                """), {"fresh": fresh})
                conn.execute(text("""
                    INSERT INTO rafiq_fixture.admin_release_gates
                        (gate_id, display_order, status, last_verified_at, evidence_reference, supporting_detail)
                    VALUES
                        ('public-launch', 1, 'pending', NULL, NULL, NULL),
                        ('emergency-email', 2, 'passed', :fresh, 'https://evidence.example.test/j8-email', 'Synthetic email dispatch receipt verified'),
                        ('optional-chat-chatgpt', 3, 'pending', NULL, NULL, 'Awaiting hosted OpenAI qualification'),
                        ('admin-isolation', 4, 'passed', :fresh, 'https://evidence.example.test/j8-admin', 'PostgreSQL role isolation and audit retention verified')
                """), {"fresh": fresh})

            # 3. Seed R-validated Adoption fixtures:
            # - old_day (>90d ago): 10 drivers published & purged -> "Exact total unavailable"
            # - good_day (-15d): 10 full-funnel + 10 signup-only -> available aggregates (20 / 10 / 10)
            # - small_day (-10d): 9 drivers (<10) -> "Hidden to protect participant privacy"
            today_utc = now_utc.date()
            old_day = today_utc - timedelta(days=100)
            good_day = today_utc - timedelta(days=15)
            small_day = today_utc - timedelta(days=10)
            dt_old = datetime(old_day.year, old_day.month, old_day.day, 12, 0, tzinfo=timezone.utc)
            dt_good = datetime(good_day.year, good_day.month, good_day.day, 12, 0, tzinfo=timezone.utc)
            dt_small = datetime(small_day.year, small_day.month, small_day.day, 12, 0, tzinfo=timezone.utc)

            with published_conditions.begin() as conn:
                for _ in range(10):
                    d = uuid4()
                    record_adoption_signup(conn, d, dt_old)
                    record_adoption_verification(conn, d, dt_old + timedelta(minutes=5))
                    record_adoption_session_completion(conn, d, uuid4(), dt_old + timedelta(hours=1))
                resolve_adoption_from_db(
                    conn,
                    AdoptionRequest.model_validate({
                        "timeZone": "UTC",
                        "range": {"kind": "custom", "from": old_day.isoformat(), "through": old_day.isoformat()},
                    }),
                    now=dt_old + timedelta(days=8),
                )
                purge_expired_adoption_facts(conn, now=now_utc)

                for _ in range(10):
                    d = uuid4()
                    record_adoption_signup(conn, d, dt_good)
                    record_adoption_verification(conn, d, dt_good + timedelta(hours=1))
                    record_adoption_session_completion(conn, d, uuid4(), dt_good + timedelta(hours=2))
                for _ in range(10):
                    record_adoption_signup(conn, uuid4(), dt_good + timedelta(minutes=30))

                for _ in range(9):
                    d = uuid4()
                    record_adoption_signup(conn, d, dt_small)
                    record_adoption_verification(conn, d, dt_small + timedelta(minutes=15))
                    record_adoption_session_completion(conn, d, uuid4(), dt_small + timedelta(hours=1))

            credentials_by_driver["j8-rana"] = rana_headers
            credentials_by_driver["j8-omar"] = omar_headers
            credentials_by_driver["j8-wrong"] = wrong_headers
            credentials_by_driver["j8-nour"] = nour_headers

            j8_fixture = {
                "rana": {"adminId": str(rana_id), "subject": rana_sub, "email": rana_email},
                "omar": {"subject": omar_sub, "email": omar_email},
                "wrong": {"subject": wrong_sub, "email": wrong_email},
                "nour": {
                    "ownerId": nour_owner,
                    "subject": nour_sub,
                    "email": nour_email,
                    "sessionId": nour_sid,
                },
                "unverified": {"ownerId": str(unverified_id), "email": unverified_email},
                "dates": {
                    "oldDay": old_day.isoformat(),
                    "goodDay": good_day.isoformat(),
                    "smallDay": small_day.isoformat(),
                },
                "mcpOrigin": mcp_origin,
            }
            j8_state["fixture"] = j8_fixture
            j8_state["mcpOrigin"] = mcp_origin
            j8_state["mcpDb"] = mcp_db
            j8_state["mcpClient"] = mcp_client
            j8_state["mcpAccessToken"] = mcp_access_token
            j8_state["mcpBackupStem"] = mcp_backup.stem
            j8_state["snapshot"] = j8_snapshot
            client.app.state.synthetic_support_messages.clear()
            log_capture.clear()
            return j8_fixture

    j8_mcp_actors = ("j8-nour", "j8-nour-reauth")
    j8_driver_actors = (*j8_mcp_actors, "j8-wrong")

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
            if driver in ("dataset-a", "dataset-b"):
                setup_dataset()
            if driver not in credentials_by_driver or not self.path.startswith("/api/v1/"):
                self.send_content(404, b"{}")
                return
            headers = dict(credentials_by_driver[driver])
            headers["Content-Type"] = "application/json"
            for name in ("Range", "Idempotency-Key", "If-Match"):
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
            if self.path == "/fixture/j8":
                self.send_content(200, json.dumps(setup_j8()).encode())
                return
            if self.path == "/fixture/j8/mcp-status":
                setup_j8()
                mcp_client = j8_state["mcpClient"]
                access_token = j8_state["mcpAccessToken"]
                tool_resp = mcp_client.post(
                    "/mcp",
                    headers={
                        "Authorization": f"Bearer {access_token}",
                        "Mcp-Protocol-Version": "2026-07-28",
                        "Mcp-Method": "tools/call",
                        "Mcp-Name": "list_sessions",
                        "Accept": "application/json, text/event-stream",
                    },
                    json={
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "tools/call",
                        "params": {
                            "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"},
                            "name": "list_sessions",
                            "arguments": {},
                        },
                    },
                )
                grants_resp = mcp_client.get("/api/v1/connections/mcp")
                grants = grants_resp.json().get("grants", []) if grants_resp.status_code == 200 else []
                self.send_content(200, json.dumps({"toolStatus": tool_resp.status_code, "grants": grants}).encode())
                return
            if self.path == "/fixture/j8/audit-check":
                setup_j8()
                with published_conditions.begin() as conn:
                    audit_rows = [
                        {
                            "action": row["action"],
                            "outcome": row["outcome"],
                            "targetReference": row["target_reference"],
                            "reasonCode": row["reason_code"],
                        }
                        for row in conn.execute(text("""
                            SELECT action, outcome, target_reference, reason_code
                            FROM rafiq_fixture.admin_audit_events
                            ORDER BY seq ASC
                        """)).mappings().all()
                    ]
                self.send_content(200, json.dumps({
                    "supportMessages": list(client.app.state.synthetic_support_messages),
                    "auditRows": audit_rows,
                    "logs": log_capture.lines(),
                }).encode())
                return
            if self.path.startswith("/api/v1/connections/mcp") and (
                self.headers.get("X-RAFIQ-Fixture-Driver") in j8_mcp_actors
            ) and j8_state:
                driver = self.headers.get("X-RAFIQ-Fixture-Driver")
                if driver not in credentials_by_driver:
                    self.send_content(401, b"{}")
                    return
                auth_check = client.get("/api/v1/account", headers=credentials_by_driver[driver])
                if auth_check.status_code != 200:
                    self.send_content(auth_check.status_code, auth_check.content, auth_check.headers)
                    return
                resp = j8_state["mcpClient"].get(self.path)
                self.send_content(resp.status_code, resp.content, resp.headers)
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
            if self.path == "/fixture/j8/reset":
                with j8_lock:
                    j8_state.clear()
                    client.app.state.admin_lifecycle_hooks.clear()
                    j8_stack.close()
                self.send_content(200, json.dumps(setup_j8()).encode())
                return
            if self.path == "/fixture/j8/health-qualify-email":
                setup_j8()
                now_utc = datetime.now(timezone.utc)
                with published_conditions.begin() as conn:
                    conn.execute(text("""
                        UPDATE rafiq_fixture.admin_emergency_channel_state
                        SET qualification = 'qualified', telemetry_complete = true, last_sample_at = :fresh
                        WHERE channel = 'email'
                    """), {"fresh": (now_utc - timedelta(minutes=1)).isoformat()})
                    delivery_events = [
                        ("j8-ev-p", uuid4(), 10, "pending", 10),
                        ("j8-ev-a", uuid4(), 8, "accepted", 7),
                        ("j8-ev-d", uuid4(), 12, "delivered", 9),
                        ("j8-ev-f", uuid4(), 14, "failed", 13),
                        ("j8-ev-u", uuid4(), 25, "accepted", 20),
                    ]
                    for event_id, attempt_id, created_min, state_val, occurred_min in delivery_events:
                        record_emergency_delivery_event(
                            conn, channel="email", event_id=event_id, attempt_id=attempt_id,
                            created_at=now_utc - timedelta(minutes=created_min), state=state_val,
                            occurred_at=now_utc - timedelta(minutes=occurred_min),
                        )
                    # Duplicate callback must not double count
                    _, dup_attempt_id, dup_created_min, dup_state, dup_occurred_min = delivery_events[1]
                    record_emergency_delivery_event(
                        conn, channel="email", event_id="j8-ev-a", attempt_id=dup_attempt_id,
                        created_at=now_utc - timedelta(minutes=dup_created_min), state=dup_state,
                        occurred_at=now_utc - timedelta(minutes=dup_occurred_min),
                    )
                self.send_content(204, b"")
                return
            if self.path == "/fixture/j8/reauth-nour":
                setup_j8()
                nour = j8_state["fixture"]["nour"]
                _, reauth_headers = j8_credentials(
                    subject=nour["subject"],
                    email=nour["email"],
                    created_at=int(time() * 1000) + 5000,
                )
                credentials_by_driver["j8-nour-reauth"] = reauth_headers
                assert j8_state["mcpClient"].post(
                    "/sign-in",
                    data={"driver": "driver-a", "continue": "/account/connections"},
                    headers={"Origin": j8_state["mcpOrigin"]},
                    follow_redirects=False,
                ).status_code == 303
                self.send_content(200, json.dumps({"ok": True}).encode())
                return
            if self.path == "/fixture/j8/restore-drill":
                setup_j8()
                res = _j8_restore_drill(
                    client,
                    published_conditions,
                    j8_state,
                    credentials_by_driver["j8-nour"],
                    client.app.state.synthetic_users,
                )
                self.send_content(200, json.dumps(res).encode())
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

        def do_PATCH(self):
            self.relay()

        def dataset_lifecycle(self):
            # Synthetic lifecycle transitions for the dataset driver only. Each one
            # changes the same columns the retention and restriction rules read.
            action, _, session_id = self.path.removeprefix("/fixture/dataset/").partition("/")
            dataset_owner = setup_dataset()
            with published_conditions.begin() as connection:
                if action in ("suspend", "reinstate") and not session_id:
                    connection.execute(text("""
                        UPDATE rafiq_fixture.driver_accounts SET restricted = :restricted WHERE id = :owner
                    """), {"restricted": action == "suspend", "owner": dataset_owner})
                elif action == "expire" and session_id:
                    changed = connection.execute(text("""
                        UPDATE rafiq_fixture.sessions SET ended_at = statement_timestamp() - interval '2161 hours'
                        WHERE id = CAST(:session AS uuid) AND driver_id = :owner AND state = 'ended'
                    """), {"session": session_id, "owner": dataset_owner}).rowcount
                    if changed != 1:
                        self.send_content(404, b"{}")
                        return
                else:
                    self.send_content(404, b"{}")
                    return
            self.send_content(204, b"")

        def do_PUT(self):
            if self.path.startswith("/fixture/dataset/"):
                self.dataset_lifecycle()
                return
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
            if self.path.startswith("/api/v1/emergency/") or self.path.startswith("/api/v1/admin/") or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in ("supervision-a", "dispatch-a", "outcomes-a")
                and self.path.startswith((SESSIONS + "/", DEVICE_KEYS))
            ) or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in ("dataset-a", "dataset-b", "dataset-anonymous")
                and self.path.startswith((SESSIONS + "/", DEVICE_KEYS, "/api/v1/account", "/api/v1/recording-consent"))
            ) or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in ("j7-a", "j7-a-reauth", "j7-b", "j7-signup")
                and self.path.startswith(("/api/v1/connections/chat/", "/api/v1/account/"))
            ) or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in j8_driver_actors
                and self.path.startswith((
                    SESSIONS + "/", DEVICE_KEYS, CLIPS + "/", "/api/v1/connections/chat/",
                    "/api/v1/account", "/api/v1/recording-consent",
                ))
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
        j8_stack.close()
