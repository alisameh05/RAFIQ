from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
import os
import subprocess
import sys
from time import monotonic, sleep
from uuid import uuid4

import pytest
from sqlalchemy import event, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import ProgrammingError

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from fixture.analytics_jobs import BEHAVIOR_ANALYSIS_VERSION, MAX_R_BYTES, canonical
from fixture.analytics_worker import claim_analysis, process_analysis_claim, run_r
from fixture.database import engine_for
from fixture.overview_worker import claim_overview, process_overview_claim
from fixture.personal_overview import PATH as OVERVIEW
from fixture.worker import claim_loop
from test_accounts import accounts, published_conditions  # noqa: F401
from test_sessions import SESSIONS, VERSIONS, admitted_driver, start_body
from test_sync import DEVICE_KEYS, registration, sync_item, token


def finalized_fixture(client, headers, owner, *, versions=VERSIONS, on_ending=None):
    session_id, device = str(uuid4()), str(uuid4())
    path = f"{SESSIONS}/{session_id}"
    finished = datetime.now(timezone.utc)
    started = finished - timedelta(seconds=120)
    start = start_body(device=device, versions=versions, startedAt=started.isoformat())
    assert client.put(path, headers=headers, json=start).status_code == 201
    raw_key = os.urandom(32)
    key = registration(device, raw_key=raw_key)
    assert client.put(DEVICE_KEYS, headers=headers, json=key).status_code == 200

    records = []

    def add(kind, **fields):
        item_id = str(uuid4())
        item = {
            "itemId": item_id, "sessionId": session_id, "schemaVersion": "local-item-1",
            "versions": versions, "kind": kind, "captureTime": start["startedAt"], **fields,
        }
        aad = json.dumps({
            "ownerId": owner, "sessionId": session_id, "deviceId": device,
            "keyId": key["keyId"], "itemId": item_id,
        }, separators=(",", ":")).encode()
        iv = os.urandom(12)
        ciphertext = AESGCM(raw_key).encrypt(iv, json.dumps(item).encode(), aad)
        payload = token(json.dumps({"iv": token(iv), "ciphertext": token(ciphertext)}).encode())
        records.append({
            **sync_item(item_id, versions=versions, payload=payload,
                        end_ms=fields.get("endMs", fields.get("atMs"))), "kind": kind,
        })
        return item_id

    add("observationInterval", startMs=0, endMs=90000, status="usable",
        reason=None, observableBehaviors=["drowsiness", "phoneUse"])
    add("observationInterval", startMs=90000, endMs=110000, status="deliberatePause",
        reason="Deliberate pause", observableBehaviors=[])
    add("observationInterval", startMs=110000, endMs=120000, status="observationLoss",
        reason="Whole-feed loss", observableBehaviors=[])
    first = add("detection", behavior="drowsiness", startMs=20000, endMs=50000,
                confidence=0.9, measurementRefs=[])
    second = add("detection", behavior="phoneUse", startMs=40000, endMs=60000,
                 confidence=0.8, measurementRefs=[])
    incident = add("incident", startMs=20000, endMs=60000, detectionIds=[first, second])
    add("warning", incidentId=incident, detectionIds=[first, second], level=1, atMs=41000)
    batch = {"keyId": key["keyId"], "items": records}
    if on_ending:
        batch["ending"] = True
    synced = client.put(path + "/sync", headers=headers, json=batch)
    assert synced.status_code == 200, synced.json()
    assert all(row["status"] == "committed" for row in synced.json()["receipts"])
    if on_ending:
        on_ending(session_id)
    ended = client.put(path + "/finalization", headers=headers, json={
        "kind": "normal", "endedAt": finished.isoformat(), "elapsedMs": 120000,
        "requiredItemIds": [row["itemId"] for row in records],
    })
    assert ended.status_code == 200, ended.json()
    return path + "/analytics"


