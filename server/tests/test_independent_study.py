from pathlib import Path
from uuid import uuid4

import pytest

from fixture.analytics_jobs import canonical
from fixture.analytics_worker import run_r
from fixture.studies import FIXTURES, fixture_inputs, selection
from fixture.study_worker import synthetic_rows, validate_result
from test_accounts import accounts, published_conditions  # noqa: F401
from test_paired_study import STUDIO, assert_download_problem, schedule, study_worker  # noqa: F401
from test_sessions import admitted_driver


@pytest.mark.parametrize(("dataset", "order", "expected_counts", "expected_p", "expected_intervals"), [
    ("synthetic-independent", ["quiet", "standard"], [(11, 30), (5, 24)], 0.243316819431284, [
        (0.218739208061007, 0.544864363452052), (0.092448253528518, 0.404704532531886),
    ]),
    ("synthetic-independent-boundary", ["standard", "quiet"], [(0, 10), (10, 10)], 0.000010825088225, [
        (0, 0.277532799862889), (0.722467200137111, 1),
    ]),
    ("synthetic-independent-small-group", ["quiet", "standard"], [None, (0, 10)], None, [None, None]),
])
def test_independent_r_release(dataset, order, expected_counts, expected_p, expected_intervals, monkeypatch):
    accepted, revision, _ = fixture_inputs({
        "datasetId": dataset, "version": "fixture-1", "method": "fishersExact", "conditionIds": order,
    })
    assert accepted["observationUnit"] == "participantInOneArm"
    request = {
        "schemaVersion": 1, "kind": "studio", "lease": {"jobId": str(uuid4()), "generation": 1},
        "inputRevision": revision, "methodVersion": accepted["methodVersion"],
        "inputs": {"request": selection(accepted), "rows": synthetic_rows(dataset)},
    }
    script = Path(__file__).resolve().parents[1] / "r" / "independent_study.R"
    payload = run_r(canonical(request).encode(), 10, script=script)
    result = validate_result(payload, request)
    assert result["input"] == selection(accepted)
    assert [group["conditionId"] for group in result["groups"]] == order
    assert result["provenance"] == {
        "inputRevision": revision, "methodVersion": "fisher-exact-wilson-v1",
        "analysisVersion": "independent-study-result-v1", "observationUnit": "participantInOneArm", "seed": None,
    }
    for group, counts, interval in zip(result["groups"], expected_counts, expected_intervals, strict=True):
        metric = group["measure"]
        if counts is None:
            assert metric == {"status": "suppressed", "value": None, "unit": "proportion",
                              "denominator": None, "sampleSize": None, "reason": "suppressed"}
        else:
            events, participants = counts
            assert group["incidentParticipants"] == events
            assert metric["status"] == "available"
            assert metric["sampleSize"] == metric["denominator"] == participants
            assert metric["value"] == pytest.approx(events / participants, abs=1e-6)
        if interval is None:
            assert group["interval"] is None
        else:
            assert group["interval"] == pytest.approx({
                "lower": interval[0], "upper": interval[1], "level": 0.95,
            }, abs=1e-6)
    if expected_p is None:
        assert result["groups"][0]["incidentParticipants"] is None
        assert result["inference"] is None
        assert result["inferenceWithheldReason"] == "insufficientData"
    else:
        assert result["inferenceWithheldReason"] is None
        assert result["inference"] == {"pValue": pytest.approx(expected_p, abs=1e-6),
                                       "label": "exploratory", "alpha": 0.05}
        with monkeypatch.context() as altered:
            altered.setitem(result["inference"], "pValue", 0.5)
            with pytest.raises(ValueError):
                validate_result(payload, request)
        with monkeypatch.context() as altered:
            altered.setitem(result["groups"][0], "interval", {"lower": 0, "upper": 1, "level": 0.95})
            with pytest.raises(ValueError):
                validate_result(payload, request)


