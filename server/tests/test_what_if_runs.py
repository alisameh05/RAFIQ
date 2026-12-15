import subprocess
from uuid import uuid4

import pytest
from sqlalchemy import text

from fixture.database import engine_for
from fixture.what_if_worker import claim_replay, process_replay_claim
from test_accounts import accounts, published_conditions  # noqa: F401
from test_sessions import SESSIONS, admitted_driver
from test_what_if_sources import SOURCES, retained_live_camera_session, retained_session


RUNS = "/api/v1/analysis/what-if/runs"


def draft(client, headers, session, score=0.70):
    source = client.get(f"{SOURCES}/{session}", headers=headers).json()
    return {"sessionId": session, "sourceRevision": source["sourceRevision"],
            "thresholds": [{"behavior": "drowsiness", "score": score}]}


def submit(client, headers, body, key=None):
    return client.post(RUNS, headers={**headers, "Idempotency-Key": key or str(uuid4())}, json=body)


@pytest.fixture
def worker():
    engine = engine_for("worker")
    try:
        yield engine
    finally:
        engine.dispose()


def claim(worker, target):
    while True:
        with worker.begin() as connection:
            lease = claim_replay(connection)
        assert lease is not None
        if str(lease.job_id) == target:
            return lease
        process_replay_claim(worker, lease)


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
def test_saved_replay_is_reproducible_and_private(accounts, published_conditions, worker):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    session_id = retained_session(client, headers, owner)
    body = draft(client, headers, session_id)
    key = str(uuid4())
    accepted = submit(client, headers, body, key)
    assert accepted.status_code == 202, accepted.json()
    assert accepted.headers["Cache-Control"] == "private, no-store"
    queued = accepted.json()
    path = queued["statusPath"]
    job_id = queued["job"]["jobId"]
    assert queued["job"]["state"] == "queued"
    assert queued["input"]["baseline"] == [{"behavior": "drowsiness", "score": 0.8}]
    assert queued["input"]["thresholds"] == body["thresholds"]
    assert submit(client, headers, body, key).json()["statusPath"] == path
    assert submit(client, headers, body).json()["statusPath"] == path
    changed = draft(client, headers, session_id, 0.80)
    assert submit(client, headers, changed, key).status_code == 409
    assert client.get(path, headers=other).status_code == 404
    assert client.get(RUNS + "/" + str(uuid4()), headers=headers).status_code == 404
    assert client.get(RUNS, headers=other).json()["items"] == []

    lease = claim(worker, job_id)
    assert client.get(path, headers=headers).json()["job"]["state"] == "processing"
    assert process_replay_claim(worker, lease) == "ready"
    ready = client.get(path, headers=headers).json()
    assert ready["input"] == queued["input"]
    metrics = ready["result"]["comparison"][0]
    assert metrics["baseline"]["positiveSamples"] == 0
    assert metrics["simulated"]["positiveSamples"] == 11
    assert metrics["simulated"]["episodes"] == 1
    assert metrics["quality"] is None
    assert ready["result"]["reproduced"] is True

    new_run = submit(client, headers, changed).json()
    assert new_run["statusPath"] != path
    assert process_replay_claim(worker, claim(worker, new_run["job"]["jobId"])) == "ready"
    tied = client.get(new_run["statusPath"], headers=headers).json()["result"]["comparison"][0]
    assert tied["baseline"] == tied["simulated"]
    assert draft(client, headers, session_id) == body
    assert client.get(path, headers=other).status_code == 404

    page = client.get(RUNS, params={"limit": 1}, headers=headers).json()
    assert page["items"][0]["job"]["jobId"] == new_run["job"]["jobId"]
    assert page["items"][0]["result"] is None
    assert client.get(RUNS, params={"cursor": page["nextCursor"]}, headers=other).status_code == 404
    assert client.get(RUNS, params={"cursor": page["nextCursor"]}, headers=headers).json()["items"][0]["job"]["jobId"] == job_id
    assert client.delete(f"{SESSIONS}/{session_id}", headers=headers).status_code == 204
    assert client.get(path, headers=headers).status_code == 404
    assert client.post(path + "/retry", headers=headers).status_code == 404


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
def test_replay_recovers_same_run_and_withholds_expired_publication(accounts, published_conditions, worker):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    session_id = retained_session(client, headers, owner)
    body = draft(client, headers, session_id)
    queued = submit(client, headers, body).json()
    path, job_id = queued["statusPath"], queued["job"]["jobId"]

    def timeout(*_args, **_kwargs):
        raise subprocess.TimeoutExpired("Rscript", 1)

    assert process_replay_claim(worker, claim(worker, job_id), runner=timeout) == "retryable"
    assert client.get(path, headers=headers).json()["job"]["state"] == "retryable"
    assert client.post(path + "/retry", headers=other).status_code == 404
    assert client.post(path + "/retry", headers=headers).json()["job"]["jobId"] == job_id
    assert process_replay_claim(worker, claim(worker, job_id)) == "ready"

    queued = submit(client, headers, draft(client, headers, session_id, 0.60)).json()
    lease = claim(worker, queued["job"]["jobId"])
    migration = engine_for("migrate")

    def expire():
        with migration.begin() as connection:
            connection.execute(text("""
                UPDATE rafiq_fixture.lifecycle_events SET effective_at = statement_timestamp()
                WHERE kind = 'session_expiry' AND reference = :id AND owner_id = :owner
            """), {"id": session_id, "owner": owner})

    from fixture.analytics_worker import run_r

    def expire_during_compute(*args, **kwargs):
        result = run_r(*args, **kwargs)
        expire()
        return result

    try:
        assert process_replay_claim(worker, lease, runner=expire_during_compute) == "unavailable"
    finally:
        migration.dispose()
    for status in (path, queued["statusPath"]):
        withdrawn = client.get(status, headers=headers).json()
        assert withdrawn["job"]["state"] == "unavailable"
        assert withdrawn["input"] is None and withdrawn["result"] is None
        assert client.post(status + "/retry", headers=headers).status_code == 404
    assert submit(client, headers, body).status_code == 404


