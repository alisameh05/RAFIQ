"""End-to-end tests for structured dataset sync, R confidence distributions, and owner-scoped CSV export."""

from csv import DictReader
from datetime import datetime, timedelta, timezone
from io import StringIO
import json
import os
from uuid import uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import numpy as np
import pytest
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError

from fixture.analytics_worker import claim_analysis, process_analysis_claim
from fixture.database import engine_for
from fixture.overview_worker import claim_overview, process_overview_claim
from fixture.personal_overview import PATH as OVERVIEW
from test_accounts import ACCOUNT, accounts, published_conditions  # noqa: F401
from test_sessions import SESSIONS, VERSIONS, admitted_driver, start_body
from test_sync import DEVICE_KEYS, registration, sync_item, token

UTC = timezone.utc


def _encrypt_item(owner: str, session_id: str, device: str, key_id: str, raw_key: bytes, item: dict) -> str:
    aad = json.dumps(
        {"ownerId": owner, "sessionId": session_id, "deviceId": device, "keyId": key_id, "itemId": item["itemId"]},
        separators=(",", ":"),
    ).encode()
    iv = os.urandom(12)
    ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(item).encode(), aad)
    return token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())


def _build_session_with_dataset(
    client,
    headers,
    owner,
    *,
    versions=VERSIONS,
    dataset_rows=None,
    legacy_detections=None,
    elapsed_ms=20000,
):
    session_id, device = str(uuid4()), str(uuid4())
    path = f"{SESSIONS}/{session_id}"
    finished = datetime.now(UTC)
    started = finished - timedelta(milliseconds=elapsed_ms)
    start = start_body(device=device, versions=versions, startedAt=started.isoformat().replace("+00:00", "Z"))
    assert client.put(path, headers=headers, json=start).status_code == 201
    raw_key = os.urandom(32)
    key = registration(device, raw_key=raw_key)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200

    records = []

    def add(kind, **fields):
        item_id = str(uuid4())
        capture = fields.pop("captureTime", start["startedAt"])
        item = {
            "itemId": item_id,
            "sessionId": session_id,
            "schemaVersion": "local-item-1",
            "versions": versions,
            "kind": kind,
            "captureTime": capture,
            **fields,
        }
        payload = _encrypt_item(owner, session_id, device, key["keyId"], raw_key, item)
        records.append({
            **sync_item(item_id, versions=versions, payload=payload, end_ms=fields.get("endMs", fields.get("atMs"))),
            "kind": kind,
        })
        return item_id

    add(
        "observationInterval",
        startMs=0,
        endMs=elapsed_ms,
        status="usable",
        reason=None,
        observableBehaviors=["drowsiness", "distraction", "phoneUse", "eating", "drinking"],
    )

    for det in legacy_detections or []:
        det_id = add(
            "detection",
            behavior=det["behavior"],
            startMs=det["startMs"],
            endMs=det["endMs"],
            confidence=det["confidence"],
            measurementRefs=[],
        )
        if det.get("alert") == "ON":
            inc_id = add("incident", startMs=det["startMs"], endMs=det["endMs"], detectionIds=[det_id])
            add("warning", incidentId=inc_id, detectionIds=[det_id], level=1, atMs=det["startMs"] + 500)

    for row in dataset_rows or []:
        ts = (started + timedelta(milliseconds=row["atMs"])).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        add(
            "datasetRecord",
            captureTime=ts,
            atMs=row["atMs"],
            behavior=row["behavior"],
            ear=row.get("ear"),
            headPose=row.get("headPose"),
            confidence=row["confidence"],
            alert=row["alert"],
        )

    synced = client.put(path + "/sync", headers=headers, json={"keyId": key["keyId"], "items": records})
    assert synced.status_code == 200, synced.json()
    assert all(r["status"] == "committed" for r in synced.json()["receipts"])
    ended = client.put(
        path + "/finalization",
        headers=headers,
        json={
            "kind": "normal",
            "endedAt": finished.isoformat().replace("+00:00", "Z"),
            "elapsedMs": elapsed_ms,
            "requiredItemIds": [r["itemId"] for r in records],
        },
    )
    assert ended.status_code == 200, ended.json()
    return session_id, path, key, raw_key, device, records


