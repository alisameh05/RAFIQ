from uuid import uuid4

import pytest

from fixture.database import engine_for
from test_accounts import accounts, published_conditions  # noqa: F401
from test_sessions import admitted_driver

STUDIO = "/api/v1/analysis/studio"


def schedule(client, headers, dataset, order=("baseline", "comparison"), *, key=None, **input_overrides):
    return client.post(f"{STUDIO}/runs", headers={**headers, "Idempotency-Key": key or str(uuid4())}, json={
        "datasetId": dataset, "version": "fixture-1", "method": "pairedPermutation",
        "conditionIds": order, **input_overrides,
    })


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
def test_studio_accepts_safe_ordered_inputs_and_private_reopening(accounts, published_conditions):
    client, sessions, _ = accounts
    driver, _ = admitted_driver(client, sessions)
    stranger, _ = admitted_driver(client, sessions)
    catalog = client.get(f"{STUDIO}/datasets", headers=driver)
    assert catalog.status_code == 200
    assert catalog.headers["Cache-Control"] == "private, no-store"
    reference = catalog.json()["items"][0]
    assert reference["observationUnit"] == "completeParticipantPair"
    assert [item["label"] for item in reference["conditions"]] == ["Baseline", "Comparison"]
    assert "participantKey" not in catalog.text

    key = str(uuid4())
    accepted = schedule(client, driver, "synthetic-paired", key=key)
    assert accepted.status_code == 202
    body = accepted.json()
    assert body["job"]["state"] == "queued"
    assert body["acceptedInputs"]["conditionIds"] == ["baseline", "comparison"]
    assert schedule(client, driver, "synthetic-paired", key=key).json() == body
    assert schedule(client, driver, "synthetic-paired", ("comparison", "baseline"), key=key).status_code == 409
    assert schedule(client, driver, "synthetic-paired", ("baseline", "baseline")).status_code == 422
    assert schedule(client, driver, "synthetic-paired", method="fishersExact").status_code == 422
    assert schedule(client, driver, "synthetic-paired", version="unknown").status_code == 404
    assert schedule(client, driver, "synthetic-paired", observationUnit="participant").status_code == 422
    assert client.get(body["statusPath"], headers=stranger).status_code == 404
    assert client.get(body["statusPath"], headers=driver).json() == body
    history = client.get(f"{STUDIO}/runs", headers=driver).json()
    assert history == {"items": [body], "nextCursor": None}
    assert client.get(f"{STUDIO}/runs", headers=stranger).json()["items"] == []


def test_studio_download_sends_only_a_private_problem_while_format_approval_is_pending(
    accounts, published_conditions, monkeypatch,
):
    from fixture.studies import FIXTURES

    client, sessions, _ = accounts
    subject, credentials = sessions()
    owner, _ = admitted_driver(client, lambda: (subject, credentials))
    other, _ = admitted_driver(client, sessions)
    _, revoked = sessions(subject=subject, status="revoked")

    run = schedule(client, owner, "synthetic-paired").json()
    path = run["statusPath"] + "/export"
    for target, headers, status, code in (
        (path, owner, 409, "study_export_unavailable"),
        (path, other, 404, "resource_unavailable"),
        (f"{STUDIO}/runs/{uuid4()}/export", owner, 404, "resource_unavailable"),
        (f"{STUDIO}/runs/invalid/export", owner, 404, "resource_unavailable"),
        (path, revoked, 401, "authentication_required"),
        (path, {}, 401, "authentication_required"),
    ):
        assert_download_problem(client.get(target, headers=headers), status, code)

    source, _, design = FIXTURES["synthetic-paired"]
    with monkeypatch.context() as changed:
        changed.setitem(FIXTURES, "synthetic-paired", (source, "0" * 64, design))
        assert_download_problem(client.get(path, headers=owner), 404, "resource_unavailable")
    monkeypatch.delitem(FIXTURES, "synthetic-paired")
    assert_download_problem(client.get(path, headers=owner), 404, "resource_unavailable")


def assert_download_problem(reply, status, code):
    assert reply.status_code == status
    assert reply.headers["Content-Type"] == "application/problem+json"
    assert reply.headers["Cache-Control"] == "private, no-store"
    assert "Content-Disposition" not in reply.headers
    problem = reply.json()
    assert problem["code"] == code
    assert set(problem) == {"code", "requestId", "status", "title", "type"}


@pytest.fixture
def study_worker():
    worker = engine_for("worker")
    yield worker
    worker.dispose()


