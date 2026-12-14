from datetime import datetime, timedelta, timezone
import json
import os
from uuid import uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest
from sqlalchemy import text

from fixture.database import engine_for
from test_accounts import accounts, published_conditions  # noqa: F401
from test_sessions import SESSIONS, VERSIONS, admitted_driver, start_body
from test_sync import DEVICE_KEYS, registration, sync_item, token


SOURCES = "/api/v1/analysis/what-if/sources"
SERIES = "fixture-what-if-series-v1"


def retained_session(client, headers, owner, *, age=1, series=SERIES, incomplete=False, versions=VERSIONS,
                     labels=None):
    session_id, device = str(uuid4()), str(uuid4())
    path = f"{SESSIONS}/{session_id}"
    started = datetime.now(timezone.utc) - timedelta(minutes=age)
    assert client.put(path, headers=headers, json=start_body(
        device=device, versions=versions, startedAt=started.isoformat(),
    )).status_code == 201
    raw_key = os.urandom(32)
    key = registration(device, raw_key=raw_key)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200

    def record(kind, end_ms, **fields):
        item_id = str(uuid4())
        aad = json.dumps({
            "ownerId": owner, "sessionId": session_id, "deviceId": device,
            "keyId": key["keyId"], "itemId": item_id,
        }, separators=(",", ":")).encode()
        iv = os.urandom(12)
        plaintext = {
            "itemId": item_id, "sessionId": session_id, "schemaVersion": "local-item-1",
            "versions": versions, "kind": kind, "captureTime": started.isoformat(), **fields,
        }
        ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(plaintext).encode(), aad)
        payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
        return {**sync_item(item_id, versions=versions, payload=payload, end_ms=end_ms), "kind": kind}

    samples = [{"atMs": at, "code": "drowsinessScore", "value": 0.72, "unit": "score"}
               for at in range(0, 1100, 100) if not incomplete or at != 700]
    if labels is not None:
        for sample in samples:
            sample["referenceLabel"] = labels.get(sample["atMs"])
    records = [
        record("observationInterval", 1100, startMs=0, endMs=1100, status="usable",
               observableBehaviors=["drowsiness"], reason=None),
        record("observationInterval", 1300, startMs=1100, endMs=1300, status="observationLoss",
               observableBehaviors=[], reason="cameraLost"),
        record("measurement", None, seriesVersion=series, samples=samples),
    ]
    synced = client.put(path + "/sync", headers=headers, json={"keyId": key["keyId"], "items": records})
    assert synced.status_code == 200, synced.json()
    assert all(receipt["status"] == "committed" for receipt in synced.json()["receipts"])
    finalized = client.put(path + "/finalization", headers=headers, json={
        "kind": "normal", "endedAt": (started + timedelta(milliseconds=1300)).isoformat(),
        "elapsedMs": 1300, "requiredItemIds": [item["itemId"] for item in records],
    })
    assert finalized.status_code == 200, finalized.json()
    return session_id


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
def test_what_if_picker_checks_current_owner_compatibility_and_completeness(accounts, published_conditions):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, other_owner = admitted_driver(client, session)
    older = retained_session(client, headers, owner, age=20)
    newer = retained_session(client, headers, owner, age=10)
    incomplete = retained_session(client, headers, owner, incomplete=True)
    incompatible = retained_session(client, headers, owner, series="unsupported-series-1")
    foreign = retained_session(client, other, other_owner)
    page = client.get(SOURCES, params={"limit": 1}, headers=headers)
    assert page.status_code == 200, page.json()
    assert page.headers["Cache-Control"] == "private, no-store"
    assert [item["sessionId"] for item in page.json()["items"]] == [newer]
    cursor = page.json()["nextCursor"]
    second = client.get(SOURCES, params={"limit": 1, "cursor": cursor}, headers=headers)
    assert [item["sessionId"] for item in second.json()["items"]] == [older]
    assert second.json()["nextCursor"] is None
    assert client.get(SOURCES, params={"cursor": cursor}, headers=other).status_code == 404
    changed = ("B" if cursor[0] == "A" else "A") + cursor[1:]
    assert client.get(SOURCES, params={"cursor": changed}, headers=headers).status_code == 404

    direct = client.get(SOURCES + "/" + older, headers=headers)
    assert direct.status_code == 200, direct.json()
    source = direct.json()
    assert source == second.json()["items"][0]
    assert source["adjustableBehaviors"] == ["drowsiness"]
    assert source["seriesVersion"] == SERIES and source["hasReferenceLabels"] is False
    assert source["thresholds"] == [
        {"behavior": "drowsiness", "min": 0, "max": 1, "step": 0.01, "precision": 2, "initial": 0.8},
    ]
    assert set(source) == {
        "sessionId", "startedAt", "versions", "seriesVersion", "sourceRevision", "adjustableBehaviors",
        "hasReferenceLabels", "thresholds",
    }
    for inaccessible in (incomplete, incompatible, foreign, str(uuid4()), "changed-id"):
        response = client.get(SOURCES + "/" + inaccessible, headers=headers)
        assert response.status_code == 404
        assert response.json()["code"] == "resource_unavailable"
    assert client.get(SOURCES + "/" + older, headers=other).status_code == 404


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
def test_what_if_validation_rechecks_revision_authority_and_lifecycle(accounts, published_conditions):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    selected = retained_session(client, headers, owner)
    path = SOURCES + "/" + selected
    source = client.get(path, headers=headers).json()
    checked = path + "/thresholds/validation"
    valid = {"behavior": "drowsiness", "score": 0.82}
    draft = {"sourceRevision": source["sourceRevision"], "thresholds": [valid]}
    assert client.post(checked, headers=headers, json=draft).status_code == 204
    for thresholds in (
        [], [valid, valid], [{"behavior": "phoneUse", "score": 0.82}],
        [{**valid, "score": 0.821}], [{**valid, "score": 1.01}], [{**valid, "score": "0.82"}],
    ):
        assert client.post(checked, headers=headers, json={**draft, "thresholds": thresholds}).status_code == 422
    assert client.post(checked, headers=headers, json={
        **draft, "sourceRevision": "sha256:" + "a" * 64,
    }).status_code == 404
    assert client.post(checked, headers=other, json=draft).status_code == 404

    assert client.delete(f"{SESSIONS}/{selected}", headers=headers).status_code == 204
    assert client.post(checked, headers=headers, json=draft).status_code == 404
    assert client.get(path, headers=headers).status_code == 404

    expired = retained_session(client, headers, owner)
    expired_path = SOURCES + "/" + expired
    before = client.get(expired_path, headers=headers).json()
    engine = engine_for("migrate")
    try:
        with engine.begin() as conn:
            conn.execute(text("""
                UPDATE rafiq_fixture.lifecycle_events SET effective_at = statement_timestamp()
                WHERE kind = 'session_expiry' AND reference = :id AND owner_id = :owner
            """), {"id": expired, "owner": owner})
    finally:
        engine.dispose()
    assert client.get(expired_path, headers=headers).status_code == 404
    assert client.post(expired_path + "/thresholds/validation", headers=headers, json={
        **draft, "sourceRevision": before["sourceRevision"],
    }).status_code == 404