def test_dataset_sync_is_idempotent_rls_isolated_and_rejects_corrupt_payload(accounts, published_conditions):
    client, session, api = accounts
    subject_a, creds_a = session()
    subject_b, creds_b = session()
    headers_a, owner_a = admitted_driver(client, lambda: (subject_a, creds_a))
    headers_b, _ = admitted_driver(client, lambda: (subject_b, creds_b))

    device = str(uuid4())
    raw_key = os.urandom(32)
    key = registration(device, raw_key=raw_key)
    assert client.put(DEVICE_KEYS, headers=headers_a, json=key).status_code == 200
    session_id = str(uuid4())
    started = datetime.now(UTC)
    assert client.put(
        f"{SESSIONS}/{session_id}",
        headers=headers_a,
        json=start_body(device=device, startedAt=started.isoformat().replace("+00:00", "Z")),
    ).status_code == 201

    item_id = str(uuid4())
    valid_item = {
        "itemId": item_id,
        "sessionId": session_id,
        "schemaVersion": "local-item-1",
        "versions": VERSIONS,
        "captureTime": started.isoformat().replace("+00:00", "Z"),
        "kind": "datasetRecord",
        "atMs": 1000,
        "behavior": "Drowsy",
        "ear": 0.182,
        "headPose": "Forward",
        "confidence": 0.91,
        "alert": "ON",
    }
    payload = _encrypt_item(owner_a, session_id, device, key["keyId"], raw_key, valid_item)
    sync_payload = {**sync_item(item_id, payload=payload, end_ms=1000), "kind": "datasetRecord"}

    bad_id = str(uuid4())
    bad_item = {**valid_item, "itemId": bad_id, "behavior": "Sleeping"}
    bad_payload = _encrypt_item(owner_a, session_id, device, key["keyId"], raw_key, bad_item)
    bad_sync = {**sync_item(bad_id, payload=bad_payload, end_ms=1000), "kind": "datasetRecord"}

    res = client.put(
        f"{SESSIONS}/{session_id}/sync",
        headers=headers_a,
        json={"keyId": key["keyId"], "items": [sync_payload, bad_sync]},
    )
    assert res.status_code == 200
    r_valid, r_bad = res.json()["receipts"]
    assert r_valid["status"] == "committed"
    assert r_bad["status"] == "invalid"

    # Idempotent UUID retry returns duplicate without duplicating dataset rows.
    dup = client.put(
        f"{SESSIONS}/{session_id}/sync",
        headers=headers_a,
        json={"keyId": key["keyId"], "items": [sync_payload]},
    )
    assert dup.status_code == 200
    assert dup.json()["receipts"][0]["status"] == "duplicate"

    # RLS isolation on session_dataset_rows
    with api.begin() as conn:
        conn.execute(text("SELECT set_config('rafiq.driver_subject', :sub, true)"), {"sub": subject_a})
        rows_a = conn.execute(
            text("SELECT behavior, ear, head_pose, confidence, alert FROM rafiq_fixture.session_dataset_rows WHERE session_id = :s"),
            {"s": session_id},
        ).mappings().all()
        assert len(rows_a) == 1
        assert dict(rows_a[0]) == {
            "behavior": "Drowsy",
            "ear": pytest.approx(0.182, abs=1e-6),
            "head_pose": "Forward",
            "confidence": pytest.approx(0.91, abs=1e-6),
            "alert": "ON",
        }
        conn.execute(text("SELECT set_config('rafiq.driver_subject', :sub, true)"), {"sub": subject_b})
        rows_b = conn.execute(
            text("SELECT item_id FROM rafiq_fixture.session_dataset_rows WHERE session_id = :s"),
            {"s": session_id},
        ).all()
        assert rows_b == []

    # Cross-driver export & API isolation
    assert client.get(f"{SESSIONS}/{session_id}/export", headers=headers_b).status_code == 404


