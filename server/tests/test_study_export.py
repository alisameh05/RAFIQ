import json
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4

import pytest

from fixture.analytics_jobs import canonical
from fixture.analytics_worker import run_r
from fixture.sessions import SessionProblem
from fixture.studies import APPROVAL_ENVIRONMENT, FIXTURES, FORMAT_ID, fixture_inputs, selection
from fixture.study_export import release_study_aggregate
from fixture.study_worker import INDEPENDENT_SCRIPT, SCRIPT, synthetic_rows, validate_result
from test_accounts import accounts, published_conditions  # noqa: F401
from test_paired_study import STUDIO, assert_download_problem, schedule, study_worker  # noqa: F401
from test_sessions import admitted_driver

PAIRED = {"datasetId": "synthetic-paired", "method": "pairedPermutation", "order": ["baseline", "comparison"]}
INDEPENDENT = {"datasetId": "synthetic-independent", "method": "fishersExact", "order": ["quiet", "standard"]}


def computed_job(dataset, method, order):
    accepted, revision, _ = fixture_inputs({
        "datasetId": dataset, "version": "fixture-1", "method": method, "conditionIds": order,
    })
    request = {
        "schemaVersion": 1, "kind": "studio", "lease": {"jobId": str(uuid4()), "generation": 1},
        "inputRevision": revision, "methodVersion": accepted["methodVersion"],
        "inputs": {"request": selection(accepted), "rows": synthetic_rows(dataset)},
    }
    script = INDEPENDENT_SCRIPT if method == "fishersExact" else SCRIPT
    result = validate_result(run_r(canonical(request).encode(), 10, script=script), request)
    return SimpleNamespace(
        id=uuid4(), state="ready", accepted=accepted, input_revision=revision, result=json.loads(json.dumps(result)),
        created_at=datetime(2026, 12, 9, 10, 0, tzinfo=UTC),
    )


@pytest.fixture
def approved(monkeypatch):
    monkeypatch.setenv(APPROVAL_ENVIRONMENT, FORMAT_ID)


def released(job):
    name, content = release_study_aggregate(job)
    assert name == f"rafiq-studio-aggregate-{job.id}.json"
    return json.loads(content), content


def test_paired_file_matches_the_reviewed_aggregate_bytes():
    job = computed_job("synthetic-paired", "pairedPermutation", ["comparison", "baseline"])
    document, content = released(job)
    assert content.endswith(b"}\n") and content == release_study_aggregate(job)[1]
    assert document == {
        "format": FORMAT_ID, "run": {"jobId": str(job.id), "createdAt": "2026-12-09T10:00:00+00:00"},
        "dataset": {
            "datasetId": "synthetic-paired", "version": "fixture-1", "name": "Synthetic paired comparison",
            "synthetic": True, "design": "paired", "observationUnit": "completeParticipantPair",
            "comparisonOrder": "secondMinusFirst",
            "conditions": [{"conditionId": "comparison", "label": "Comparison"},
                           {"conditionId": "baseline", "label": "Baseline"}],
        },
        "method": {"method": "pairedPermutation", "methodVersion": "paired-exact-sign-flip-v1",
                   "analysisVersion": "paired-study-result-v1", "significanceLevel": 0.05, "minimumGroupSize": 10},
        "provenance": {"inputRevision": job.input_revision, "methodVersion": "paired-exact-sign-flip-v1",
                       "analysisVersion": "paired-study-result-v1", "observationUnit": "completeParticipantPair",
                       "seed": 20261120},
        "groups": job.result["groups"], "inference": job.result["inference"], "inferenceWithheldReason": None,
        "limitations": job.result["limitations"],
    }
    inference = document["inference"]
    assert inference["estimate"]["sampleSize"] == 10
    assert inference["estimate"]["value"] == pytest.approx(-1, abs=1e-6)
    assert inference["pValue"] == 0.001953125
    assert (inference["bootstrapDraws"], inference["bootstrapSeed"]) == (10000, 20261120)
    assert [group["measure"]["sampleSize"] for group in document["groups"]] == [10, 10]
    assert "participantKey" not in content.decode() and "exportAvailable" not in document


def test_independent_file_keeps_exact_counts_and_intervals():
    job = computed_job("synthetic-independent", "fishersExact", ["quiet", "standard"])
    document, content = released(job)
    quiet, standard = document["groups"]
    assert (quiet["incidentParticipants"], quiet["measure"]["denominator"]) == (11, 30)
    assert (standard["incidentParticipants"], standard["measure"]["denominator"]) == (5, 24)
    assert quiet["interval"] == pytest.approx({"lower": 0.218739208061007, "upper": 0.544864363452052, "level": 0.95},
                                              abs=1e-6)
    assert document["inference"]["pValue"] == pytest.approx(0.243316819431284, abs=1e-6)
    assert document["provenance"]["methodVersion"] == "fisher-exact-wilson-v1"
    assert document["provenance"]["seed"] is None
    assert document["dataset"]["design"] == "independent"
    assert "participantKey" not in content.decode()


