from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from time import monotonic, sleep
from uuid import UUID, uuid4

import pytest
from sqlalchemy import text

from fixture.sessions import Finalization, finalize_session
from fixture.sync import SyncBatch, sync_items
from test_accounts import ACCOUNT, accounts, published_conditions

SESSIONS = "/api/v1/sessions"
VERSIONS = {"catalog": "fixture-catalog-1", "model": "fixture-model-1", "policy": "fixture-policy-1"}


def start_body(*, decision="declined", consent="consent-0", device=None, **overrides):
    body = {
        "deviceId": str(device or uuid4()),
        "startedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "versions": VERSIONS,
        "readiness": {
            "cameraReady": True, "assetsReady": True, "stationary": True,
            "recordingDecision": decision, "operatingMode": "stationary", "supervisorDelegated": False,
        },
        "consentRevision": consent,
        "monitoringTabId": str(uuid4()),
    }
    body.update(overrides)
    return body


def admitted_driver(client, session, *, decision="declined"):
    _, headers = session()
    result = client.put(ACCOUNT + "/controlled-use", headers=headers,
                        json={"version": "controlled-use-1", "accepted": True})
    assert result.status_code == 200
    return headers, result.json()["accountId"]


def test_admission_is_idempotent_and_owner_scoped(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, owner_a = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    session_id, body = str(uuid4()), start_body()
    first = client.put(SESSIONS + "/" + session_id, headers=headers_a, json=body)
    replay = client.put(SESSIONS + "/" + session_id, headers=headers_a, json=body)
    assert first.status_code == 201 and replay.status_code == 200
    assert replay.json() == first.json()
    assert first.headers["cache-control"] == "private, no-store"
    assert first.json()["state"] == "active" and first.json()["analyticsState"] == "pending"
    assert first.json()["finalizationKind"] is None

    assert client.get(SESSIONS + "/" + session_id, headers=headers_b).status_code == 404
    listed = client.get(SESSIONS, headers=headers_b).json()
    assert listed["items"] == [] and listed["nextCursor"] is None
    assert [item["sessionId"] for item in client.get(SESSIONS, headers=headers_a).json()["items"]] == [session_id]

    changed = client.put(SESSIONS + "/" + session_id, headers=headers_a,
                         json={**body, "deviceId": str(uuid4())})
    assert changed.status_code == 409 and changed.json()["code"] == "session_conflict"
    context = client.get(ACCOUNT + "/session-context?sessionId=" + session_id + "&destination=session",
                         headers=headers_a)
    assert context.json() == {"destination": "session", "accountId": owner_a,
                              "acceptedVersion": "controlled-use-1", "sessionId": session_id,
                              "deviceId": body["deviceId"], "state": "active", "operatingMode": "stationary"}
    assert client.get(ACCOUNT + "/session-context?sessionId=" + session_id + "&destination=summary",
                      headers=headers_b).status_code == 404


def test_owner_session_list_pages_newest_first_with_opaque_cursor(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, _ = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    ids = []
    for hour in range(3):
        session_id = str(uuid4())
        started_at = datetime(2026, 11, 30, 10 + hour, tzinfo=timezone.utc)
        admitted = client.put(SESSIONS + "/" + session_id, headers=headers_a,
                              json=start_body(startedAt=started_at.isoformat().replace("+00:00", "Z")))
        assert admitted.status_code == 201
        ids.append(session_id)

    first_page = client.get(SESSIONS + "?limit=2", headers=headers_a)
    assert first_page.status_code == 200
    assert [item["sessionId"] for item in first_page.json()["items"]] == list(reversed(ids))[:2]
    cursor = first_page.json()["nextCursor"]
    assert cursor

    second_page = client.get(SESSIONS + "?limit=2&cursor=" + cursor, headers=headers_a)
    assert [item["sessionId"] for item in second_page.json()["items"]] == list(reversed(ids))[2:]
    assert second_page.json()["nextCursor"] is None
    assert client.get(SESSIONS + "?cursor=not-a-cursor", headers=headers_a).status_code == 404
    assert client.get(SESSIONS + "?limit=0", headers=headers_a).status_code == 422
    # The cursor itself conveys no authority: the other driver sees no owned rows.
    assert client.get(SESSIONS + "?limit=2&cursor=" + cursor, headers=headers_b).json()["items"] == []


def test_supervised_admission_requires_delegation_and_returns_owned_session_mode(accounts, published_conditions):
    client, session, _ = accounts
    owner, _ = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    session_id = str(uuid4())
    path = SESSIONS + "/" + session_id
    context_path = ACCOUNT + "/session-context?sessionId=" + session_id + "&destination=session"
    body = start_body()
    body["readiness"]["operatingMode"] = "supervised"
    assert client.put(path, headers=owner, json=body).status_code == 422

    body["readiness"]["supervisorDelegated"] = True
    assert client.put(path, headers=owner, json=body).status_code == 201
    assert client.get(context_path, headers=owner).json()["operatingMode"] == "supervised"
    assert client.get(context_path, headers=other).status_code == 404


def test_equal_microsecond_timestamp_paging_defaults_to_25_and_orders_by_session_id(accounts, published_conditions):
    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    started_at = datetime(2026, 11, 30, 10, microsecond=123456, tzinfo=timezone.utc)
    ids = []
    for _ in range(26):
        session_id = str(uuid4())
        assert client.put(SESSIONS + '/' + session_id, headers=headers,
                          json=start_body(startedAt=started_at.isoformat().replace('+00:00', 'Z'))).status_code == 201
        ids.append(session_id)

    first = client.get(SESSIONS, headers=headers)
    assert first.status_code == 200
    assert len(first.json()['items']) == 25
    assert first.json()['nextCursor']
    first_ids = [item['sessionId'] for item in first.json()['items']]
    assert first_ids == sorted(ids, reverse=True)[:25]

    second = client.get(SESSIONS + '?cursor=' + first.json()['nextCursor'], headers=headers)
    assert second.status_code == 200
    assert [item['sessionId'] for item in second.json()['items']] == sorted(ids, reverse=True)[25:]
    assert second.json()['nextCursor'] is None


def test_normal_end_replays_safely_and_rejects_unverified_records(accounts, published_conditions):
    from test_sync import registration, sync_item

    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    device = uuid4()
    key = registration(device)
    assert client.put("/api/v1/device-keys", headers=headers, json=key).status_code == 200
    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body(device=device)).status_code == 201
    item_id = uuid4()
    synced = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers,
                        json={"keyId": key["keyId"], "items": [sync_item(item_id)]})
    assert synced.status_code == 200

    missing = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers,
                         json={"kind": "normal", "endedAt": datetime.now(timezone.utc).isoformat(),
                               "elapsedMs": 1200, "requiredItemIds": [str(uuid4())]})
    assert missing.status_code == 409 and missing.json()["code"] == "sync_incomplete"

    end = {"kind": "normal", "endedAt": datetime.now(timezone.utc).isoformat(),
           "elapsedMs": 1200, "requiredItemIds": [str(item_id)]}
    first = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers, json=end)
    replay = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers, json=end)
    assert first.status_code == replay.status_code == 200
    assert replay.json() == first.json()
    assert first.json()["state"] == "ended" and first.json()["endedAt"] is not None
    assert first.json()["finalizationKind"] == "normal"
    changed = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers,
                         json={**end, "elapsedMs": 1201})
    assert changed.status_code == 409 and changed.json()["code"] == "session_conflict"
    reopened = client.put(SESSIONS + "/" + session_id, headers=headers, json=start_body())
    assert reopened.status_code == 409 and reopened.json()["code"] == "session_ended"