def test_dataset_csv_export_lifecycle_isolation_and_legacy_compatibility(accounts, published_conditions):
    client, session, _ = accounts
    admin = published_conditions
    headers_a, owner_a = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)

    rows = [
        {"atMs": 500, "behavior": "Normal", "ear": 0.312, "headPose": "Forward", "confidence": 0.94, "alert": "OFF"},
        {"atMs": 2500, "behavior": "Drowsy", "ear": 0.175, "headPose": "Down/Side", "confidence": 0.88, "alert": "ON"},
        {"atMs": 5000, "behavior": "Using Phone", "ear": 0.295, "headPose": "Right", "confidence": 0.81, "alert": "ON"},
        {"atMs": 7000, "behavior": "Eating", "ear": None, "headPose": "Left", "confidence": 0.72, "alert": "OFF"},
        {"atMs": 9000, "behavior": "Drinking", "ear": 0.28, "headPose": "Forward", "confidence": 0.76, "alert": "OFF"},
    ]
    sid, path, *_ = _build_session_with_dataset(client, headers_a, owner_a, dataset_rows=rows)

    # Unauthenticated -> 401; Cross-driver -> 404
    assert client.get(f"{path}/export").status_code == 401
    assert client.get(f"{path}/export", headers=headers_b).status_code == 404

    csv_resp = client.get(f"{path}/export", headers=headers_a)
    assert csv_resp.status_code == 200
    assert csv_resp.headers["content-type"].startswith("text/csv")
    assert csv_resp.headers["cache-control"] == "private, no-store"
    assert csv_resp.headers["x-content-type-options"] == "nosniff"
    lines = csv_resp.text.splitlines()
    assert lines[0] == "Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert"
    parsed = list(DictReader(StringIO(csv_resp.text)))
    assert len(parsed) == 5
    assert [r["Behavior"] for r in parsed] == ["Normal", "Drowsy", "Using Phone", "Eating", "Drinking"]
    assert parsed[0]["Session_ID"] == sid
    assert parsed[0]["EAR"] == "0.312"
    assert parsed[0]["Head_Pose"] == "Forward"
    assert parsed[0]["Confidence"] == "0.94"
    assert parsed[0]["Alert"] == "OFF"
    assert parsed[1]["Alert"] == "ON"
    assert parsed[3]["EAR"] == ""

    # Legacy fixture session (only detection + warning items, no datasetRecord) exports backward-compatibly
    legacy_sid, legacy_path, *_ = _build_session_with_dataset(
        client,
        headers_a,
        owner_a,
        legacy_detections=[
            {"behavior": "distraction", "startMs": 1000, "endMs": 4000, "confidence": 0.83, "alert": "ON"},
            {"behavior": "eating", "startMs": 6000, "endMs": 8000, "confidence": 0.67, "alert": "OFF"},
        ],
    )
    legacy_csv = client.get(f"{legacy_path}/export", headers=headers_a)
    assert legacy_csv.status_code == 200
    legacy_rows = list(DictReader(StringIO(legacy_csv.text)))
    assert [(r["Session_ID"], r["Behavior"], r["EAR"], r["Head_Pose"], r["Confidence"], r["Alert"]) for r in legacy_rows] == [
        (legacy_sid, "Distracted", "", "", "0.83", "ON"),
        (legacy_sid, "Eating", "", "", "0.67", "OFF"),
    ]

    # Expired session (> 90 days) -> immediate 404 denial
    with admin.begin() as conn:
        conn.execute(
            text("UPDATE rafiq_fixture.sessions SET ended_at = statement_timestamp() - interval '2161 hours' WHERE id = :id"),
            {"id": legacy_sid},
        )
    assert client.get(f"{legacy_path}/export", headers=headers_a).status_code == 404

    # Deleted session -> immediate 404 denial
    assert client.delete(path, headers=headers_a).status_code == 204
    assert client.get(f"{path}/export", headers=headers_a).status_code == 404

    # Suspended/restricted driver -> immediate 403 denial on another retained session
    _, path_c, *_ = _build_session_with_dataset(client, headers_a, owner_a, dataset_rows=rows[:1])
    with admin.begin() as conn:
        conn.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = true WHERE id = :id"), {"id": owner_a})
    assert client.get(f"{path_c}/export", headers=headers_a).status_code == 403


