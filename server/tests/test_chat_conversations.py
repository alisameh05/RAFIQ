from datetime import datetime, timedelta, timezone
import json
import logging
import os
from uuid import uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest
from sqlalchemy import text

from fixture.analytics import ValidatedAnalytics
from fixture.analytics_jobs import FIXTURE_VERSIONS, RESULT_VERSION
from fixture.chat_adapters import DEFAULT_TEST_DISCLOSURE_VERSION, LocalTestChatAdapter
from test_accounts import ACCOUNT, accounts, published_conditions  # noqa: F401
from test_chat_connections import CHAT, _connect_provider, chat_adapter, chat_drivers  # noqa: F401
from test_clips import CLIPS, clip_registration, enable_recording, padded_webm
from test_sessions import SESSIONS, VERSIONS, start_body
from test_sync import DEVICE_KEYS, registration, sync_item, token


def _seed_completed_session(
    client,
    headers,
    owner_id: str,
    migrate,
    *,
    versions=None,
    with_analytics: bool = True,
    with_clip: bool = False,
) -> tuple[str, list[str]]:
    versions = versions or dict(FIXTURE_VERSIONS)
    session_id = str(uuid4())
    device_id = str(uuid4())
    path = f"{SESSIONS}/{session_id}"
    finished = datetime.now(timezone.utc)
    started = finished - timedelta(seconds=120)
    consent_info = enable_recording(client, headers) if with_clip else None
    assert client.put(
        path,
        headers=headers,
        json=start_body(
            device=device_id,
            versions=versions,
            startedAt=started.isoformat(),
            decision="granted" if consent_info else "declined",
            consent=consent_info["revision"] if consent_info else "consent-0",
        ),
    ).status_code == 201

    raw_key = os.urandom(32)
    key = registration(device_id, raw_key=raw_key)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200

    records = []

    def add(kind: str, **fields) -> str:
        item_id = str(uuid4())
        item = {
            "itemId": item_id,
            "sessionId": session_id,
            "schemaVersion": "local-item-1",
            "versions": versions,
            "kind": kind,
            "captureTime": started.isoformat(),
            **fields,
        }
        aad = json.dumps(
            {
                "ownerId": owner_id,
                "sessionId": session_id,
                "deviceId": device_id,
                "keyId": key["keyId"],
                "itemId": item_id,
            },
            separators=(",", ":"),
        ).encode()
        iv = os.urandom(12)
        ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(item).encode(), aad)
        payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
        records.append({
            **sync_item(item_id, versions=versions, payload=payload, end_ms=fields.get("endMs", fields.get("atMs"))),
            "kind": kind,
        })
        return item_id

    add("observationInterval", startMs=0, endMs=90000, status="usable", reason=None, observableBehaviors=["drowsiness"])
    add("observationInterval", startMs=90000, endMs=120000, status="deliberatePause", reason="Deliberate pause", observableBehaviors=[])
    add("measurement", atMs=15000, samples=[{"atMs": 15000, "ear": 0.14, "rawSecretSample": "EXCLUDED_RAW_SERIES"}])
    det_id = add("detection", behavior="drowsiness", startMs=20000, endMs=50000, confidence=0.92, measurementRefs=[])
    inc_id = add("incident", startMs=20000, endMs=50000, detectionIds=[det_id])
    add("warning", incidentId=inc_id, detectionIds=[det_id], level=1, atMs=22000)

    synced = client.put(path + "/sync", headers=headers, json={"keyId": key["keyId"], "items": records})
    assert synced.status_code == 200
    assert all(row["status"] == "committed" for row in synced.json()["receipts"])

    ended = client.put(
        path + "/finalization",
        headers=headers,
        json={
            "kind": "normal",
            "endedAt": finished.isoformat(),
            "elapsedMs": 120000,
            "requiredItemIds": [row["itemId"] for row in records],
        },
    )
    assert ended.status_code == 200

    if with_clip and consent_info is not None:
        inc_reg = client.put(
            f"/api/v1/sessions/{session_id}/incidents/{inc_id}",
            headers=headers,
            params={"behaviors": "drowsiness"},
        )
        assert inc_reg.status_code == 200
        clip_id = str(uuid4())
        reg = client.put(
            f"{CLIPS}/{clip_id}",
            headers=headers,
            json=clip_registration(
                inc_id,
                consent_info["revision"],
                capturedAt=(started + timedelta(seconds=20)).isoformat(timespec="milliseconds"),
            ),
        )
        assert reg.status_code == 201
        upload = client.put(
            f"{CLIPS}/{clip_id}/content",
            headers={**headers, "Content-Type": "video/webm"},
            content=padded_webm(),
        )
        assert upload.status_code == 200

    if with_analytics:
        validated_result = {
            "sessionId": session_id,
            "versions": versions,
            "provenance": {
                "inputRevision": "sha256:" + ("a" * 64),
                "methodVersion": "session-summary-v1",
                "analysisVersion": RESULT_VERSION,
                "observationUnit": "session",
                "seed": None,
                "validation": {
                    "independentRerun": True,
                    "matchingCounts": True,
                    "maxAbsoluteError": 0.0,
                    "reviewer": "r-fixture",
                    "reviewedAt": finished.isoformat(),
                    "publicationRevision": "pub-1",
                },
            },
            "behaviors": ["drowsiness", "distraction", "phoneUse", "eating", "drinking"],
            "metrics": [
                {"code": "monitoredMs", "value": 90000.0, "unit": "ms", "denominator": None},
                {"code": "coverage", "value": 1.0, "unit": "ratio", "denominator": 90000.0},
                {"code": "incidents", "value": 1.0, "unit": "count", "denominator": None},
                {"code": "behaviorDurationMs", "value": 30000.0, "unit": "ms", "denominator": None},
                {"code": "warnings", "value": 1.0, "unit": "count", "denominator": None},
            ],
            "limitations": ["Synthetic fixture observation window"],
            "behaviorAnalysis": {
                "breakdown": [
                    {"behavior": "drowsiness", "count": 1, "durationMs": 30000},
                    {"behavior": "distraction", "count": None, "durationMs": None},
                    {"behavior": "phoneUse", "count": None, "durationMs": None},
                    {"behavior": "eating", "count": None, "durationMs": None},
                    {"behavior": "drinking", "count": None, "durationMs": None},
                ],
                "distribution": {"kind": "individual", "sampleSize": 1, "samples": [{"behavior": "drowsiness", "durationMs": 30000}]},
            },
        }
        validated = ValidatedAnalytics.model_validate(validated_result)
        dumped = validated.model_dump(mode="json")
        with migrate.begin() as conn:
            conn.execute(text("""
                INSERT INTO rafiq_fixture.analytics_results (session_id, driver_id, versions, provenance, result)
                VALUES (:sid, :owner, CAST(:versions AS jsonb), CAST(:prov AS jsonb), CAST(:result AS jsonb))
            """), {
                "sid": session_id,
                "owner": owner_id,
                "versions": json.dumps(dumped["versions"]),
                "prov": json.dumps(dumped["provenance"]),
                "result": json.dumps(dumped),
            })
        assert client.get(f"{path}/analytics", headers=headers).json()["state"] == "ready"

    return session_id, [det_id, inc_id]


