"""Serve authenticated durable fixtures to the isolated Playwright run."""

import json
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from os import environ, getenv, urandom
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import pytest
import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import text

from fixture.analytics import ValidatedAnalytics
from fixture.benchmark_publication import read_benchmark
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


def test_serve_dat04_browser(accounts, published_conditions, synthetic_recipient):
    client, identity, engine = accounts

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
            if self.path.startswith("/api/v1/emergency/") or (
                self.headers.get("X-RAFIQ-Fixture-Driver") in ("supervision-a", "dispatch-a", "outcomes-a")
                and self.path.startswith((SESSIONS + "/", DEVICE_KEYS))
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
    with ThreadingHTTPServer((getenv("RAFIQ_BROWSER_FIXTURE_BIND", "0.0.0.0"), port), FixtureHandler) as bridge:
        bridge.serve_forever()