@pytest.mark.parametrize(("dataset", "direction", "pairs"), [
    ("synthetic-paired", ("baseline", "comparison"), 10),
    ("synthetic-paired", ("comparison", "baseline"), 10),
    ("synthetic-paired-partial", ("baseline", "comparison"), 9),
    ("synthetic-paired-small-group", ("baseline", "comparison"), 9),
])
def test_studio_r_result_reopens_with_exact_aggregate_and_complementary_suppression(
    accounts, published_conditions, study_worker, dataset, direction, pairs,
):
    from fixture.study_worker import claim_study, process_study_claim

    client, sessions, _ = accounts
    driver, _ = admitted_driver(client, sessions)
    response = schedule(client, driver, dataset, direction).json()
    while True:
        with study_worker.begin() as connection:
            claim = claim_study(connection)
        assert claim is not None
        assert process_study_claim(study_worker, claim) == "ready"
        if str(claim.job_id) == response["job"]["jobId"]:
            break
    result_response = client.get(response["statusPath"], headers=driver)
    assert result_response.status_code == 200
    assert result_response.json() == client.get(response["statusPath"], headers=driver).json()
    assert "participantKey" not in result_response.text
    result = result_response.json()["result"]
    assert result["input"]["conditionIds"] == list(direction)
    assert result["provenance"]["seed"] == 20261120
    assert result["exportAvailable"] is False
    assert_download_problem(client.get(response["statusPath"] + "/export", headers=driver),
                            409, "study_export_unavailable")
    assert [group["conditionId"] for group in result["groups"]] == list(direction)
    by_condition = {group["conditionId"]: group["measure"] for group in result["groups"]}
    assert by_condition["baseline"]["value"] == 0
    assert by_condition["baseline"]["sampleSize"] == 10
    if dataset == "synthetic-paired-small-group":
        assert by_condition["comparison"]["status"] == "suppressed"
        assert by_condition["comparison"]["value"] is None
        assert by_condition["comparison"]["sampleSize"] is None
    else:
        assert by_condition["comparison"]["value"] == 1
        assert by_condition["comparison"]["sampleSize"] == 10
    if pairs == 9:
        assert result["inference"] is None
        assert result["inferenceWithheldReason"] == "insufficientData"
    else:
        expected = 1 if direction[0] == "baseline" else -1
        inference = result["inference"]
        assert inference["estimate"]["value"] == pytest.approx(expected, abs=1e-6)
        assert inference["estimate"]["sampleSize"] == 10
        assert inference["interval"] == {"lower": expected, "upper": expected, "level": 0.95}
        assert inference["pValue"] == 0.001953125
        assert inference["bootstrapDraws"] == 10000
        assert inference["label"] == "exploratory"
        assert inference["alpha"] == 0.05


def test_variable_paired_differences_produce_a_non_degenerate_bootstrap_interval():
    from fixture.analytics_jobs import canonical
    from fixture.analytics_worker import run_r
    from fixture.studies import fixture_inputs, selection
    from fixture.study_worker import SCRIPT, synthetic_rows, validate_result

    accepted, revision, _ = fixture_inputs({
        "datasetId": "synthetic-paired", "version": "fixture-1", "method": "pairedPermutation",
        "conditionIds": ["baseline", "comparison"],
    })
    rows = [
        {**row, "incidents": index % 10 // 2} if row["conditionId"] == "comparison" else row
        for index, row in enumerate(synthetic_rows(accepted["datasetId"]))
    ]
    request = {
        "schemaVersion": 1, "kind": "studio", "lease": {"jobId": str(uuid4()), "generation": 1},
        "inputRevision": revision, "methodVersion": accepted["methodVersion"],
        "inputs": {"request": selection(accepted), "rows": rows},
    }
    answer = validate_result(run_r(canonical(request).encode(), 10, script=SCRIPT), request)["inference"]
    assert answer["estimate"]["value"] == 2
    # Eight nonzero differences. Only the all-positive and all-negative assignments
    # reach the observed magnitude, regardless of the signs assigned to two zeros.
    assert answer["pValue"] == 0.0078125
    assert answer["interval"]["lower"] == pytest.approx(1.1, abs=1e-6)
    assert answer["interval"]["upper"] == pytest.approx(2.9, abs=1e-6)


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
def test_retry_preserves_original_inputs_and_withdrawn_source_is_unavailable(
    accounts, published_conditions, study_worker, monkeypatch,
):
    from fixture import study_worker as worker
    from fixture.studies import FIXTURES

    client, sessions, _ = accounts
    driver, _ = admitted_driver(client, sessions)
    other, _ = admitted_driver(client, sessions)
    accepted = schedule(client, driver, "synthetic-paired", ("comparison", "baseline")).json()
    path = accepted["statusPath"]

    def failed_r(*args, **kwargs):
        raise OSError("synthetic worker interruption")

    with monkeypatch.context() as failed:
        failed.setattr(worker, "run_r", failed_r)
        with study_worker.begin() as connection:
            claim = worker.claim_study(connection)
        assert str(claim.job_id) == accepted["job"]["jobId"]
        assert worker.process_study_claim(study_worker, claim) == "failed"
    assert client.post(path + "/retry", headers=other).status_code == 404
    retry = client.post(path + "/retry", headers=driver)
    assert retry.status_code == 202
    assert retry.json()["acceptedInputs"] == accepted["acceptedInputs"]
    assert retry.json()["createdAt"] == accepted["createdAt"]
    with study_worker.begin() as connection:
        reclaimed = worker.claim_study(connection)
    assert reclaimed.job_id == claim.job_id and reclaimed.lease_generation > claim.lease_generation
    assert worker.process_study_claim(study_worker, reclaimed) == "ready"

    monkeypatch.delitem(FIXTURES, "synthetic-paired")
    assert client.get(path, headers=driver).status_code == 404
    assert client.post(path + "/retry", headers=driver).status_code == 404
    assert client.get(f"{STUDIO}/runs", headers=driver).json() == {"items": [], "nextCursor": None}


@pytest.mark.parametrize("accounts", ["hosted-validation", None], indirect=True)
def test_hosted_mode_does_not_mount_the_synthetic_studio(accounts, published_conditions):
    client, sessions, _ = accounts
    driver, _ = admitted_driver(client, sessions)
    assert client.get(f"{STUDIO}/datasets", headers=driver).status_code == 404
    assert client.get(f"{STUDIO}/runs", headers=driver).status_code == 404
    assert schedule(client, driver, "synthetic-paired").status_code == 404