def _setup_consented_driver(client, headers):
    _connect_provider(client, headers, provider="chatgpt")
    consent = client.put(
        f"{CHAT}/chatgpt/consent",
        headers=headers,
        json={"decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION},
    )
    assert consent.status_code == 200
    assert consent.json()["consent"] == "granted"


def test_chat_messages_validation_auth_and_provider_gates(chat_drivers):
    client, session, _, migrate, adapter, (subject_a, driver_a), _ = chat_drivers
    conv_id = str(uuid4())

    # Unauthenticated and non-eligible sessions rejected.
    assert client.post(f"{CHAT}/chatgpt/messages", json={"conversationId": conv_id, "message": "Hello"}).status_code == 401
    assert client.delete(f"{CHAT}/chatgpt/conversations/{conv_id}").status_code == 401

    _, unverified = session(verified=False)
    assert client.post(
        f"{CHAT}/chatgpt/messages", headers=unverified, json={"conversationId": conv_id, "message": "Hello"}
    ).status_code == 403
    _, onboarding = session()
    assert client.post(
        f"{CHAT}/chatgpt/messages", headers=onboarding, json={"conversationId": conv_id, "message": "Hello"}
    ).status_code == 403

    # Unknown provider returns 404; unqualified provider returns 409.
    assert client.post(
        f"{CHAT}/other/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
    ).status_code == 404
    assert client.post(
        f"{CHAT}/claude/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
    ).status_code == 409

    # Disconnected and unconsented states rejected cleanly.
    disconnected = client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
    )
    assert disconnected.status_code == 409
    assert disconnected.json()["code"] == "connection_required"

    _connect_provider(client, driver_a)
    no_consent = client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
    )
    assert no_consent.status_code == 409
    assert no_consent.json()["code"] == "consent_required"

    # Strict ChatSend schema validation (blank, >8000 chars, >4 sessionIds, extra fields).
    assert client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "   \n  "}
    ).status_code == 422
    assert client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "x" * 8001}
    ).status_code == 422
    assert client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_id, "message": "ok", "sessionIds": [str(uuid4()) for _ in range(5)]},
    ).status_code == 422
    assert client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_id, "message": "ok", "extra": True},
    ).status_code == 422

    # Grant consent, then verify adapter outage, allowance exhaustion, timeout, and expired connection.
    assert client.put(
        f"{CHAT}/chatgpt/consent",
        headers=driver_a,
        json={"decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION},
    ).status_code == 200

    adapter.allowance_exhausted_providers["chatgpt"] = 90
    try:
        exhausted = client.post(
            f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
        )
        assert exhausted.status_code == 429
        assert exhausted.json()["code"] == "provider_allowance_exhausted"
        assert exhausted.headers["retry-after"] == "90"
    finally:
        adapter.allowance_exhausted_providers.clear()

    adapter.timeout_providers.add("chatgpt")
    try:
        timed_out = client.post(
            f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
        )
        assert timed_out.status_code == 504
        assert timed_out.json()["code"] == "dependency_timeout"
    finally:
        adapter.timeout_providers.clear()

    adapter.outage_providers.add("chatgpt")
    try:
        outage = client.post(
            f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Hello"}
        )
        assert outage.status_code == 503
        assert outage.json()["code"] == "provider_unavailable"
        # Close chat remains usable during outage.
        assert client.delete(f"{CHAT}/chatgpt/conversations/{conv_id}", headers=driver_a).status_code == 204
    finally:
        adapter.outage_providers.clear()

    # Expired connection blocks sending.
    with migrate.begin() as conn:
        conn.execute(text("""
            UPDATE rafiq_fixture.chat_connections
            SET connection_status = 'expired'
            WHERE driver_id = (SELECT id FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :s)
              AND provider = 'chatgpt'
        """), {"s": subject_a})
    expired = client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": str(uuid4()), "message": "Hello"}
    )
    assert expired.status_code == 409
    assert expired.json()["code"] == "provider_connection_expired"


