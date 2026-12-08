"""Run Studio jobs with the pinned R runtime and validate releases."""

from hashlib import sha256
import math
from pathlib import Path
import subprocess
from statistics import NormalDist

from sqlalchemy import text

from fixture.analytics_jobs import canonical
from fixture.analytics_worker import require, run_r, R_TIMEOUT_SECONDS
from fixture.sessions import SessionProblem
from fixture.studies import (
    ANALYSIS_VERSION, BOOTSTRAP_DRAWS, BOOTSTRAP_SEED, INDEPENDENT_ANALYSIS_VERSION, INDEPENDENT_METHOD,
    ARMS, INDEPENDENT_METHOD_VERSION, INDEPENDENT_OBSERVATION_UNIT, LIMITATIONS, MAX_PAIRS, METHOD_VERSION,
    MIN_GROUP_SIZE, OBSERVATION_UNIT, PROPORTION_UNIT, UNIT, fixture_inputs, selection,
)

R_DIR = Path(__file__).resolve().parents[1] / "r"
SCRIPT = R_DIR / "paired_study.R"
INDEPENDENT_SCRIPT = R_DIR / "independent_study.R"

# (sample rows, participants with incidents, rows without usable observation), in arm order.
INDEPENDENT_FIXTURES = {
    "synthetic-independent": ((24, 5, 0), (30, 11, 0)),
    "synthetic-independent-boundary": ((10, 0, 0), (10, 10, 0)),
    "synthetic-independent-small-group": ((10, 0, 0), (10, 4, 1)),
}


def synthetic_rows(dataset_id):
    if dataset_id in INDEPENDENT_FIXTURES:
        return [
            {"participantKey": f"synthetic-{arm}-{participant:02d}", "conditionId": arm,
             "incidents": participant % 3 + 1 if participant < events else 0,
             "monitoredMs": 3_600_000 if participant < count - missing else 0}
            for arm, (count, events, missing) in zip(
                ARMS, INDEPENDENT_FIXTURES[dataset_id], strict=True,
            )
            for participant in range(count)
        ]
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
                    "inputRevision": revision, "methodVersion": accepted["methodVersion"],
                    "inputs": {"request": selection(accepted), "rows": rows},
                }
                script = INDEPENDENT_SCRIPT if accepted["method"] == INDEPENDENT_METHOD else SCRIPT
                payload = run_r(canonical(request).encode(), R_TIMEOUT_SECONDS, script=script)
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
    if inputs["request"]["method"] == INDEPENDENT_METHOD:
        require(result["provenance"] == {
            "inputRevision": request["inputRevision"], "methodVersion": INDEPENDENT_METHOD_VERSION,
            "analysisVersion": INDEPENDENT_ANALYSIS_VERSION, "observationUnit": INDEPENDENT_OBSERVATION_UNIT,
            "seed": None,
        } and request["methodVersion"] == INDEPENDENT_METHOD_VERSION)
        validate_independent_evidence(result, inputs)
    else:
        require(result["provenance"] == {
            "inputRevision": request["inputRevision"], "methodVersion": METHOD_VERSION,
            "analysisVersion": ANALYSIS_VERSION, "observationUnit": OBSERVATION_UNIT, "seed": BOOTSTRAP_SEED,
        } and request["methodVersion"] == METHOD_VERSION)
        validate_paired_evidence(result, inputs)
    return result


def validate_independent_evidence(result, inputs):
    ids = inputs["request"]["conditionIds"]
    counts = {condition: {"participants": 0, "incidents": 0} for condition in ids}
    participants = set()
    for row in inputs["rows"]:
        arm = counts[row["conditionId"]]
        participant = row["participantKey"]
        require(participant not in participants and type(row["incidents"]) is int and row["incidents"] >= 0
                and type(row["monitoredMs"]) is int and row["monitoredMs"] >= 0)
        participants.add(participant)
        if row["monitoredMs"]:
            arm["participants"] += 1
            arm["incidents"] += row["incidents"] > 0

    can_compare = all(arm["participants"] >= MIN_GROUP_SIZE for arm in counts.values())
    groups = result["groups"]
    require(type(groups) is list and len(groups) == 2)
    for condition, group in zip(ids, groups, strict=True):
        require(type(group) is dict and set(group) == {"conditionId", "measure", "incidentParticipants", "interval"}
                and group["conditionId"] == condition)
        count = counts[condition]["participants"]
        events = counts[condition]["incidents"]
        validate_independent_arm(group, count, events, can_compare)

    inference = result["inference"]
    if not can_compare:
        require(inference is None and result["inferenceWithheldReason"] == "insufficientData")
        return
    require(result["inferenceWithheldReason"] is None and type(inference) is dict
            and set(inference) == {"pValue", "alpha", "label"})
    a, b = (counts[condition] for condition in ids)
    expected_p = fisher_reference(a["incidents"], a["participants"], b["incidents"], b["participants"])
    require(same_number(inference["pValue"], expected_p) and 0 < inference["pValue"] <= 1
            and inference["alpha"] == 0.05 and inference["label"] == "exploratory")


def fisher_reference(a_events, a_count, b_events, b_count):
    # With fixed margins, integer weights identify tables as or less likely than the observed table.
    total = a_events + b_events
    weights = [math.comb(a_count, events) * math.comb(b_count, total - events)
               for events in range(max(0, total - b_count), min(total, a_count) + 1)]
    observed = math.comb(a_count, a_events) * math.comb(b_count, b_events)
    return sum(weight for weight in weights if weight <= observed) / sum(weights)


def validate_independent_arm(group, count, events, can_compare):
    measure = group["measure"]
    require(type(measure) is dict and set(measure) == {"status", "value", "unit", "denominator", "sampleSize", "reason"}
            and measure["unit"] == PROPORTION_UNIT)
    if count < MIN_GROUP_SIZE:
        require(measure["status"] == "suppressed" and measure["reason"] == "suppressed"
                and all(measure[field] is None for field in ("value", "denominator", "sampleSize"))
                and group["incidentParticipants"] is None and group["interval"] is None)
        return
    proportion = events / count
    require(measure["status"] == "available" and measure["reason"] is None
            and all(type(measure[field]) is int and measure[field] == count for field in ("denominator", "sampleSize"))
            and type(group["incidentParticipants"]) is int and group["incidentParticipants"] == events
            and same_number(measure["value"], proportion) and 0 <= measure["value"] <= 1)
    interval = group["interval"]
    if not can_compare:
        require(interval is None)
        return
    require(type(interval) is dict and set(interval) == {"lower", "upper", "level"} and interval["level"] == 0.95
            and numeric(interval["lower"]) and numeric(interval["upper"])
            and 0 <= interval["lower"] <= proportion <= interval["upper"] <= 1)
    # Verify the R bounds by solving the two-sided score-test inequality for the proportion.
    z_squared = NormalDist().inv_cdf(0.975) ** 2
    center = events + z_squared / 2
    spread = math.sqrt(events * (count - events) * z_squared / count + z_squared**2 / 4)
    divisor = count + z_squared
    require(same_number(interval["lower"], (center - spread) / divisor)
            and same_number(interval["upper"], (center + spread) / divisor))


def validate_paired_evidence(result, inputs):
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
        return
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