@pytest.mark.parametrize(("dataset", "method", "order"), [
    ("synthetic-paired-small-group", "pairedPermutation", ["baseline", "comparison"]),
    ("synthetic-paired-partial", "pairedPermutation", ["baseline", "comparison"]),
    ("synthetic-independent-small-group", "fishersExact", ["quiet", "standard"]),
    ("synthetic-independent-boundary", "fishersExact", ["standard", "quiet"]),
])
def test_file_matches_view_suppression_for_small_groups_and_totals(dataset, method, order):
    job = computed_job(dataset, method, order)
    document, _ = released(job)
    for field in ("groups", "inference", "inferenceWithheldReason", "limitations", "provenance"):
        assert document[field] == job.result[field]
    hidden = [group for group in document["groups"] if group["measure"]["status"] == "suppressed"]
    if dataset.endswith("small-group"):
        assert len(hidden) == 1
        assert hidden[0]["measure"]["value"] is None and hidden[0]["measure"]["sampleSize"] is None
        assert document["inference"] is None and document["inferenceWithheldReason"] == "insufficientData"
        assert all(group.get("interval") is None for group in document["groups"])
        assert all(group.get("incidentParticipants") is None for group in hidden)
    elif dataset == "synthetic-paired-partial":
        assert not hidden and document["inference"] is None
    else:
        assert not hidden and document["inference"]["pValue"] == pytest.approx(0.000010825088225, abs=1e-6)


def mutate(job, change):
    result = json.loads(json.dumps(job.result))
    change(result)
    return SimpleNamespace(**{**vars(job), "result": result})


@pytest.mark.parametrize(("dataset", "method", "order", "change"), [
    # A group below ten participants must stay hidden in every output.
    ("synthetic-paired-small-group", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result["groups"][1]["measure"].update(status="available", reason=None, value=1.0, sampleSize=9)),
    # A comparison would reveal the hidden group.
    ("synthetic-paired-small-group", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result.update(inference=result["inference"] or {
         "estimate": {"status": "available", "value": 1, "unit": "incidents/hour", "denominator": None,
                      "sampleSize": 10, "reason": None},
         "interval": {"lower": 1, "upper": 1, "level": 0.95}, "pValue": 0.5, "alpha": 0.05,
         "label": "exploratory", "bootstrapDraws": 10000, "bootstrapSeed": 20261120}, inferenceWithheldReason=None)),
    ("synthetic-independent-small-group", "fishersExact", ["quiet", "standard"],
     lambda result: result["groups"][0].update(incidentParticipants=4)),
    ("synthetic-independent-small-group", "fishersExact", ["quiet", "standard"],
     lambda result: result["groups"][1].update(interval={"lower": 0, "upper": 0.3, "level": 0.95})),
    ("synthetic-independent", "fishersExact", ["quiet", "standard"],
     lambda result: result["groups"][0].update(participantKey="synthetic-quiet-00")),
    ("synthetic-independent", "fishersExact", ["quiet", "standard"],
     lambda result: result["groups"][0]["measure"].update(sampleSize=9, denominator=9)),
    ("synthetic-paired", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result.update(rows=[{"participantKey": "synthetic-00"}])),
    ("synthetic-paired", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result["groups"].reverse()),
    ("synthetic-paired", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result["provenance"].update(inputRevision="0" * 64)),
    ("synthetic-paired", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result["provenance"].update(seed=1234)),
    ("synthetic-paired", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result["limitations"].append({"participantKey": "synthetic-00"})),
    ("synthetic-paired", "pairedPermutation", ["baseline", "comparison"],
     lambda result: result["inference"].update(bootstrapSeed=1234)),
    ("synthetic-independent", "fishersExact", ["quiet", "standard"],
     lambda result: result["groups"][0]["measure"].update(unit="incidents/hour")),
    ("synthetic-independent", "fishersExact", ["quiet", "standard"],
     lambda result: result["groups"][0]["interval"].update(upper=1.5)),
])
def test_release_withholds_anything_that_breaks_disclosure(dataset, method, order, change):
    with pytest.raises(SessionProblem) as problem:
        release_study_aggregate(mutate(computed_job(dataset, method, order), change))
    assert (problem.value.status, problem.value.code) == (409, "study_export_withheld")


def test_release_withholds_non_ready_runs():
    job = computed_job("synthetic-paired", "pairedPermutation", ["baseline", "comparison"])
    for state in ("queued", "processing", "failed"):
        with pytest.raises(SessionProblem):
            release_study_aggregate(SimpleNamespace(**{**vars(job), "state": state, "result": None}))


