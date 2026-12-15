from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from json import dumps
from uuid import uuid4

from cryptography.hazmat.primitives.keywrap import aes_key_wrap
from sqlalchemy import event, text
from sqlalchemy.engine import Engine

from fixture.analytics import AnalyticsProvenance, AnalyticsValidation, ValidatedAnalytics
from fixture.sync import FIXTURE_WRAP_KEY
from test_accounts import ACCOUNT, accounts, published_conditions
from test_sessions import SESSIONS, VERSIONS, admitted_driver, start_body

DEVICE_KEYS = "/api/v1/device-keys"
QUALIFICATION = "/api/v1/qualification/reaching"
PAYLOAD = urlsafe_b64encode(b"fixture-payload-" + b"0" * 32).decode().rstrip("=")


def token(value: bytes) -> str:
    return urlsafe_b64encode(value).decode().rstrip("=")


def registration(device, *, key_id=None, raw_key=b"k" * 32, key_version="wrap-1"):
    wrapped = aes_key_wrap(FIXTURE_WRAP_KEY, raw_key)
    return {
        "keyId": str(key_id or uuid4()),
        "deviceId": str(device),
        "keyVersion": key_version,
        "algorithm": "aes-kw-fixture",
        "wrappedKey": token(wrapped),
    }


def sync_item(item_id, *, versions=VERSIONS, payload=PAYLOAD, end_ms=1200):
    return {
        "itemId": str(item_id),
        "kind": "observationInterval",
        "schemaVersion": "local-item-1",
        "versions": versions,
        "payload": payload,
        "endMs": end_ms,
    }