def test_start_reopens_private_durable_job(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, owner_a = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    path = finalized_fixture(client, headers_a, owner_a)
    key = str(uuid4())
    supplied = {**headers_a, "Idempotency-Key": key}
    first = client.post(path, headers=supplied, json={"schemaVersion": 1})
    assert first.status_code == 202, first.json()
    assert first.headers["cache-control"] == "private, no-store"
    assert first.headers["retry-after"] == "2"
    reopened = client.post(path, headers=supplied, json={"schemaVersion": 1})
    assert reopened.json()["job"]["jobId"] == first.json()["job"]["jobId"]
    polled = client.get(first.json()["statusPath"], headers=headers_a)
    assert polled.json()["job"]["jobId"] == first.json()["job"]["jobId"]
    assert polled.json()["job"]["state"] == "queued"
    assert client.get(path, headers=headers_b).status_code == 404
    assert client.post(path, headers={**headers_b, "Idempotency-Key": key},
                       json={"schemaVersion": 1}).status_code == 404
    different = finalized_fixture(client, headers_a, owner_a)
    conflict = client.post(different, headers=supplied, json={"schemaVersion": 1})
    assert conflict.status_code == 409 and conflict.json()["code"] == "idempotency_conflict"
    oversized = client.post(path, headers=supplied, content=b" " * 4097)
    assert oversized.status_code == 413

@pytest.fixture
def worker():
    engine = engine_for("worker")
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def admin():
    engine = engine_for("migrate")
    try:
        yield engine
    finally:
        engine.dispose()


def claim_for(worker, job_id):
    while True:
        with worker.begin() as connection:
            claim = claim_analysis(connection)
        assert claim is not None
        if str(claim.job_id) == job_id:
            return claim
        assert process_analysis_claim(worker, claim) == "ready"


def queue_analysis(client, headers, owner, **options):
    path = finalized_fixture(client, headers, owner, **options)
    response = client.post(path, headers={**headers, "Idempotency-Key": str(uuid4())},
                           json={"schemaVersion": 1})
    assert response.status_code == 202, response.json()
    return path, response.json()["job"]["jobId"]


def exact_result(result):
    metrics = {row["code"]: row for row in result["metrics"]}
    assert metrics["monitoredMs"]["value"] == 100000
    assert metrics["incidents"]["value"] == metrics["warnings"]["value"] == 1
    assert metrics["behaviorDurationMs"]["value"] == 40000
    assert metrics["coverage"] == {"code": "coverage", "value": 0.9, "unit": "ratio", "denominator": 100000}
    provenance = result["provenance"]
    assert provenance["methodVersion"] == "session-summary-v1"
    assert provenance["analysisVersion"] == "session-summary-result-v1"
    assert provenance["inputRevision"].startswith("sha256:")
    assert provenance["seed"] is None
    assert provenance["validation"]["matchingCounts"]
    assert provenance["validation"]["maxAbsoluteError"] <= 0.000001
    return metrics


def test_real_r_two_drivers_reopen_exact_result(accounts, published_conditions, worker):
    client, session, _ = accounts
    driver_a, owner_a = admitted_driver(client, session)
    driver_b, owner_b = admitted_driver(client, session)
    path_a, job_a = queue_analysis(client, driver_a, owner_a)
    path_b, job_b = queue_analysis(client, driver_b, owner_b)
    claim_loop(worker, lambda: True)
    assert client.get(path_a, headers=driver_a).json()["job"]["state"] == "queued"
    for job in (job_a, job_b):
        assert process_analysis_claim(worker, claim_for(worker, job)) == "ready"
    result_a = client.get(path_a, headers=driver_a).json()
    result_b = client.get(path_b, headers=driver_b).json()
    assert result_a["job"]["state"] == result_b["job"]["state"] == "ready"
    assert exact_result(result_a["result"]) == exact_result(result_b["result"])
    analysis = result_a["result"]["behaviorAnalysis"]
    assert analysis["breakdown"] == [
        {"behavior": "drowsiness", "count": 1, "durationMs": 30000},
        {"behavior": "distraction", "count": None, "durationMs": None},
        {"behavior": "phoneUse", "count": 1, "durationMs": 20000},
        {"behavior": "eating", "count": None, "durationMs": None},
        {"behavior": "drinking", "count": None, "durationMs": None},
    ]
    assert analysis["distribution"] == {
        "kind": "individual", "sampleSize": 2, "samples": [
            {"behavior": "drowsiness", "durationMs": 30000},
            {"behavior": "phoneUse", "durationMs": 20000},
        ],
    }
    assert result_a == client.get(path_a, headers=driver_a).json()
    assert client.get(path_b, headers=driver_a).status_code == 404
    assert client.get(path_a, headers=driver_b).status_code == 404


def test_backfills_legacy_job_without_losing_its_ready_kpis_or_request_key(accounts, published_conditions,
                                                                         worker, admin):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    path = finalized_fixture(client, driver, owner)
    old_key = {**driver, "Idempotency-Key": str(uuid4())}
    old_job = client.post(path, headers=old_key, json={"schemaVersion": 1}).json()["job"]["jobId"]
    with admin.begin() as connection:
        snapshot = connection.execute(text("""
            SELECT snapshot FROM rafiq_fixture.session_analysis_jobs WHERE id = :id
        """), {"id": old_job}).scalar_one()
        assert snapshot.pop("behaviorAnalysisVersion") == BEHAVIOR_ANALYSIS_VERSION
        encoded = canonical(snapshot)
        old_revision = "sha256:" + sha256(encoded.encode()).hexdigest()
        connection.execute(text("""
            UPDATE rafiq_fixture.session_analysis_jobs SET snapshot = CAST(:snapshot AS jsonb),
                input_revision = :revision WHERE id = :id
        """), {"id": old_job, "snapshot": encoded, "revision": old_revision})

    def old_runner(payload, timeout):
        response = run_r(payload, timeout)
        response["result"].pop("behaviorAnalysis")
        return response

    assert process_analysis_claim(worker, claim_for(worker, old_job), runner=old_runner) == "ready"
    prior = client.get(path, headers=driver).json()["result"]
    assert prior["behaviorAnalysis"] is None and prior["provenance"]["inputRevision"] == old_revision
    exact_result(prior)
    retried = client.post(path, headers=old_key, json={"schemaVersion": 1})
    assert retried.status_code == 200 and retried.json()["job"]["jobId"] == old_job

    refreshed = client.post(path, headers={**driver, "Idempotency-Key": str(uuid4())}, json={"schemaVersion": 1})
    assert refreshed.status_code == 202
    queued = refreshed.json()
    new_job = queued["job"]["jobId"]
    assert new_job != old_job and queued["previousResult"] == prior
    assert client.get(path, headers=driver).json() == queued
    assert client.get(path, headers=other).status_code == 404
    assert client.get("/api/v1/dashboard", headers=driver).json()["latestReady"]["sessionId"] == prior["sessionId"]
    same = client.post(path, headers={**driver, "Idempotency-Key": str(uuid4())}, json={"schemaVersion": 1})
    assert same.json()["job"]["jobId"] == new_job
    assert process_analysis_claim(worker, claim_for(worker, new_job)) == "ready"
    with admin.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.session_analysis_jobs SET updated_at = clock_timestamp()
            WHERE id = :id
        """), {"id": old_job})
    current = client.get(path, headers=driver).json()
    assert current["job"]["jobId"] == new_job and current["result"]["behaviorAnalysis"]["distribution"]["sampleSize"] == 2
    assert current["result"]["metrics"] == prior["metrics"]
    assert current["result"]["provenance"]["inputRevision"] != old_revision
    assert client.post(path, headers=old_key, json={"schemaVersion": 1}).json()["result"] == prior


def test_reclaimed_generation_rejects_late_result_after_interruption(accounts, published_conditions, worker, admin):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    path, job_id = queue_analysis(client, driver, owner)
    original = claim_for(worker, job_id)
    assert original.lease_generation == 1
    assert process_analysis_claim(worker, original, is_stopping=lambda: True) is None
    assert client.get(path, headers=driver).json()["job"]["state"] == "processing"

    def expire_while_running(payload, timeout):
        response = run_r(payload, timeout)
        if not replaced:
            with admin.begin() as connection:
                connection.execute(text("""
                    UPDATE rafiq_fixture.session_analysis_jobs SET lease_until = clock_timestamp()
                    WHERE id = :job
                """), {"job": job_id})
            replacement_worker = engine_for("worker")
            try:
                replacement = claim_for(replacement_worker, job_id)
                assert replacement.lease_generation == 2
                replaced.append(replacement)
                assert process_analysis_claim(replacement_worker, replacement) == "ready"
            finally:
                replacement_worker.dispose()
        return response

    replaced = []
    assert process_analysis_claim(worker, original, runner=expire_while_running) is None
    ready = client.get(path, headers=driver).json()
    assert ready["job"]["state"] == "ready"
    exact_result(ready["result"])
    with admin.connect() as connection:
        assert connection.execute(text("""
            SELECT count(*) FROM rafiq_fixture.session_analysis_jobs
            WHERE id = :id AND state = 'ready' AND generation = 2
        """), {"id": job_id}).scalar_one() == 1


@pytest.mark.parametrize(("failure", "code", "claims"), [
    ("malformed", "invalid_output", 1),
    ("scope", "invalid_output", 1),
    ("missing behavior analysis", "invalid_output", 1),
    ("nonzero", "runtime_failure", 3),
    ("timeout", "runtime_timeout", 3),
])
def test_analytics_worker_failures_are_bounded_and_safe(accounts, published_conditions, worker, failure, code, claims):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    path, job_id = queue_analysis(client, driver, owner)

    def bad_runtime(payload, timeout):
        if failure == "timeout":
            raise subprocess.TimeoutExpired("private", timeout, output=b"private")
        if failure == "nonzero":
            raise subprocess.CalledProcessError(1, "private", output=b"private")
        if failure == "malformed":
            return "private diagnostic"
        changed = run_r(payload, timeout)
        if failure == "missing behavior analysis":
            changed["result"].pop("behaviorAnalysis")
            return changed
        changed["result"]["behaviors"] = ["phoneUse"]
        return changed

    for attempt in range(1, claims + 1):
        claim = claim_for(worker, job_id)
        assert claim.lease_generation == attempt
        assert process_analysis_claim(worker, claim, runner=bad_runtime) == (
            "failed" if attempt == claims else "queued"
        )
    status = client.get(path, headers=driver)
    assert status.status_code == 200 and status.json()["job"]["reasonCode"] == code
    assert status.json()["job"]["state"] == "failed" and status.json()["result"] is None
    assert "private" not in status.text


@pytest.mark.parametrize("loss", ["expired", "deleted", "restricted"])
def test_worker_rechecks_authority_at_publication(accounts, published_conditions, worker, admin, loss):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    path, job_id = queue_analysis(client, driver, owner)
    claim = claim_for(worker, job_id)
    changed = False

    def invalidate_while_running(payload, timeout):
        nonlocal changed
        response = run_r(payload, timeout)
        if changed:
            return response
        changed = True
        if loss == "deleted":
            assert client.delete(path.removesuffix("/analytics"), headers=driver).status_code == 204
        else:
            with admin.begin() as connection:
                if loss == "expired":
                    connection.execute(text("""
                        UPDATE rafiq_fixture.sessions SET ended_at = clock_timestamp() - interval '91 days'
                        WHERE id = :session
                    """), {"session": path.split("/")[-2]})
                else:
                    connection.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = true WHERE id = :id"),
                                       {"id": owner})
        return response

    assert process_analysis_claim(worker, claim, runner=invalidate_while_running) == "failed"
    assert client.get(path, headers=driver).status_code == (403 if loss == "restricted" else 404)
    assert client.get(path, headers=other).status_code == 404
    with admin.connect() as connection:
        assert connection.execute(text("""
            SELECT result IS NULL AND reason = 'source_unavailable'
            FROM rafiq_fixture.session_analysis_jobs WHERE id = :id
        """), {"id": job_id}).scalar_one()

def test_worker_process_restart_reopens_the_queued_result(accounts, published_conditions, tmp_path):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    env = {**os.environ, "TMPDIR": str(tmp_path), "TMP": str(tmp_path), "TEMP": str(tmp_path)}
    heartbeat = tmp_path / "rafiq-fixture-worker.heartbeat"

    def start_worker():
        return subprocess.Popen([sys.executable, "-m", "fixture.worker"], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def await_condition(process, ready, timeout=35):
        deadline = monotonic() + timeout
        while monotonic() < deadline:
            assert process.poll() is None
            if ready():
                return
            sleep(0.15)
        pytest.fail("The fixture worker did not reach the expected state")

    def stop_worker(process):
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=15)

    first = start_worker()
    try:
        await_condition(first, heartbeat.is_file)
    finally:
        stop_worker(first)
    heartbeat.unlink(missing_ok=True)
    path, job = queue_analysis(client, driver, owner)
    assert client.get(path, headers=driver).json()["job"]["state"] == "queued"

    replacement = start_worker()
    try:
        await_condition(replacement, lambda: client.get(path, headers=driver).json()["job"]["state"] == "ready")
        ready = client.get(path, headers=driver).json()
        assert ready["job"]["jobId"] == job
        exact_result(ready["result"])
    finally:
        stop_worker(replacement)


def test_r_output_limit_stops_an_overproducing_process(tmp_path, monkeypatch):
    script = tmp_path / "oversized.R"
    script.write_text(f"cat(strrep('x', {MAX_R_BYTES + 1})); flush.console(); Sys.sleep(30L)\n", encoding="utf-8")
    monkeypatch.setattr("fixture.analytics_worker.R_SCRIPT", script)
    with pytest.raises(ValueError, match="Incompatible fixture analytics data"):
        run_r(b"{}", 10)

def test_temporary_recovery_close_preserves_an_eligible_job(accounts, published_conditions, worker, admin):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    path, job_id = queue_analysis(client, driver, owner)

    def recovery(closed):
        with admin.begin() as connection:
            connection.execute(text("UPDATE rafiq_fixture.lifecycle_recovery SET closed = :closed WHERE singleton"),
                               {"closed": closed})

    recovery(True)
    try:
        with worker.begin() as connection:
            assert claim_analysis(connection) is None
    finally:
        recovery(False)
    claim = claim_for(worker, job_id)

    def close_during_r(payload, timeout):
        response = run_r(payload, timeout)
        recovery(True)
        return response

    try:
        assert process_analysis_claim(worker, claim, runner=close_during_r) is None
    finally:
        recovery(False)
    assert client.get(path, headers=driver).json()["job"]["state"] == "processing"
    with admin.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.session_analysis_jobs SET lease_until = clock_timestamp()
            WHERE id = :job
        """), {"job": job_id})
    assert process_analysis_claim(worker, claim_for(worker, job_id)) == "ready"
    exact_result(client.get(path, headers=driver).json()["result"])