def test_partial_labels_publish_only_supported_metrics_and_incompatible_sources_are_denied(
    accounts, published_conditions, worker,
):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    labeled = "fixture-what-if-labeled-series-v1"
    session_id = retained_session(client, headers, owner, series=labeled, labels={0: True, 100: False})
    assert client.get(f"{SOURCES}/{session_id}", headers=headers).json()["hasReferenceLabels"]
    run = submit(client, headers, draft(client, headers, session_id)).json()
    assert process_replay_claim(worker, claim(worker, run["job"]["jobId"])) == "ready"
    result = client.get(run["statusPath"], headers=headers).json()["result"]["comparison"][0]
    assert result["sampleSize"] == 11
    assert result["quality"] == {
        "sampleSize": 2,
        "baseline": {"precision": None, "recall": 0, "accuracy": 0.5, "falseAlarms": 0,
                     "missedDetections": 1, "referencePositive": 1, "predictedPositive": 0},
        "simulated": {"precision": 0.5, "recall": 1, "accuracy": 0.5, "falseAlarms": 1,
                      "missedDetections": 0, "referencePositive": 1, "predictedPositive": 2},
    }
    negative_only = retained_session(client, headers, owner, series=labeled, labels={0: False})
    run = submit(client, headers, draft(client, headers, negative_only)).json()
    assert process_replay_claim(worker, claim(worker, run["job"]["jobId"])) == "ready"
    quality = client.get(run["statusPath"], headers=headers).json()["result"]["comparison"][0]["quality"]
    assert quality["baseline"]["recall"] is None and quality["simulated"]["recall"] is None
    assert quality["baseline"]["accuracy"] == 1 and quality["simulated"]["accuracy"] == 0

    incompatible_label = retained_session(client, headers, owner, series=labeled, labels={0: "unknown"})
    run = submit(client, headers, draft(client, headers, incompatible_label)).json()
    assert process_replay_claim(worker, claim(worker, run["job"]["jobId"])) == "ready"
    comparison = client.get(run["statusPath"], headers=headers).json()["result"]["comparison"][0]
    assert comparison["quality"] is None and comparison["simulated"]["episodes"] == 1

    incompatible = retained_session(client, headers, owner, series="incompatible-score-v1")
    assert submit(client, headers, {**draft(client, headers, session_id), "sessionId": incompatible}).status_code == 404