def test_device_key_is_owner_bound_replay_safe_and_unwraps_once(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, _ = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    device, key_id, raw = uuid4(), uuid4(), b"r" * 32
    body = registration(device, key_id=key_id, raw_key=raw)

    first = client.put(DEVICE_KEYS, headers=headers_a, json=body)
    replay = client.put(DEVICE_KEYS, headers=headers_a, json=body)
    assert first.status_code == replay.status_code == 200
    assert first.json() == replay.json() == body
    assert first.headers["cache-control"] == "private, no-store"

    denied_get = client.get(DEVICE_KEYS + "/" + str(key_id), headers=headers_b)
    denied_unwrap = client.post(DEVICE_KEYS + "/unwrap", headers=headers_b, json=body)
    assert denied_get.status_code == denied_unwrap.status_code == 404
    assert denied_get.json()["code"] == denied_unwrap.json()["code"] == "resource_unavailable"

    unwrapped = client.post(DEVICE_KEYS + "/unwrap", headers=headers_a, json=body)
    assert unwrapped.status_code == 200
    assert unwrapped.json()["dataKey"] == token(raw)
    assert "wrappedKey" not in unwrapped.json()

    conflict = client.put(DEVICE_KEYS, headers=headers_a, json=registration(device))
    assert conflict.status_code == 409 and conflict.json()["code"] == "device_key_conflict"
    stale = client.post(DEVICE_KEYS + "/unwrap", headers=headers_a,
                        json={**body, "deviceId": str(uuid4())})
    assert stale.status_code == 409 and stale.json()["code"] == "device_key_conflict"


def test_canonical_device_key_routes_are_device_and_owner_scoped(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, _ = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    device, key_id, raw = uuid4(), uuid4(), b"c" * 32
    body = registration(device, key_id=key_id, raw_key=raw)
    canonical = "/api/v1/devices/" + str(device) + "/key"

    stored = client.put(canonical, headers=headers_a, json=body)
    assert stored.status_code == 200 and stored.json() == body
    assert stored.headers["cache-control"] == "private, no-store"
    assert client.put(canonical, headers=headers_a, json=body).json() == body
    assert client.get(canonical + "/" + str(key_id), headers=headers_a).json() == body
    assert client.get(canonical + "/" + str(key_id), headers=headers_b).status_code == 404

    wrong_device = "/api/v1/devices/" + str(uuid4()) + "/key"
    for response in (
        client.put(wrong_device, headers=headers_a, json=body),
        client.post(wrong_device + "/unwrap", headers=headers_a, json=body),
        client.get(wrong_device + "/" + str(key_id), headers=headers_a),
    ):
        assert response.status_code == 404
        assert response.json()["code"] == "resource_unavailable"
    assert client.get(canonical + "/" + str(uuid4()), headers=headers_a).status_code == 404

    unwrapped = client.post(canonical + "/unwrap", headers=headers_a, json=body)
    assert unwrapped.status_code == 200 and unwrapped.json()["dataKey"] == token(raw)
    assert "wrappedKey" not in unwrapped.json()
    assert client.post(canonical + "/unwrap", headers=headers_b, json=body).status_code == 404


def test_sync_receipts_preserve_original_writes_and_finalization_requires_committed_ids(
    accounts, published_conditions,
):
    client, session, _ = accounts
    headers_a, _ = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    device = uuid4()
    key = registration(device)
    assert client.put(DEVICE_KEYS, headers=headers_a, json=key).status_code == 200
    session_id, payload = str(uuid4()), start_body(device=device)
    assert client.put(SESSIONS + "/" + session_id, headers=headers_a, json=payload).status_code == 201

    committed_id, invalid_id = uuid4(), uuid4()
    batch = {"keyId": key["keyId"], "items": [
        sync_item(committed_id),
        sync_item(invalid_id, versions={"catalog": "wrong", "model": "wrong", "policy": "wrong"}),
    ]}
    result = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_a, json=batch)
    assert result.status_code == 200
    committed_receipt, invalid_receipt = result.json()["receipts"]
    assert (committed_receipt["itemId"], committed_receipt["status"]) == (str(committed_id), "committed")
    assert (invalid_receipt["itemId"], invalid_receipt["status"]) == (str(invalid_id), "invalid")
    assert invalid_receipt["detail"] == "Versions are incompatible with this session"

    same = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_a,
                      json={"keyId": key["keyId"], "items": [sync_item(committed_id)]})
    assert same.json()["receipts"] == [{**committed_receipt, "status": "duplicate"}]
    same_invalid = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_a,
                              json={"keyId": key["keyId"], "items": [batch["items"][1]]})
    assert same_invalid.json()["receipts"] == [invalid_receipt]
    changed_invalid = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_a,
                                 json={"keyId": key["keyId"], "items": [sync_item(invalid_id)]})
    assert changed_invalid.json()["receipts"][0]["status"] == "conflict"
    changed = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_a,
                         json={"keyId": key["keyId"], "items": [sync_item(committed_id, payload=token(b"different-" + b"1" * 32))]})
    assert changed.json()["receipts"][0]["status"] == "conflict"
    assert changed.json()["receipts"][0]["detail"] == "A different payload was already committed for this ID"
    changed_metadata = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_a,
                                  json={"keyId": key["keyId"], "items": [
                                      {**sync_item(committed_id), "endMs": 9999},
                                  ]})
    assert changed_metadata.json()["receipts"][0]["status"] == "conflict"

    denied_state = client.get(SESSIONS + "/" + session_id + "/sync", headers=headers_b)
    denied_sync = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers_b, json=batch)
    denied_finalize = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers_b, json={
        "kind": "interrupted", "requiredItemIds": [str(committed_id)],
    })
    for denied in (denied_state, denied_sync, denied_finalize):
        assert denied.status_code == 404 and denied.json()["code"] == "resource_unavailable"
    state = client.get(SESSIONS + "/" + session_id + "/sync", headers=headers_a)
    assert state.json()["durableItemIds"] == [str(committed_id)]

    incomplete = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers_a, json={
        "kind": "normal", "endedAt": "2026-11-30T10:00:00Z", "elapsedMs": 1200,
        "requiredItemIds": [str(invalid_id)],
    })
    assert incomplete.status_code == 409 and incomplete.json()["code"] == "sync_incomplete"

    ended = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers_a, json={
        "kind": "normal", "endedAt": "2026-11-30T10:00:01Z", "elapsedMs": 1200,
        "requiredItemIds": [str(committed_id)],
    })
    assert ended.status_code == 200
    assert ended.json()["state"] == "ended" and ended.json()["lastDurableObservationMs"] == 1200