def test_server_allowlist_multi_turn_continuity_and_owner_isolation(chat_drivers):
    client, _, engine, migrate, adapter, (subject_a, driver_a), (subject_b, driver_b) = chat_drivers
    owner_a = client.get(ACCOUNT, headers=driver_a).json()["accountId"]
    owner_b = client.get(ACCOUNT, headers=driver_b).json()["accountId"]

    # Seed Driver A emergency contact and monitoring preferences to verify zero leakage & zero mutation.
    assert client.put(
        f"/api/v1/emergency/contacts/{uuid4()}",
        headers=driver_a,
        json={"name": "Excluded Contact Person", "email": "excluded-contact@example.net"},
    ).status_code in (200, 201)
    assert client.put(
        ACCOUNT + "/preferences",
        headers=driver_a,
        json={"cameraDeviceId": "cam-front-1", "warningAudio": True, "warningVisibility": "enhanced"},
    ).status_code == 200

    session_a, (_, inc_id) = _seed_completed_session(client, driver_a, owner_a, migrate, with_analytics=True, with_clip=True)
    session_b, _ = _seed_completed_session(client, driver_b, owner_b, migrate, with_analytics=True)

    # Also seed an incomplete (active) session for Driver A that must never enter context.
    active_session_a = str(uuid4())
    assert client.put(
        f"{SESSIONS}/{active_session_a}",
        headers=driver_a,
        json=start_body(device=str(uuid4()), versions=FIXTURE_VERSIONS, startedAt=datetime.now(timezone.utc).isoformat()),
    ).status_code == 201

    _setup_consented_driver(client, driver_a)
    _setup_consented_driver(client, driver_b)

    conv_a = str(uuid4())
    first = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={
            "conversationId": conv_a,
            "message": "What stood out in my most recent completed session?",
            "sessionIds": [session_a],
        },
    )
    assert first.status_code == 200, first.json()
    assert first.headers["cache-control"] == "private, no-store"
    assert first.headers["x-request-id"]
    first_body = first.json()
    assert first_body["conversationId"] == conv_a
    assert first_body["scope"] == [session_a]
    assert first_body["generatedAt"]
    assert "incidents/hour" in first_body["reply"]

    # Inspect exact outbound payload received by the isolated test adapter.
    outbound_1 = adapter.sent_payloads[-1]
    assert outbound_1["history"] == []
    serialized = json.dumps(outbound_1)
    for forbidden in (
        "EXCLUDED_RAW_SERIES",
        "excluded-contact@example.net",
        "Excluded Contact Person",
        session_b,
        active_session_a,
        "video/webm",
        "clipId",
        "wrappedKey",
        "deviceId",
        "coordinates",
        "latitude",
        "longitude",
        "local-test-chatgpt-primary",
    ):
        assert forbidden not in serialized

    ctx_sessions = outbound_1["drivingContext"]["sessions"]
    assert len(ctx_sessions) == 1
    assert ctx_sessions[0]["sessionId"] == session_a
    assert ctx_sessions[0]["coverage"] == 1.0
    assert ctx_sessions[0]["incidentCount"] == 1
    assert ctx_sessions[0]["events"] == [{
        "eventId": inc_id,
        "class": "drowsiness",
        "relativeStartMs": 20000,
        "durationMs": 30000,
        "severity": "initial",
    }]
    assert any(
        m["code"] == "incidentsPerHour" and m["unit"] == "incidents/hour" and "session-summary-v1" in m["method"]
        for m in ctx_sessions[0]["validatedMetrics"]
    )

    # Multi-turn follow-up sends volatile history without DB persistence.
    second = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={
            "conversationId": conv_a,
            "message": "How long did that incident last?\nPlease summarize.",
            "sessionIds": [session_a],
        },
    )
    assert second.status_code == 200
    outbound_2 = adapter.sent_payloads[-1]
    assert outbound_2["history"] == [
        {"role": "user", "content": "What stood out in my most recent completed session?"},
        {"role": "assistant", "content": first_body["reply"]},
    ]

    # Foreign, mixed, incomplete, expired, deleted, and unknown sessionIds are denied neutrally with 404.
    expired_session_a, _ = _seed_completed_session(client, driver_a, owner_a, migrate, with_analytics=False)
    with migrate.begin() as conn:
        conn.execute(text("""
            INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, reason, effective_at)
            VALUES ('session_expiry', :ref, :actor, :owner, 'expired', clock_timestamp() - interval '1 minute')
        """), {"ref": expired_session_a, "actor": subject_a, "owner": owner_a})

    for bad_ids in (
        [session_b],
        [session_a, session_b],
        [active_session_a],
        [expired_session_a],
        [str(uuid4())],
    ):
        denied = client.post(
            f"{CHAT}/chatgpt/messages",
            headers=driver_a,
            json={"conversationId": conv_a, "message": "Check session", "sessionIds": bad_ids},
        )
        assert denied.status_code == 404
        assert denied.json()["code"] == "resource_unavailable"

    # Zero chat rows written to PostgreSQL.
    with engine.begin() as conn:
        conn.execute(text("SELECT set_config('rafiq.driver_subject', :s, true)"), {"s": subject_a})
        chat_row = conn.execute(text("""
            SELECT connection_status, consent_decision FROM rafiq_fixture.chat_connections WHERE provider = 'chatgpt'
        """)).mappings().one()
        assert chat_row["connection_status"] == "connected"
        assert chat_row["consent_decision"] == "granted"

    # Driver B using the same conversationId gets an isolated empty history & own scope only.
    other_turn = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_b,
        json={"conversationId": conv_a, "message": "What stood out in my most recent completed session?"},
    )
    assert other_turn.status_code == 200
    assert other_turn.json()["scope"] == [session_b]
    assert adapter.sent_payloads[-1]["history"] == []

    # Report request cannot author/start reports or mutate preferences/contacts.
    report_turn = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_a, "message": "Can you write a driving report for me?"},
    )
    assert report_turn.status_code == 200
    assert "cannot start or submit reports" in report_turn.json()["reply"]
    assert client.get(ACCOUNT + "/preferences", headers=driver_a).json()["warningVisibility"] == "enhanced"

    # Close chat discards volatile history and prevents reuse of the closed conversationId for that owner.
    assert client.delete(f"{CHAT}/chatgpt/conversations/{conv_a}", headers=driver_a).status_code == 204
    assert client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_a, "message": "Follow up after close"},
    ).status_code == 409

    # Driver B's conversation with the same UUID remains unaffected by Driver A's close.
    b_followup = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_b,
        json={"conversationId": conv_a, "message": "Still open for B?"},
    )
    assert b_followup.status_code == 200
    assert len(adapter.sent_payloads[-1]["history"]) == 2

    # Driver B calling closeChat with Driver A's conversationId cannot clear Driver A's conversation.
    conv_a_2 = str(uuid4())
    assert client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_a_2, "message": "Start second conversation"},
    ).status_code == 200
    assert client.delete(f"{CHAT}/chatgpt/conversations/{conv_a_2}", headers=driver_b).status_code == 204
    assert client.delete(f"{CHAT}/chatgpt/conversations/not-a-uuid", headers=driver_a).status_code == 422
    a_2_followup = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_a_2, "message": "Follow up after foreign close attempt"},
    )
    assert a_2_followup.status_code == 200
    assert len(adapter.sent_payloads[-1]["history"]) == 2