def test_analysis_database_roles_isolate_requests_and_worker_inputs(accounts, published_conditions, worker):
    client, session, api = accounts
    subject_a, credentials_a = session()
    subject_b, credentials_b = session()
    driver_a, owner_a = admitted_driver(client, lambda: (subject_a, credentials_a))
    admitted_driver(client, lambda: (subject_b, credentials_b))
    _, job = queue_analysis(client, driver_a, owner_a)
    for subject, visible in ((subject_a, job), (subject_b, None)):
        with api.begin() as connection:
            connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"), {"subject": subject})
            assert connection.execute(text("""
                SELECT id::text FROM rafiq_fixture.session_analysis_jobs WHERE id = :id
            """), {"id": job}).scalar_one_or_none() == visible
            assert connection.execute(text("""
                SELECT job_id::text FROM rafiq_fixture.session_analysis_requests WHERE job_id = :id
            """), {"id": job}).scalar_one_or_none() == visible
    for engine, query in (
        (api, "SELECT snapshot FROM rafiq_fixture.session_analysis_jobs"),
        (api, "SELECT * FROM rafiq_fixture.claim_session_analysis()"),
        (worker, "SELECT * FROM rafiq_fixture.session_analysis_requests"),
    ):
        with engine.begin() as connection, pytest.raises(ProgrammingError) as denied:
            connection.execute(text(query))
        assert denied.value.orig.sqlstate == "42501"
    assert process_analysis_claim(worker, claim_for(worker, job)) == "ready"