def test_analytics_and_reaching_disposition_never_claim_unvalidated_results(accounts, published_conditions):
    client, session, engine = accounts
    subject, headers = session()
    controlled = client.put(ACCOUNT + "/controlled-use", headers=headers,
                            json={"version": "controlled-use-1", "accepted": True})
    assert controlled.status_code == 200
    owner = controlled.json()["accountId"]
    device = uuid4()
    key = registration(device)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200
    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body(device=device)).status_code == 201
    item_id = uuid4()
    synced = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers,
                        json={"keyId": key["keyId"], "items": [sync_item(item_id)]})
    assert synced.status_code == 200
    pending = client.get(SESSIONS + "/" + session_id + "/analytics", headers=headers)
    assert pending.status_code == 200 and pending.json()["state"] == "pending"
    assert pending.json()["result"] is None

    end = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers, json={
        "kind": "normal", "endedAt": "2026-11-30T10:00:00Z", "elapsedMs": 1200,
        "requiredItemIds": [str(item_id)],
    })
    assert end.status_code == 200
    unavailable = client.get(SESSIONS + "/" + session_id + "/analytics", headers=headers)
    assert unavailable.status_code == 200
    assert unavailable.json()["state"] == "unavailable"
    assert "No validated R output" in unavailable.json()["reason"]

    provenance = AnalyticsProvenance(
        inputRevision="input-1", methodVersion="method-1", analysisVersion="analysis-1",
        observationUnit="session", validation=AnalyticsValidation(
            independentRerun=True, matchingCounts=True, maxAbsoluteError=0.0,
            reviewer="reviewer-1", reviewedAt=datetime(2026, 11, 30, tzinfo=timezone.utc),
            publicationRevision="publication-1",
        ),
    )
    mismatched = ValidatedAnalytics(
        sessionId=uuid4(), versions=VERSIONS, provenance=provenance,
        behaviors=[], metrics=[], limitations=[],
    ).model_dump(mode="json")
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        connection.execute(text("""
            INSERT INTO rafiq_fixture.analytics_results (session_id, driver_id, versions, provenance, result)
            VALUES (:session, :owner, CAST(:versions AS jsonb), CAST(:provenance AS jsonb), CAST(:result AS jsonb))
        """), {
            "session": session_id, "owner": owner, "versions": dumps(VERSIONS),
            "provenance": dumps(provenance.model_dump(mode="json")), "result": dumps(mismatched),
        })
    bound = client.get(SESSIONS + "/" + session_id + "/analytics", headers=headers)
    assert bound.status_code == 200
    assert bound.json()["state"] == "unavailable"
    assert "do not match" in bound.json()["reason"]

    reaching = client.get(QUALIFICATION, headers=headers)
    assert reaching.status_code == 200
    body = reaching.json()
    assert body["state"] == "pending" and body["enabled"] is False
    assert [gate["id"] for gate in body["gates"]] == [
        "reachingLabel", "requiredCues", "timingCriteria",
        "heldOutEvidence", "independentReview", "ownerApproval",
    ]
    assert all(gate["status"] == "pending" and gate["evidenceRef"] is None
               and gate["approvedBy"] is None for gate in body["gates"])


def test_concurrent_retries_commit_one_item_and_one_device_key(accounts, published_conditions):
    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    device, key_id = uuid4(), uuid4()
    key_body = registration(device, key_id=key_id)

    with ThreadPoolExecutor(max_workers=2) as pool:
        keys = list(pool.map(lambda _: client.put(DEVICE_KEYS, headers=headers, json=key_body), range(2)))
    assert all(result.status_code == 200 for result in keys)
    assert {result.json()["keyId"] for result in keys} == {str(key_id)}

    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body(device=device)).status_code == 201
    item_id = uuid4()
    batch = {"keyId": str(key_id), "items": [sync_item(item_id)]}
    with ThreadPoolExecutor(max_workers=2) as pool:
        syncs = list(pool.map(
            lambda _: client.put(SESSIONS + "/" + session_id + "/sync", headers=headers, json=batch),
            range(2),
        ))
    assert all(result.status_code == 200 for result in syncs)
    receipts = [receipt for result in syncs for receipt in result.json()["receipts"]]
    assert {receipt["status"] for receipt in receipts} == {"committed", "duplicate"}
    assert client.get(SESSIONS + "/" + session_id + "/sync", headers=headers).json()["durableItemIds"] == [str(item_id)]