def test_inflight_close_revoke_and_session_deletion_suppress_replies(chat_drivers):
    client, _, _, migrate, adapter, (_, driver_a), _ = chat_drivers
    owner_a = client.get(ACCOUNT, headers=driver_a).json()["accountId"]
    session_a, _ = _seed_completed_session(client, driver_a, owner_a, migrate, with_analytics=True)
    _setup_consented_driver(client, driver_a)

    # 1. Close chat while sendChatMessage is in flight -> reply is suppressed.
    conv_1 = str(uuid4())

    def close_mid_flight(_payload):
        assert client.delete(f"{CHAT}/chatgpt/conversations/{conv_1}", headers=driver_a).status_code == 204
        return "Should never be returned"

    adapter.on_send = close_mid_flight
    try:
        res_close = client.post(
            f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_1, "message": "Question 1"}
        )
        assert res_close.status_code == 409
    finally:
        adapter.on_send = None

    # 2. Revoke consent while sendChatMessage is in flight -> reply is suppressed.
    conv_2 = str(uuid4())

    def revoke_mid_flight(_payload):
        assert client.put(
            f"{CHAT}/chatgpt/consent",
            headers=driver_a,
            json={"decision": "revoke", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION},
        ).status_code == 200
        return "Should never be released after revoke"

    adapter.on_send = revoke_mid_flight
    try:
        res_revoke = client.post(
            f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_2, "message": "Question 2"}
        )
        assert res_revoke.status_code == 409
        assert res_revoke.json()["code"] == "consent_revoked"
    finally:
        adapter.on_send = None

    # Re-grant consent; verify prior conversation cannot retain invalidated turn.
    assert client.put(
        f"{CHAT}/chatgpt/consent",
        headers=driver_a,
        json={"decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION},
    ).status_code == 200
    after_regrant = client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_2, "message": "Fresh turn"}
    )
    assert after_regrant.status_code == 200
    assert adapter.sent_payloads[-1]["history"] == []

    # 3. Delete source session while sendChatMessage is in flight -> suppressed with 404.
    conv_3 = str(uuid4())

    def delete_session_mid_flight(_payload):
        assert client.delete(f"{SESSIONS}/{session_a}", headers=driver_a).status_code == 204
        return "Should not leak deleted session"

    adapter.on_send = delete_session_mid_flight
    try:
        res_deleted = client.post(
            f"{CHAT}/chatgpt/messages",
            headers=driver_a,
            json={"conversationId": conv_3, "message": "Tell me about deleted session", "sessionIds": [session_a]},
        )
        assert res_deleted.status_code == 404
    finally:
        adapter.on_send = None

    # Deleted session is also excluded from auto-selection.
    after_delete = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": str(uuid4()), "message": "Any sessions left?"},
    )
    assert after_delete.status_code == 200
    assert after_delete.json()["scope"] == []


