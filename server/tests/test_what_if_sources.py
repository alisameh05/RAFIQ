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


def retained_live_camera_session(
    client,
    headers,
    owner,
    *,
    versions=None,
    series="local-live-what-if-series-v1",
    cadence_ms=250,
    intervals=None,
    behaviors=("drowsiness", "distraction", "phoneUse"),
    omit_ticks=(),
    extra_scores=(),
):
    live_versions = versions or {
        "catalog": "rafiq-phase2-catalog-1",
        "model": "3c10a83105b43fdf769775a8e5c52845fb6181f9a3826aa8f9c88ea95d494bf8",
        "policy": "rafiq-phase2-policy-1",
    }
    session_id, device = str(uuid4()), str(uuid4())
    path = f"{SESSIONS}/{session_id}"
    started = datetime.now(timezone.utc) - timedelta(minutes=2)
    assert client.put(path, headers=headers, json=start_body(
        device=device, versions=live_versions, startedAt=started.isoformat(),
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
            "versions": live_versions, "kind": kind, "captureTime": started.isoformat(), **fields,
        }
        ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(plaintext).encode(), aad)
        payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
        return {**sync_item(item_id, versions=live_versions, payload=payload, end_ms=end_ms), "kind": kind}

    plan = intervals or [
        (0, 2750, "usable", list(behaviors), None),
        (2750, 3100, "observationLoss", [], "No fresh observation"),
    ]
    elapsed_ms = plan[-1][1]
    score_codes = {
        "drowsiness": "drowsinessScore",
        "distraction": "distractionScore",
        "phoneUse": "phoneUseScore",
        "eating": "eatingScore",
        "drinking": "drinkingScore",
    }
    records = [
        record("observationInterval", end, startMs=start, endMs=end, status=status,
               observableBehaviors=obs, reason=reason)
        for start, end, status, obs, reason in plan
    ]
    ticks_by_behavior = {b: [] for b in behaviors}
    for start, end, status, obs, _ in plan:
        if status != "usable":
            continue
        first_tick = -(-start // cadence_ms) * cadence_ms
        for tick in range(first_tick, end, cadence_ms):
            for behavior in obs:
                if behavior in ticks_by_behavior and (behavior, tick) not in omit_ticks:
                    score = 0.72 if tick >= 1000 and behavior in ("drowsiness", "distraction") else 0.12
                    if behavior in ("phoneUse", "eating", "drinking") and tick >= 1500:
                        score = 0.42
                    ticks_by_behavior[behavior].append({
                        "atMs": tick,
                        "code": score_codes[behavior],
                        "value": score,
                        "unit": "score",
                    })
    for behavior, samples in ticks_by_behavior.items():
        if samples:
            for offset in range(0, len(samples), 40):
                records.append(record("measurement", None, seriesVersion=series, samples=samples[offset:offset + 40]))
    if extra_scores:
        records.append(record("measurement", None, seriesVersion=series, samples=list(extra_scores)))

    for offset in range(0, len(records), 50):
        synced = client.put(path + "/sync", headers=headers, json={
            "keyId": key["keyId"], "items": records[offset:offset + 50],
        })
        assert synced.status_code == 200, synced.json()
        assert all(receipt["status"] == "committed" for receipt in synced.json()["receipts"])

    finalized = client.put(path + "/finalization", headers=headers, json={
        "kind": "normal", "endedAt": (started + timedelta(milliseconds=elapsed_ms)).isoformat(),
        "elapsedMs": elapsed_ms, "requiredItemIds": [item["itemId"] for item in records],
    })
    assert finalized.status_code == 200, finalized.json()
    return session_id


@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_what_if_admits_local_live_camera_sessions_and_isolates_variants(accounts, published_conditions):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)

    # Partial admission: eating only has 4 ticks (< 10), while drowsiness, distraction, phoneUse, drinking have 11 ticks.
    live_id = retained_live_camera_session(
        client, headers, owner,
        intervals=[
            (0, 2750, "usable", ["drowsiness", "distraction", "phoneUse", "drinking"], None),
            (2750, 3750, "usable", ["drowsiness", "distraction", "phoneUse", "eating", "drinking"], None),
        ],
        behaviors=("drowsiness", "distraction", "phoneUse", "eating", "drinking"),
    )
    listed = client.get(SOURCES, headers=headers)
    assert listed.status_code == 200, listed.json()
    assert [item["sessionId"] for item in listed.json()["items"]] == [live_id]

    source = client.get(f"{SOURCES}/{live_id}", headers=headers).json()
    assert source["seriesVersion"] == "local-live-what-if-series-v1"
    assert source["hasReferenceLabels"] is False
    assert source["adjustableBehaviors"] == ["drowsiness", "distraction", "phoneUse", "drinking"]
    assert source["thresholds"] == [
        {"behavior": "drowsiness", "min": 0, "max": 1, "step": 0.01, "precision": 2, "initial": 0.65},
        {"behavior": "distraction", "min": 0, "max": 1, "step": 0.01, "precision": 2, "initial": 0.65},
        {"behavior": "phoneUse", "min": 0, "max": 1, "step": 0.01, "precision": 2, "initial": 0.25},
        {"behavior": "drinking", "min": 0, "max": 1, "step": 0.01, "precision": 2, "initial": 0.25},
    ]
    assert client.get(f"{SOURCES}/{live_id}", headers=other).status_code == 404

    # Cross-family series/version mismatches must be rejected.
    wrong_series = retained_live_camera_session(client, headers, owner, series=SERIES)
    assert client.get(f"{SOURCES}/{wrong_series}", headers=headers).status_code == 404
    wrong_policy_series = retained_session(client, headers, owner, series="local-live-what-if-series-v1")
    assert client.get(f"{SOURCES}/{wrong_policy_series}", headers=headers).status_code == 404
    wrong_fixture_code = retained_live_camera_session(
        client, headers, owner,
        versions=VERSIONS,
        series=SERIES,
        cadence_ms=100,
        intervals=[(0, 1200, "usable", ["distraction"], None)],
        behaviors=("distraction",),
    )
    assert client.get(f"{SOURCES}/{wrong_fixture_code}", headers=headers).status_code == 404

    with client.app.state.fresh_account_app(local_fixture=False, local_live=False) as (hosted, _):
        assert hosted.get(SOURCES, headers=headers).json() == {"items": [], "nextCursor": None}
        assert hosted.get(f"{SOURCES}/{live_id}", headers=headers).status_code == 404