def test_dashboard_uses_latest_validated_result_while_newer_work_is_pending(accounts, published_conditions,
                                                                          worker, admin):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    dashboard = "/api/v1/dashboard"

    assert client.get(dashboard).status_code == 401
    empty = client.get(dashboard, headers=driver)
    assert empty.headers["cache-control"] == "private, no-store"
    assert empty.json() == {"state": "empty", "latestReady": None, "newestPending": None}

    older, older_job = queue_analysis(client, driver, owner)
    assert client.get(dashboard, headers=driver).json()["state"] == "pending"
    assert process_analysis_claim(worker, claim_for(worker, older_job)) == "ready"
    def during_end_upload(session_id):
        syncing = client.get(dashboard, headers=driver).json()
        assert syncing["latestReady"]["sessionId"] == older.split("/")[-2]
        assert syncing["newestPending"]["sessionId"] == session_id
        assert syncing["newestPending"]["state"] == "syncing"

    newer, newer_job = queue_analysis(client, driver, owner, on_ending=during_end_upload)
    old_id, new_id = older.split("/")[-2], newer.split("/")[-2]

    pending = client.get(dashboard, headers=driver).json()
    assert pending["latestReady"]["sessionId"] == old_id
    assert pending["newestPending"]["sessionId"] == new_id
    assert client.get(dashboard, headers=other).json() == empty.json()
    assert client.get(older, headers=other).status_code == 404

    assert process_analysis_claim(worker, claim_for(worker, newer_job)) == "ready"
    ready = client.get(dashboard, headers=driver).json()
    assert ready["latestReady"]["sessionId"] == new_id
    assert ready["newestPending"] is None
    metrics = exact_result(client.get(older, headers=driver).json()["result"])
    assert metrics["usableMs"]["value"] == 90000
    assert metrics["incidentsPerHour"]["value"] == 36
    assert metrics["incidentsPerHour"]["unit"] == "incidents/hour"
    assert metrics["behaviorTimeShare"]["value"] == 0.4

    assert client.delete(newer.rsplit("/", 1)[0], headers=driver).status_code == 204
    assert client.get(dashboard, headers=driver).json()["latestReady"]["sessionId"] == old_id
    assert client.get(newer, headers=driver).status_code == 404
    with admin.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.sessions
            SET ended_at = statement_timestamp() - interval '2160 hours'
            WHERE id = :session
        """), {"session": old_id})
    assert client.get(older, headers=driver).status_code == 404
    assert client.get(dashboard, headers=driver).json()["latestReady"] is None



def test_overview_reuses_a_validated_scope_and_withdraws_deleted_comparisons(accounts, published_conditions, worker, admin):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    paths = []
    for _ in range(2):
        path, job = queue_analysis(client, driver, owner)
        assert process_analysis_claim(worker, claim_for(worker, job)) == "ready"
        paths.append(path.removesuffix("/analytics"))
    queue_analysis(client, driver, owner)  # This session is still processing.
    ids = [path.rsplit("/", 1)[1] for path in paths]
    body = {"scope": {"timeZone": "Africa/Cairo", "behaviors": ["drowsiness", "phoneUse"], "sessionIds": ids}}

    assert client.post(OVERVIEW, json=body).status_code == 401
    blocked = client.post(OVERVIEW, headers=other, json=body).json()
    assert blocked["state"] == "unavailable" and blocked["options"] == []
    assert sorted(blocked["invalidSessionIds"]) == sorted(ids)
    pending = client.post(OVERVIEW, headers=driver, json=body)
    assert pending.status_code == 202 and pending.headers["retry-after"] == "2"
    assert pending.headers["cache-control"] == "private, no-store"
    snapshot = pending.json()
    assert snapshot["counts"] == {"ready": 2, "syncing": 0, "unavailable": 0}
    assert [option["status"] for option in snapshot["options"]].count("syncing") == 1
    assert client.post(OVERVIEW, headers=driver, json=body).json()["jobId"] == snapshot["jobId"]
    with worker.begin() as connection:
        claim = claim_overview(connection)
        assert str(claim.job_id) == snapshot["jobId"]
    assert process_overview_claim(worker, claim) == "ready"
    response = client.post(OVERVIEW, headers=driver, json=body)
    assert response.status_code == 200 and response.json()["state"] == "ready"
    result = response.json()["result"]
    assert result["provenance"]["independentRerun"]
    assert result["kpis"] == {
        "sessions": 2, "monitoredMs": 200000, "usableMs": 180000, "observableSessions": 2,
        "incidents": 2, "incidentRate": 36, "warnings": 2, "warningRate": 36,
        "behaviorMs": 80000, "behaviorShare": 0.4, "coverage": 0.9,
    }
    assert sorted(row["sessionId"] for row in result["comparison"]) == sorted(ids)
    assert all(row["kpis"]["incidentRate"] == 36 for row in result["comparison"])
    assert len(result["trend"]) == 30 and sum(row["sessions"] for row in result["trend"]) == 2

    changed = {"scope": {**body["scope"], "behaviors": ["phoneUse"]}}
    pending = client.post(OVERVIEW, headers=driver, json=changed)
    assert pending.status_code == 202
    with worker.begin() as connection:
        claim = claim_overview(connection)
        assert str(claim.job_id) == pending.json()["jobId"]
    with admin.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.overview_jobs SET state = 'failed', lease_until = NULL
            WHERE id = :id
        """), {"id": claim.job_id})
    retry = client.post(OVERVIEW, headers=driver, json={**changed, "retryFailed": True})
    assert retry.status_code == 202 and retry.json()["jobId"] == str(claim.job_id)
    with worker.begin() as connection:
        reclaimed = claim_overview(connection)
    assert reclaimed.job_id == claim.job_id and reclaimed.holder > claim.holder
    assert process_overview_claim(worker, claim) is None
    assert client.delete(paths[0], headers=driver).status_code == 204
    assert process_overview_claim(worker, reclaimed) is None
    withdrawn = client.post(OVERVIEW, headers=driver, json=body).json()
    assert withdrawn["state"] == "unavailable" and "result" not in withdrawn
    assert withdrawn["invalidSessionIds"] == [ids[0]]
    assert ids[0] not in [option["sessionId"] for option in withdrawn["options"]]