@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_hosted_mode_hides_what_if_sources_that_exist(accounts, published_conditions):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    selected = retained_session(client, headers, owner)
    path = SOURCES + "/" + selected
    source = client.get(path, headers=headers).json()
    draft = {"sourceRevision": source["sourceRevision"], "thresholds": [{"behavior": "drowsiness", "score": 0.82}]}
    runs = "/api/v1/analysis/what-if/runs"
    run_headers = {**headers, "Idempotency-Key": str(uuid4())}
    saved = client.post(runs, headers=run_headers, json={"sessionId": selected, **draft}).json()["statusPath"]

    with client.app.state.fresh_account_app(local_fixture=False, local_live=False) as (hosted, _):
        assert hosted.get(SOURCES, headers=headers).json() == {"items": [], "nextCursor": None}
        assert hosted.get(runs, headers=headers).json() == {"items": [], "nextCursor": None}
        for denied in (
            hosted.get(path, headers=headers),
            hosted.post(path + "/thresholds/validation", headers=headers, json=draft),
            hosted.post(runs, headers=run_headers, json={"sessionId": selected, **draft}),
            hosted.get(saved, headers=headers),
            hosted.post(saved + "/retry", headers=headers),
        ):
            assert denied.status_code == 404 and denied.json()["code"] == "resource_unavailable"