def test_credential_and_consent_version_isolation_and_zero_app_logging(chat_drivers, caplog):
    client, _, _, _, adapter, (_, driver_a), _ = chat_drivers
    _setup_consented_driver(client, driver_a)
    conv_id = str(uuid4())
    secret_question = "Sensitive driver question about drowsiness"

    with caplog.at_level(logging.DEBUG):
        first = client.post(
            f"{CHAT}/chatgpt/messages",
            headers=driver_a,
            json={"conversationId": conv_id, "message": secret_question},
        )
        assert first.status_code == 200
        assert secret_question not in caplog.text
        assert first.json()["reply"] not in caplog.text
        assert "local-test-chatgpt-primary" not in caplog.text

    # Disclosure version update forces fresh consent and clears/isolates prior turns.
    adapter.disclosure_version = "chat-disclosure-2"
    adapter.disclosure = "Updated disclosure terms."
    assert client.post(
        f"{CHAT}/chatgpt/messages", headers=driver_a, json={"conversationId": conv_id, "message": "Follow-up"}
    ).status_code == 409
    assert client.put(
        f"{CHAT}/chatgpt/consent",
        headers=driver_a,
        json={"decision": "grant", "disclosureVersion": "chat-disclosure-2"},
    ).status_code == 200
    after_consent_change = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_id, "message": "After consent update"},
    )
    assert after_consent_change.status_code == 200
    assert adapter.sent_payloads[-1]["history"] == []

    # Reconnecting (replacing credential generation) clears/isolates prior turns.
    _connect_provider(client, driver_a, provider="chatgpt", code="local_test_secondary_ok")
    assert client.put(
        f"{CHAT}/chatgpt/consent",
        headers=driver_a,
        json={"decision": "grant", "disclosureVersion": "chat-disclosure-2"},
    ).status_code == 200
    after_cred_change = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=driver_a,
        json={"conversationId": conv_id, "message": "After credential change"},
    )
    assert after_cred_change.status_code == 200
    assert adapter.sent_payloads[-1]["history"] == []


@pytest.mark.hosted_chat
@pytest.mark.parametrize("accounts", ["hosted-validation", None], indirect=True)
def test_hosted_mode_rejects_chat_messages_even_with_local_test_row(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers, json={
        "version": "controlled-use-1", "accepted": True,
    }).status_code == 200
    resp = client.post(
        f"{CHAT}/chatgpt/messages",
        headers=headers,
        json={"conversationId": str(uuid4()), "message": "Hello"},
    )
    assert resp.status_code == 409
    assert resp.json()["code"] == "provider_not_qualified"