def test_overview_keeps_prior_evidence_in_the_same_owner_and_filter_scope(accounts, published_conditions, worker, admin):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    other, other_owner = admitted_driver(client, session)

    def publish(headers, account):
        path, job = queue_analysis(client, headers, account)
        assert process_analysis_claim(worker, claim_for(worker, job)) == "ready"
        return path.removesuffix("/analytics")

    current, selected = [publish(driver, owner) for _ in range(2)]
    prior = publish(driver, owner)
    outside = publish(driver, owner)
    unowned = publish(other, other_owner)

    def session_id(path):
        return path.rsplit("/", 1)[1]

    with admin.begin() as connection:
        for path, days in ((prior, 1), (outside, 2), (unowned, 1)):
            connection.execute(text("""
                UPDATE rafiq_fixture.sessions
                SET started_at = started_at - make_interval(days => :days),
                    ended_at = ended_at - make_interval(days => :days)
                WHERE id = :id
            """), {"id": session_id(path), "days": days})
        day = connection.execute(text("""
            SELECT (started_at AT TIME ZONE 'UTC')::date FROM rafiq_fixture.sessions WHERE id = :id
        """), {"id": session_id(current)}).scalar_one().isoformat()

    scope = {"timeZone": "UTC", "range": {"kind": "custom", "from": day, "through": day},
             "behaviors": ["phoneUse"]}

    def materialize(request_scope):
        pending = client.post(OVERVIEW, headers=driver, json={"scope": request_scope})
        assert pending.status_code == 202
        with worker.begin() as connection:
            claim = claim_overview(connection)
        assert str(claim.job_id) == pending.json()["jobId"]
        assert process_overview_claim(worker, claim) == "ready"
        return client.post(OVERVIEW, headers=driver, json={"scope": request_scope}).json()

    overview = materialize(scope)
    assert set(overview["sourceIds"]) == {session_id(path) for path in (current, selected, prior)}
    result = overview["result"]
    assert result["kpis"]["behaviorMs"] == 40000
    assert result["periodComparison"]["prior"]["kpis"]["behaviorMs"] == 20000
    assert result["periodComparison"]["prior"]["kpis"]["sessions"] == 1
    assert result["periodComparison"]["findings"][0]["reason"] == "currentLowExposure"

    next_day = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
    empty_current = materialize({**scope, "range": {"kind": "custom", "from": next_day, "through": next_day}})["result"]
    assert empty_current["kpis"]["sessions"] == 0
    assert empty_current["periodComparison"]["prior"]["kpis"] == result["kpis"]
    assert empty_current["periodComparison"]["findings"][0]["reason"] == "currentNoSessions"

    filtered = materialize({**scope, "sessionIds": [session_id(current), session_id(selected)]})
    assert filtered["result"]["periodComparison"]["prior"]["kpis"]["sessions"] == 0
    assert session_id(prior) not in filtered["sourceIds"]
    assert client.delete(prior, headers=driver).status_code == 204
    refreshed = materialize(scope)
    assert refreshed["sourceRevision"] != overview["sourceRevision"]
    assert refreshed["result"]["periodComparison"]["prior"]["kpis"]["sessions"] == 0
    assert refreshed["result"]["kpis"] == result["kpis"]