@pytest.fixture
def session_for_race(accounts, published_conditions):
    from test_sync import registration, sync_item

    client, session, engine = accounts
    subject, credentials = session()
    headers, owner = admitted_driver(client, lambda: (subject, credentials))
    device, session_id, item_id = uuid4(), uuid4(), uuid4()
    key = registration(device)
    assert client.put("/api/v1/device-keys", headers=headers, json=key).status_code == 200
    url = SESSIONS + "/" + str(session_id)
    assert client.put(url, headers=headers, json=start_body(device=device)).status_code == 201
    assert client.put(url + "/sync", headers=headers, json={
        "keyId": key["keyId"], "items": [sync_item(item_id)],
    }).json()["receipts"][0]["status"] == "committed"
    end = {"kind": "normal", "endedAt": datetime.now(timezone.utc).isoformat(),
           "elapsedMs": 1800, "requiredItemIds": [str(item_id)]}
    pending_batch = {"keyId": key["keyId"], "items": [sync_item(uuid4(), end_ms=1800)]}
    return client, engine, headers, subject, UUID(owner), session_id, end, pending_batch


def wait_for_blocked_session_write(connection, contender):
    """Hold the first transaction until PostgreSQL sees the API request waiting for it."""
    deadline = monotonic() + 3
    while monotonic() < deadline:
        if contender.done():
            pytest.fail(f"Concurrent request completed before the lock was released: {contender.result().status_code}")
        connection.execute(text("SELECT pg_stat_clear_snapshot()"))
        if connection.execute(text("""
            SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
            )
        """)).scalar_one():
            return
        sleep(0.02)
    pytest.fail("PostgreSQL did not report the concurrent session request waiting for the first transaction")