def test_r_worker_computes_exact_confidence_distributions_for_session_and_overview(accounts, published_conditions):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    worker = engine_for("worker")
    try:
        live_versions = {"catalog": "rafiq-phase2-catalog-1", "model": "3" * 64, "policy": "rafiq-phase2-policy-1"}
        s1_rows = [
            {"atMs": 500, "behavior": "Normal", "ear": 0.31, "headPose": "Forward", "confidence": 0.25, "alert": "OFF"},
            {"atMs": 1500, "behavior": "Normal", "ear": 0.32, "headPose": "Forward", "confidence": 0.55, "alert": "OFF"},
            {"atMs": 2500, "behavior": "Drowsy", "ear": 0.17, "headPose": "Forward", "confidence": 0.75, "alert": "ON"},
            {"atMs": 3500, "behavior": "Drowsy", "ear": 0.16, "headPose": "Down/Side", "confidence": 0.95, "alert": "ON"},
        ]
        s2_rows = [
            {"atMs": 500, "behavior": "Normal", "ear": 0.30, "headPose": "Forward", "confidence": 0.85, "alert": "OFF"},
            {"atMs": 1500, "behavior": "Distracted", "ear": 0.29, "headPose": "Left", "confidence": 0.65, "alert": "OFF"},
        ]
        _, path1, *_ = _build_session_with_dataset(client, headers, owner, versions=live_versions, dataset_rows=s1_rows)
        _, path2, *_ = _build_session_with_dataset(client, headers, owner, versions=live_versions, dataset_rows=s2_rows)

        job_ids = []
        for path in (path1, path2):
            resp = client.post(path + "/analytics", headers={**headers, "Idempotency-Key": str(uuid4())}, json={"schemaVersion": 1})
            assert resp.status_code == 202, resp.json()
            job_ids.append(resp.json()["job"]["jobId"])

        for job_id in job_ids:
            with worker.begin() as conn:
                claim = claim_analysis(conn)
            assert claim is not None
            assert process_analysis_claim(worker, claim) == "ready"

        detail1 = client.get(path1 + "/analytics", headers=headers).json()
        dists = {row["behavior"]: row for row in detail1["result"]["behaviorAnalysis"]["confidenceDistributions"]}
        assert dists["normal"]["count"] == 2
        assert dists["normal"]["mean"] == pytest.approx(0.4, abs=1e-6)
        assert dists["drowsiness"]["mean"] == pytest.approx(0.85, abs=1e-6)
        assert dists["drowsiness"]["bins"] == [0, 0, 0, 1, 1]

        ov = client.post(OVERVIEW, headers=headers, json={"scope": {"timeZone": "UTC"}})
        assert ov.status_code == 202
        with worker.begin() as conn:
            ov_claim = claim_overview(conn)
        assert ov_claim is not None
        assert process_overview_claim(worker, ov_claim) == "ready"
        ready_ov = client.post(OVERVIEW, headers=headers, json={"scope": {"timeZone": "UTC"}}).json()
        ov_dists = {row["behavior"]: row for row in ready_ov["result"]["confidenceDistributions"]}
        pooled_normal = np.array([0.25, 0.55, 0.85])
        assert ov_dists["normal"]["count"] == 3
        assert ov_dists["normal"]["q1"] == pytest.approx(float(np.quantile(pooled_normal, 0.25)), abs=1e-6)
        assert ov_dists["normal"]["median"] == pytest.approx(float(np.quantile(pooled_normal, 0.5)), abs=1e-6)
        assert ov_dists["normal"]["q3"] == pytest.approx(float(np.quantile(pooled_normal, 0.75)), abs=1e-6)
        assert ov_dists["distraction"]["count"] == 1
        assert ov_dists["distraction"]["mean"] == pytest.approx(0.65, abs=1e-6)
    finally:
        worker.dispose()