def test_session_endpoints_report_ready_analytics_state_from_durable_jobs(accounts, published_conditions, worker):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)

    unstarted_id = finalized_fixture(client, driver, owner).removesuffix("/analytics").rsplit("/", 1)[1]
    ready_path, ready_job = queue_analysis(client, driver, owner)
    ready_id = ready_path.removesuffix("/analytics").rsplit("/", 1)[1]
    assert process_analysis_claim(worker, claim_for(worker, ready_job)) == "ready"
    # claim_for drains older jobs, so the pending one has to be queued afterwards.
    queued_path, _ = queue_analysis(client, driver, owner)
    queued_id = queued_path.removesuffix("/analytics").rsplit("/", 1)[1]

    for session_id, expected in ((ready_id, "ready"), (queued_id, "pending"), (unstarted_id, "pending")):
        detail = client.get(f"/api/v1/sessions/{session_id}", headers=driver)
        assert detail.status_code == 200
        assert detail.json()["analyticsState"] == expected

    listing = client.get("/api/v1/sessions?limit=10", headers=driver)
    assert listing.status_code == 200
    by_id = {item["sessionId"]: item for item in listing.json()["items"]}
    assert by_id[ready_id]["analyticsState"] == "ready"
    assert by_id[queued_id]["analyticsState"] == "pending"
    assert by_id[unstarted_id]["analyticsState"] == "pending"