def test_independent_run_rechecks_access_and_retries_saved_inputs(accounts, published_conditions, study_worker, monkeypatch):
    from fixture import study_worker as worker

    client, sessions, _ = accounts
    owner, _ = admitted_driver(client, sessions)
    outsider, _ = admitted_driver(client, sessions)
    dataset_id = "synthetic-independent"
    order = ("quiet", "standard")
    method = {"method": "fishersExact"}
    listing = client.get(f"{STUDIO}/datasets", headers=owner).json()["items"]
    dataset = next(item for item in listing if item["datasetId"] == dataset_id)
    assert dataset["design"] == "independent"
    assert dataset["methods"] == ["fishersExact"]
    assert dataset["observationUnit"] == "participantInOneArm"
    assert dataset["version"] == "fixture-1"
    assert schedule(client, {}, dataset_id, order, **method).status_code == 401
    assert schedule(client, owner, dataset_id, order).status_code == 422
    assert schedule(client, owner, dataset_id, ("quiet", "quiet"), **method).status_code == 422
    assert schedule(client, owner, dataset_id, ("quiet", "baseline"), **method).status_code == 422

    key = str(uuid4())
    started = schedule(client, owner, dataset_id, order, key=key, **method)
    assert started.status_code == 202
    run = started.json()
    path = run["statusPath"]
    saved = run["acceptedInputs"]
    assert selection(saved) == {"datasetId": dataset_id, "version": "fixture-1", "method": "fishersExact",
                                "conditionIds": ["quiet", "standard"]}
    assert saved["observationUnit"] == dataset["observationUnit"]
    assert [condition["label"] for condition in saved["conditions"]] == ["Quiet prompts", "Standard prompts"]
    assert schedule(client, owner, dataset_id, order[::-1], key=key, **method).status_code == 409
    assert client.get(path, headers=outsider).status_code == 404

    def interrupted(*args, **kwargs):
        raise OSError("synthetic worker interruption")

    while True:
        with study_worker.begin() as connection:
            claim = worker.claim_study(connection)
        assert claim is not None
        if str(claim.job_id) == run["job"]["jobId"]:
            break
        assert worker.process_study_claim(study_worker, claim) == "ready"
    with monkeypatch.context() as failing:
        failing.setattr(worker, "run_r", interrupted)
        assert worker.process_study_claim(study_worker, claim) == "failed"
    assert client.get(path, headers=owner).json()["retryable"] is True
    assert client.post(path + "/retry", headers=outsider).status_code == 404
    with monkeypatch.context() as withdrawn:
        withdrawn.delitem(FIXTURES, dataset_id)
        assert client.post(path + "/retry", headers=owner).status_code == 404
    retry = client.post(path + "/retry", headers=owner)
    assert retry.status_code == 202
    assert retry.json()["acceptedInputs"] == saved
    assert retry.json()["createdAt"] == run["createdAt"]
    with study_worker.begin() as connection:
        reclaimed = worker.claim_study(connection)
    assert reclaimed.job_id == claim.job_id and reclaimed.lease_generation > claim.lease_generation
    assert worker.process_study_claim(study_worker, reclaimed) == "ready"

    reopened = client.get(path, headers=owner)
    assert reopened.status_code == 200
    assert reopened.headers["Cache-Control"] == "private, no-store"
    assert "participantKey" not in reopened.text
    assert reopened.json()["acceptedInputs"] == saved
    result = reopened.json()["result"]
    quiet, standard = result["groups"]
    assert (quiet["incidentParticipants"], quiet["measure"]["denominator"]) == (11, 30)
    assert (standard["incidentParticipants"], standard["measure"]["denominator"]) == (5, 24)
    assert result["inference"]["pValue"] == pytest.approx(0.243316819431284, abs=1e-6)
    assert_download_problem(client.get(path + "/export", headers=owner), 409, "study_export_unavailable")
    assert client.get(f"{STUDIO}/runs", headers=owner).json()["items"] == [reopened.json()]

    monkeypatch.delitem(FIXTURES, dataset_id)
    assert client.get(path, headers=owner).status_code == 404
    assert client.post(path + "/retry", headers=owner).status_code == 404
    assert client.get(f"{STUDIO}/runs", headers=owner).json()["items"] == []