def finish(client, study_worker, run_id):
    from fixture.study_worker import claim_study, process_study_claim

    while True:
        with study_worker.begin() as connection:
            claim = claim_study(connection)
        assert claim is not None
        assert process_study_claim(study_worker, claim) == "ready"
        if str(claim.job_id) == run_id:
            return


def assert_attachment(reply, run):
    assert reply.status_code == 200
    assert reply.headers["Content-Type"] == "application/json"
    assert reply.headers["Cache-Control"] == "private, no-store"
    assert reply.headers["X-Content-Type-Options"] == "nosniff"
    assert reply.headers["Content-Disposition"] == f'attachment; filename="rafiq-studio-aggregate-{run["job"]["jobId"]}.json"'


@pytest.mark.parametrize("accounts", ["local-fixture", "local-live"], indirect=True)
@pytest.mark.parametrize(("case", "dataset", "order"), [
    (PAIRED, "synthetic-paired", ("comparison", "baseline")),
    (INDEPENDENT, "synthetic-independent", ("quiet", "standard")),
])
def test_approved_download_equals_the_saved_view_and_denies_unauthorized_access(
    accounts, published_conditions, study_worker, approved, monkeypatch, case, dataset, order,
):
    client, sessions, _ = accounts
    subject, credentials = sessions()
    owner, _ = admitted_driver(client, lambda: (subject, credentials))
    other, _ = admitted_driver(client, sessions)
    _, revoked = sessions(subject=subject, status="revoked")

    run = schedule(client, owner, dataset, order, method=case["method"]).json()
    path = run["statusPath"] + "/export"
    assert_download_problem(client.get(path, headers=owner), 409, "study_export_not_ready")
    assert run["result"] is None
    finish(client, study_worker, run["job"]["jobId"])

    view = client.get(run["statusPath"], headers=owner).json()
    assert view["result"]["exportAvailable"] is True
    reply = client.get(path, headers=owner)
    assert_attachment(reply, run)
    assert reply.content == client.get(path, headers=owner).content
    document = reply.json()
    assert document["run"]["jobId"] == run["job"]["jobId"]
    assert document["dataset"]["conditions"] == view["acceptedInputs"]["conditions"]
    assert document["method"]["methodVersion"] == view["acceptedInputs"]["methodVersion"]
    for field in ("groups", "inference", "inferenceWithheldReason", "limitations", "provenance"):
        assert document[field] == view["result"][field]
    assert "participantKey" not in reply.text

    denials = (
        (path, other, 404, "resource_unavailable"),
        (f"{STUDIO}/runs/{uuid4()}/export", owner, 404, "resource_unavailable"),
        (f"{STUDIO}/runs/invalid/export", owner, 404, "resource_unavailable"),
        (path, revoked, 401, "authentication_required"),
        (path, {}, 401, "authentication_required"),
    )
    for target, headers, status, code in denials:
        assert_download_problem(client.get(target, headers=headers), status, code)

    source, _, design = FIXTURES[dataset]
    with monkeypatch.context() as changed:
        changed.setitem(FIXTURES, dataset, (source, "0" * 64, design))
        assert_download_problem(client.get(path, headers=owner), 404, "resource_unavailable")
    with monkeypatch.context() as withdrawn:
        withdrawn.delitem(FIXTURES, dataset)
        assert_download_problem(client.get(path, headers=owner), 404, "resource_unavailable")
    with monkeypatch.context() as pending:
        pending.delenv(APPROVAL_ENVIRONMENT)
        assert_download_problem(client.get(path, headers=owner), 409, "study_export_unavailable")
        assert client.get(run["statusPath"], headers=owner).json()["result"]["exportAvailable"] is False
    assert client.get(path, headers=owner).status_code == 200


def test_approved_download_of_suppressed_fixture_has_only_released_values(
    accounts, published_conditions, study_worker, approved,
):
    client, sessions, _ = accounts
    owner, _ = admitted_driver(client, sessions)
    for dataset, method, order in (
        ("synthetic-paired-small-group", "pairedPermutation", ("baseline", "comparison")),
        ("synthetic-independent-small-group", "fishersExact", ("quiet", "standard")),
    ):
        run = schedule(client, owner, dataset, order, method=method).json()
        finish(client, study_worker, run["job"]["jobId"])
        view = client.get(run["statusPath"], headers=owner).json()["result"]
        reply = client.get(run["statusPath"] + "/export", headers=owner)
        assert_attachment(reply, run)
        document = reply.json()
        assert document["inference"] is None and document["inferenceWithheldReason"] == "insufficientData"
        assert document["groups"] == view["groups"]
        assert any(group["measure"]["status"] == "suppressed" for group in document["groups"])