def test_session_list_statement_count_does_not_grow_with_page_size(accounts, published_conditions, worker):
    client, session, _ = accounts
    driver, owner = admitted_driver(client, session)
    for _ in range(3):
        _, job = queue_analysis(client, driver, owner)
        assert process_analysis_claim(worker, claim_for(worker, job)) == "ready"
        # An analysis upgrade queues a second job, and the earlier result stays available meanwhile.
        with published_conditions.begin() as connection:
            connection.execute(text("""
                INSERT INTO rafiq_fixture.session_analysis_jobs
                    (id, session_id, driver_id, source_finalization, input_revision, authority_revision,
                     method_version, scope, snapshot, state, reason, updated_at)
                SELECT gen_random_uuid(), session_id, driver_id, source_finalization, md5(input_revision),
                       authority_revision, method_version, scope, snapshot, 'failed', 'runtime_failure', clock_timestamp()
                FROM rafiq_fixture.session_analysis_jobs WHERE id = :job
            """), {"job": job})

    def statements_for(limit):
        statements = []

        def record(_connection, _cursor, statement, *_):
            statements.append(statement)

        event.listen(Engine, "before_cursor_execute", record)
        try:
            response = client.get(f"/api/v1/sessions?limit={limit}", headers=driver)
        finally:
            event.remove(Engine, "before_cursor_execute", record)
        assert response.status_code == 200
        assert [item["analyticsState"] for item in response.json()["items"]] == ["ready"] * limit
        return len(statements)

    assert statements_for(3) == statements_for(1)