def test_record_ids_cannot_be_reused_across_owners(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, _ = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    device_a, device_b = uuid4(), uuid4()
    key_a, key_b = registration(device_a), registration(device_b)
    assert client.put(DEVICE_KEYS, headers=headers_a, json=key_a).status_code == 200
    assert client.put(DEVICE_KEYS, headers=headers_b, json=key_b).status_code == 200
    session_a, session_b = str(uuid4()), str(uuid4())
    assert client.put(SESSIONS + "/" + session_a, headers=headers_a,
                      json=start_body(device=device_a)).status_code == 201
    assert client.put(SESSIONS + "/" + session_b, headers=headers_b,
                      json=start_body(device=device_b)).status_code == 201

    item_id = uuid4()
    first = client.put(SESSIONS + "/" + session_a + "/sync", headers=headers_a,
                       json={"keyId": key_a["keyId"], "items": [sync_item(item_id)]})
    assert first.json()["receipts"][0]["status"] == "committed"
    reused = client.put(SESSIONS + "/" + session_b + "/sync", headers=headers_b,
                        json={"keyId": key_b["keyId"], "items": [sync_item(item_id)]})
    assert reused.status_code == 200
    assert reused.json()["receipts"][0]["status"] == "conflict"
    assert "another owner or session" in reused.json()["receipts"][0]["detail"]
    assert client.get(SESSIONS + "/" + session_b + "/sync", headers=headers_b).json()["durableItemIds"] == []


def test_sync_statement_count_does_not_grow_with_batch_size(accounts, published_conditions):
    # Every statement is a round trip made while the shared identity lock is held, and a
    # long hold starves emergency confirmation, which needs the exclusive form of that lock.
    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    device = uuid4()
    key = registration(device)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200
    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body(device=device)).status_code == 201

    def statements_for(count):
        statements = []

        def record(_connection, _cursor, statement, *_):
            statements.append(statement)

        event.listen(Engine, "before_cursor_execute", record)
        try:
            response = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers, json={
                "keyId": key["keyId"], "items": [sync_item(uuid4()) for _ in range(count)],
            })
        finally:
            event.remove(Engine, "before_cursor_execute", record)
        assert response.status_code == 200
        assert [receipt["status"] for receipt in response.json()["receipts"]] == ["committed"] * count
        return len(statements)

    assert statements_for(100) == statements_for(1)


def test_repeated_record_ids_in_one_batch_keep_the_first_write(accounts, published_conditions):
    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    device = uuid4()
    key = registration(device)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200
    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body(device=device)).status_code == 201
    first, other, invalid = uuid4(), uuid4(), uuid4()
    wrong = {"catalog": "wrong", "model": "wrong", "policy": "wrong"}

    response = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers, json={
        "keyId": key["keyId"], "items": [
            sync_item(first), sync_item(other), sync_item(first),
            sync_item(first, payload=token(b"different-" + b"1" * 32)),
            sync_item(invalid, versions=wrong), sync_item(invalid, versions=wrong),
        ],
    })

    assert response.status_code == 200
    receipts = response.json()["receipts"]
    assert [receipt["itemId"] for receipt in receipts] == list(map(str, (first, other, first, first, invalid, invalid)))
    assert [receipt["status"] for receipt in receipts] == [
        "committed", "committed", "duplicate", "conflict", "invalid", "invalid",
    ]
    state = client.get(SESSIONS + "/" + session_id + "/sync", headers=headers).json()
    assert set(state["durableItemIds"]) == {str(first), str(other)}