def test_invalid_output_withholds_results_and_deletion_wins_pending_retry(accounts, published_conditions, worker):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    session_id = retained_session(client, headers, owner)
    body = draft(client, headers, session_id)
    invalid = submit(client, headers, body).json()
    lease = claim(worker, invalid["job"]["jobId"])
    assert process_replay_claim(worker, lease, runner=lambda *_args, **_kwargs: {"state": "computed"}) == "invalid"
    saved = client.get(invalid["statusPath"], headers=headers).json()
    assert saved["job"]["state"] == "invalid" and saved["input"] == invalid["input"] and saved["result"] is None
    assert client.post(invalid["statusPath"] + "/retry", headers=headers).status_code == 409
    queued = submit(client, headers, draft(client, headers, session_id, 0.75)).json()
    lease = claim(worker, queued["job"]["jobId"])
    assert client.delete(f"{SESSIONS}/{session_id}", headers=headers).status_code == 204
    assert process_replay_claim(worker, lease) is None
    assert client.get(queued["statusPath"], headers=headers).status_code == 404
    assert client.post(queued["statusPath"] + "/retry", headers=headers).status_code == 404
    assert client.get(RUNS, headers=headers).json()["items"] == []


def test_expired_lease_is_reclaimed_without_publishing_from_the_old_worker(accounts, published_conditions, worker):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    session_id = retained_session(client, headers, owner)
    run = submit(client, headers, draft(client, headers, session_id)).json()
    original = claim(worker, run["job"]["jobId"])
    migration = engine_for("migrate")
    try:
        with migration.begin() as connection:
            connection.execute(text("""
                UPDATE rafiq_fixture.what_if_runs SET lease_until = clock_timestamp() - interval '1 second'
                WHERE id = :id
            """), {"id": original.job_id})
    finally:
        migration.dispose()
    replacement = claim(worker, run["job"]["jobId"])
    assert replacement.holder > original.holder
    assert process_replay_claim(worker, original) is None
    assert client.get(run["statusPath"], headers=headers).json()["job"]["state"] == "processing"
    assert process_replay_claim(worker, replacement) == "ready"


@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_local_live_camera_session_replay_runs_at_250ms_cadence(accounts, published_conditions, worker):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    other, _ = admitted_driver(client, session)
    session_id = retained_live_camera_session(
        client, headers, owner,
        intervals=[
            (0, 2750, "usable", ["drowsiness", "distraction", "phoneUse"], None),
            (2750, 3250, "observationLoss", [], "No fresh observation"),
            (3250, 4500, "usable", ["drowsiness", "distraction", "phoneUse"], None),
        ],
    )
    source = client.get(f"{SOURCES}/{session_id}", headers=headers).json()
    body = {
        "sessionId": session_id,
        "sourceRevision": source["sourceRevision"],
        "thresholds": [
            {"behavior": "drowsiness", "score": 0.50},
            {"behavior": "distraction", "score": 0.70},
            {"behavior": "phoneUse", "score": 0.40},
        ],
    }
    accepted = submit(client, headers, body)
    assert accepted.status_code == 202, accepted.json()
    queued = accepted.json()
    assert queued["input"]["methodVersion"] == "local-live-score-replay-v1"
    assert queued["input"]["cadenceMs"] == 250
    assert queued["input"]["baseline"] == [
        {"behavior": "drowsiness", "score": 0.65},
        {"behavior": "distraction", "score": 0.65},
        {"behavior": "phoneUse", "score": 0.25},
    ]

    assert process_replay_claim(worker, claim(worker, queued["job"]["jobId"])) == "ready"
    ready = client.get(queued["statusPath"], headers=headers).json()
    assert ready["job"]["state"] == "ready"
    assert ready["result"]["reproduced"] is True
    by_behavior = {row["behavior"]: row for row in ready["result"]["comparison"]}
    assert set(by_behavior) == {"drowsiness", "distraction", "phoneUse"}
    assert by_behavior["drowsiness"]["sampleSize"] == 16
    assert by_behavior["drowsiness"]["observableMs"] == 4000
    assert by_behavior["drowsiness"]["baseline"]["episodes"] == 2
    assert by_behavior["drowsiness"]["baseline"]["positiveSamples"] == 12
    assert by_behavior["drowsiness"]["simulated"]["positiveSamples"] == 12
    assert by_behavior["phoneUse"]["baseline"]["positiveSamples"] == 10
    assert by_behavior["phoneUse"]["simulated"]["positiveSamples"] == 10
    assert client.get(queued["statusPath"], headers=other).status_code == 404
