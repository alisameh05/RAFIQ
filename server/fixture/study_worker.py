"""Run paired-study jobs with the pinned R runtime and validate releases."""

from hashlib import sha256
import math
from pathlib import Path
import subprocess

from sqlalchemy import text

from fixture.analytics_jobs import canonical
from fixture.analytics_worker import require, run_r, R_TIMEOUT_SECONDS
from fixture.sessions import SessionProblem
from fixture.studies import (
    ANALYSIS_VERSION, BOOTSTRAP_DRAWS, BOOTSTRAP_SEED, LIMITATIONS, MAX_PAIRS, METHOD_VERSION,
    MIN_GROUP_SIZE, OBSERVATION_UNIT, UNIT, fixture_inputs, selection,
)

SCRIPT = Path(__file__).resolve().parents[1] / "r" / "paired_study.R"


def synthetic_rows(dataset_id):
    participants_by_condition = {
        "synthetic-paired": (range(10), range(10)),
        "synthetic-paired-partial": (range(10), range(1, 11)),
        "synthetic-paired-small-group": (range(10), range(9)),
    }
    baseline, comparison = participants_by_condition[dataset_id]
    return [
        {"participantKey": f"synthetic-{participant:02d}", "conditionId": condition,
         "incidents": incidents, "monitoredMs": 3_600_000}
        for condition, participants, incidents in (("baseline", baseline, 0), ("comparison", comparison, 1))
        for participant in participants
    ]


def claim_study(connection):
    return connection.execute(text("SELECT * FROM rafiq_fixture.claim_paired_study()")).mappings().one_or_none()


def process_study_claim(engine, claim, *, is_stopping=lambda: False):
    if is_stopping():
        return None
    params = {"job": claim.job_id, "generation": claim.lease_generation}
    with engine.begin() as connection:
        job = connection.execute(text("SELECT * FROM rafiq_fixture.read_paired_study(:job, :generation)"),
                                 params).mappings().one_or_none()
    result, failure = None, None
    if job is None:
        failure = "claim_unavailable"
    else:
        try:
            accepted, revision, digest = fixture_inputs(selection(job.accepted))
            rows = synthetic_rows(accepted["datasetId"])
            require(sha256(canonical(rows).encode()).hexdigest() == digest)
            if accepted != job.accepted or revision != job.input_revision:
                failure = "source_unavailable"
            else:
                request = {
                    "schemaVersion": 1, "kind": "studio",
                    "lease": {"jobId": str(claim.job_id), "generation": claim.lease_generation},
                    "inputRevision": revision, "methodVersion": METHOD_VERSION,
                    "inputs": {"request": selection(accepted), "rows": rows},
                }
                payload = run_r(canonical(request).encode(), R_TIMEOUT_SECONDS, script=SCRIPT)
                result = canonical(validate_result(payload, request))
        except SessionProblem:
            failure = "source_unavailable"
        except (OSError, subprocess.SubprocessError):
            failure = "runtime_error"
        except (ArithmeticError, ValueError, TypeError, KeyError):
            failure = "invalid_result"
    if is_stopping():
        return None
    return finish_study(engine, params, result, failure)


def finish_study(engine, params, result, failure):
    with engine.begin() as connection:
        return connection.execute(text("""
            SELECT rafiq_fixture.finish_paired_study(:job, :generation, CAST(:result AS jsonb), :failure)
        """), {**params, "result": result, "failure": failure}).scalar_one()


def numeric(value):
    return type(value) in (float, int) and math.isfinite(value)


def same_number(left, right):
    return numeric(left) and abs(left - right) <= 0.000001


def check_metric(value, expected, count):
    require(type(value) is dict and set(value) == {"status", "value", "unit", "denominator", "sampleSize", "reason"})
    require(value["unit"] == UNIT and value["denominator"] is None)
    if count < MIN_GROUP_SIZE:
        require(value["status"] == "suppressed" and value["reason"] == "suppressed"
                and value["value"] is None and value["sampleSize"] is None)
    else:
        require(value["status"] == "available" and value["reason"] is None
                and type(value["sampleSize"]) is int and value["sampleSize"] == count
                and same_number(value["value"], expected))


def validate_result(payload, request):
    envelope = {field: request[field] for field in request if field != "inputs"}
    require(type(payload) is dict and set(payload) == {*envelope, "state", "result"})
    require(canonical({field: payload[field] for field in envelope}) == canonical(envelope)
            and payload["state"] == "computed")
    result = payload["result"]
    require(type(result) is dict and set(result) == {
        "input", "provenance", "groups", "inference", "inferenceWithheldReason", "limitations", "exportAvailable",
    })
    inputs = request["inputs"]
    require(result["input"] == inputs["request"] and result["limitations"] == LIMITATIONS
            and result["exportAvailable"] is False)
    require(result["provenance"] == {
        "inputRevision": request["inputRevision"], "methodVersion": METHOD_VERSION,
        "analysisVersion": ANALYSIS_VERSION, "observationUnit": OBSERVATION_UNIT, "seed": BOOTSTRAP_SEED,
    })
    ids = inputs["request"]["conditionIds"]
    rates = {condition: {} for condition in ids}
    for row in inputs["rows"]:
        condition = rates[row["conditionId"]]
        key = row["participantKey"]
        require(key not in condition and type(row["incidents"]) is int and row["incidents"] >= 0
                and type(row["monitoredMs"]) is int and row["monitoredMs"] >= 0)
        if row["monitoredMs"]:
            condition[key] = row["incidents"] * 3_600_000 / row["monitoredMs"]
    groups = result["groups"]
    require(type(groups) is list and len(groups) == 2)
    for condition, group in zip(ids, groups, strict=True):
        samples = rates[condition]
        require(type(group) is dict and set(group) == {"conditionId", "measure", "interval"}
                and group["conditionId"] == condition and group["interval"] is None)
        check_metric(group["measure"], sum(samples.values()) / max(1, len(samples)), len(samples))
    a, b = (rates[condition] for condition in ids)
    complete = a.keys() & b.keys()
    require(len(complete) <= MAX_PAIRS)
    inference = result["inference"]
    if len(complete) < MIN_GROUP_SIZE:
        require(inference is None and result["inferenceWithheldReason"] == "insufficientData")
        return result
    require(result["inferenceWithheldReason"] is None and type(inference) is dict and set(inference) == {
        "estimate", "interval", "pValue", "alpha", "label", "bootstrapDraws", "bootstrapSeed",
    })
    differences = [b[key] - a[key] for key in complete]
    effect = sum(differences) / len(differences)
    check_metric(inference["estimate"], effect, len(complete))
    interval, p_value = inference["interval"], inference["pValue"]
    require(type(interval) is dict and set(interval) == {"lower", "upper", "level"}
            and interval["level"] == 0.95 and numeric(interval["lower"]) and numeric(interval["upper"]))
    require(min(differences) - 1e-6 <= interval["lower"] <= interval["upper"] <= max(differences) + 1e-6)
    require(numeric(p_value) and 0 < p_value <= 1 and same_number(p_value * 2**len(complete),
                                                                 round(p_value * 2**len(complete))))
    require(inference["alpha"] == 0.05 and inference["label"] == "exploratory"
            and inference["bootstrapDraws"] == BOOTSTRAP_DRAWS and inference["bootstrapSeed"] == BOOTSTRAP_SEED)
    return result
