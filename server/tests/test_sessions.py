from datetime import datetime, timezone
from uuid import uuid4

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
                              "acceptedVersion": "controlled-use-1", "sessionId": session_id, "deviceId": body["deviceId"], "state": "active"}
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
    item_id = uuid4()
    assert client.put(SESSIONS + "/" + session_id + "/sync", headers=headers,
                      json={"keyId": key["keyId"], "items": [sync_item(item_id, end_ms=1700)]}).status_code == 200

    ended = client.put(SESSIONS + "/" + session_id + "/finalization", headers=headers, json={
        "kind": "interrupted", "elapsedMs": 1700, "requiredItemIds": [str(item_id)],
    })
    assert ended.status_code == 200
    assert ended.json()["finalizationKind"] == "interrupted"
    # An interrupted end records the time it was recognized, not a driver-reported end.
    assert ended.json()["endedAt"] is not None
    assert ended.json()["lastDurableObservationMs"] == 1700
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