@pytest.mark.parametrize(("competing_request", "expected_status", "expected_code"), [
    ("same", 200, None),
    ("different", 409, "session_conflict"),
    ("sync", 409, "session_ended"),
])
def test_concurrent_requests_classify_the_winning_finalization(
    session_for_race, competing_request, expected_status, expected_code,
):
    client, engine, headers, subject, owner, session_id, end, pending_batch = session_for_race
    url = SESSIONS + "/" + str(session_id)
    endpoint = url + ("/sync" if competing_request == "sync" else "/finalization")
    body = {
        "same": end,
        "different": {**end, "kind": "interrupted", "endedAt": None, "elapsedMs": None},
        "sync": pending_batch,
    }[competing_request]

    with ThreadPoolExecutor(max_workers=1) as caller:
        with engine.begin() as connection:
            connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"), {"subject": subject})
            winner = finalize_session(connection, owner, session_id, Finalization.model_validate(end))
            contender = caller.submit(client.put, endpoint, headers=headers, json=body)
            wait_for_blocked_session_write(connection, contender)
        response = contender.result(timeout=5)

    assert response.status_code == expected_status
    if expected_code is None:
        assert response.json() == winner
    else:
        assert response.json()["code"] == expected_code
    assert client.get(url, headers=headers).json() == winner
    assert client.get(url + "/sync", headers=headers).json()["durableItemIds"] == end["requiredItemIds"]


def test_finalization_waits_for_sync_and_rejects_an_incomplete_manifest(session_for_race):
    client, engine, headers, subject, owner, session_id, end, pending_batch = session_for_race
    url = SESSIONS + "/" + str(session_id) + "/finalization"
    with ThreadPoolExecutor(max_workers=1) as caller:
        with engine.begin() as connection:
            connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"), {"subject": subject})
            synced = sync_items(connection, owner, session_id, SyncBatch.model_validate(pending_batch))
            late_receipt = synced["receipts"][0]
            assert late_receipt["status"] == "committed"
            contender = caller.submit(client.put, url, headers=headers, json=end)
            wait_for_blocked_session_write(connection, contender)
        incomplete = contender.result(timeout=5)

    assert incomplete.status_code == 409 and incomplete.json()["code"] == "sync_incomplete"
    full = {**end, "requiredItemIds": [*end["requiredItemIds"], late_receipt["itemId"]]}
    ended = client.put(url, headers=headers, json=full)
    assert ended.status_code == 200
    assert ended.json()["lastDurableObservationMs"] == 1800


def test_finalization_manifest_must_be_non_empty_and_unique(accounts, published_conditions):
    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body()).status_code == 201
    base = {"kind": "normal", "endedAt": datetime.now(timezone.utc).isoformat(), "elapsedMs": 1200}
    empty = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers,
                       json={**base, "requiredItemIds": []})
    repeated = uuid4()
    duplicate = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers,
                           json={**base, "requiredItemIds": [str(repeated), str(repeated)]})
    assert empty.status_code == duplicate.status_code == 422


def test_interrupted_finalization_keeps_the_last_durable_observation(accounts, published_conditions):
    from test_sync import registration, sync_item

    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    device = uuid4()
    key = registration(device)
    assert client.put("/api/v1/device-keys", headers=headers, json=key).status_code == 200
    session_id = str(uuid4())
    assert client.put(SESSIONS + "/" + session_id, headers=headers,
                      json=start_body(device=device)).status_code == 201
    # One interval per second for the supported 30-minute offline window.
    items = [sync_item(uuid4(), end_ms=second * 1000) for second in range(1, 1801)]
    for offset in range(0, len(items), 100):
        synced = client.put(SESSIONS + "/" + session_id + "/sync", headers=headers,
                            json={"keyId": key["keyId"], "items": items[offset:offset + 100]})
        assert synced.status_code == 200
        assert all(receipt["status"] == "committed" for receipt in synced.json()["receipts"])

    ended = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers, json={
        "kind": "interrupted", "requiredItemIds": [item["itemId"] for item in items],
    })
    assert ended.status_code == 200
    assert ended.json()["finalizationKind"] == "interrupted"
    # An interrupted end records the time it was recognized, not a driver-reported end.
    assert ended.json()["endedAt"] is not None
    assert ended.json()["lastDurableObservationMs"] == 1_800_000
    assert client.get(SESSIONS + "/" + session_id, headers=headers).json() == ended.json()


def test_admission_checks_stationary_readiness_and_current_consent(accounts, published_conditions):
    client, session, _ = accounts
    headers, _ = admitted_driver(client, session)
    unready = client.put(SESSIONS + "/" + str(uuid4()), headers=headers,
                         json=start_body(readiness={**start_body()["readiness"], "stationary": False}))
    assert unready.status_code == 422
    assert any(error["pointer"] == "/readiness/stationary" for error in unready.json()["errors"])

    stale = client.put(SESSIONS + "/" + str(uuid4()), headers=headers,
                       json=start_body(decision="granted", consent="consent-99"))
    assert stale.status_code == 409 and stale.json()["code"] == "recording_consent_changed"
