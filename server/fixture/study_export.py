"""Release one reviewed Studio aggregate as a disclosure-checked download.

The file is derived on demand from the saved immutable run, so no artifact is retained.
Downloads stay off until the owning contributors record the format, media type and
storage and cleanup policy on issue #132 and the matching format ID is configured.
"""

import json
import math
from uuid import UUID

from fixture.sessions import SessionProblem
from fixture.studies import (
    BOOTSTRAP_DRAWS, BOOTSTRAP_SEED, FORMAT_ID, INDEPENDENT_METHOD, MIN_GROUP_SIZE, PROPORTION_UNIT, UNIT,
    selection,
)

MEDIA_TYPE = "application/json"
MEASURE_FIELDS = {"status", "value", "unit", "denominator", "sampleSize", "reason"}
INTERVAL_FIELDS = {"lower", "upper", "level"}


def withheld():
    return SessionProblem(409, "study_export_withheld", "This aggregate can’t be released")


def filename(job_id):
    return f"rafiq-studio-aggregate-{UUID(str(job_id))}.json"


def check(condition):
    if not condition:
        raise withheld()


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def eligible_count(value):
    return type(value) is int and value >= MIN_GROUP_SIZE


def check_interval(interval):
    check(type(interval) is dict and set(interval) == INTERVAL_FIELDS and interval["level"] == 0.95
          and number(interval["lower"]) and number(interval["upper"]))


def check_suppressed(measure):
    check(measure["status"] == "suppressed" and measure["reason"] == "suppressed"
          and all(measure[field] is None for field in ("value", "denominator", "sampleSize")))


def check_available(measure, denominator, unit):
    check(measure["status"] == "available" and measure["reason"] is None and measure["unit"] == unit
          and number(measure["value"]) and eligible_count(measure["sampleSize"]) and measure["denominator"] == denominator)


def check_measure(group):
    measure = group["measure"]
    check(type(measure) is dict and set(measure) == MEASURE_FIELDS)
    return measure


def check_independent(result):
    arms = result["groups"]
    visible = []
    for group in arms:
        check(type(group) is dict and set(group) == {"conditionId", "measure", "incidentParticipants", "interval"})
        measure = check_measure(group)
        if measure["status"] == "suppressed":
            check_suppressed(measure)
            check(measure["unit"] == PROPORTION_UNIT and group["incidentParticipants"] is None and group["interval"] is None)
            visible.append(False)
            continue
        check_available(measure, measure["sampleSize"], PROPORTION_UNIT)
        events = group["incidentParticipants"]
        check(0 <= measure["value"] <= 1 and type(events) is int and 0 <= events <= measure["sampleSize"])
        visible.append(True)
    inference = result["inference"]
    if not all(visible) or inference is None:
        # A hidden arm or withheld inference removes every comparison and interval that could reveal it.
        check(inference is None and all(group["interval"] is None for group in arms)
              and type(result["inferenceWithheldReason"]) is str and bool(result["inferenceWithheldReason"]))
        return
    check(set(inference) == {"pValue", "alpha", "label"} and number(inference["pValue"])
          and 0 < inference["pValue"] <= 1 and inference["alpha"] == 0.05 and inference["label"] == "exploratory"
          and result["inferenceWithheldReason"] is None)
    for group in arms:
        check_interval(group["interval"])
        interval = group["interval"]
        check(0 <= interval["lower"] <= group["measure"]["value"] <= interval["upper"] <= 1)


def check_paired(result):
    groups = result["groups"]
    visible = []
    for group in groups:
        check(type(group) is dict and set(group) == {"conditionId", "measure", "interval"} and group["interval"] is None)
        measure = check_measure(group)
        check(measure["unit"] == UNIT)
        if measure["status"] == "suppressed":
            check_suppressed(measure)
        else:
            check_available(measure, None, UNIT)
        visible.append(measure["status"] == "available")
    inference = result["inference"]
    if inference is None:
        check(type(result["inferenceWithheldReason"]) is str and bool(result["inferenceWithheldReason"]))
        return
    check(all(visible) and result["inferenceWithheldReason"] is None
          and set(inference) == {"estimate", "interval", "pValue", "alpha", "label", "bootstrapDraws", "bootstrapSeed"}
          and number(inference["pValue"]) and 0 < inference["pValue"] <= 1
          and inference["alpha"] == 0.05 and inference["label"] == "exploratory"
          and inference["bootstrapDraws"] == BOOTSTRAP_DRAWS and inference["bootstrapSeed"] == BOOTSTRAP_SEED)
    estimate = inference["estimate"]
    check(type(estimate) is dict and set(estimate) == MEASURE_FIELDS)
    check_available(estimate, None, UNIT)
    check(estimate["sampleSize"] <= min(group["measure"]["sampleSize"] for group in groups))
    check_interval(inference["interval"])
    check(inference["interval"]["lower"] <= estimate["value"] <= inference["interval"]["upper"])


def check_release(job):
    """Re-derive the disclosure decision from the saved aggregate immediately before release."""
    result, accepted = job.result, job.accepted
    check(type(result) is dict and job.state == "ready" and set(result) == {
        "input", "provenance", "groups", "inference", "inferenceWithheldReason", "limitations", "exportAvailable",
    })
    expected_provenance = {
        "inputRevision": job.input_revision, "methodVersion": accepted["methodVersion"],
        "analysisVersion": accepted["analysisVersion"], "observationUnit": accepted["observationUnit"],
        "seed": None if accepted["method"] == INDEPENDENT_METHOD else BOOTSTRAP_SEED,
    }
    check(result["input"] == selection(accepted) and result["provenance"] == expected_provenance
          and [group["conditionId"] for group in result["groups"]] == accepted["conditionIds"]
          and len(result["groups"]) == 2 and type(result["limitations"]) is list
          and all(type(item) is str and 1 <= len(item) <= 250 for item in result["limitations"]))
    (check_independent if accepted["method"] == INDEPENDENT_METHOD else check_paired)(result)


def aggregate_document(job):
    accepted, result = job.accepted, job.result
    return {
        "format": FORMAT_ID,
        "run": {"jobId": str(job.id), "createdAt": job.created_at.isoformat()},
        "dataset": {
            "datasetId": accepted["datasetId"], "version": accepted["version"], "name": accepted["datasetName"],
            "synthetic": accepted["synthetic"], "design": accepted["design"],
            "observationUnit": accepted["observationUnit"], "comparisonOrder": accepted["comparisonOrder"],
            "conditions": accepted["conditions"],
        },
        "method": {
            "method": accepted["method"], "methodVersion": accepted["methodVersion"],
            "analysisVersion": accepted["analysisVersion"], "significanceLevel": 0.05,
            "minimumGroupSize": MIN_GROUP_SIZE,
        },
        "provenance": result["provenance"],
        "groups": result["groups"],
        "inference": result["inference"],
        "inferenceWithheldReason": result["inferenceWithheldReason"],
        "limitations": result["limitations"],
    }


def release_study_aggregate(job):
    try:
        check_release(job)
    except (KeyError, TypeError):
        raise withheld() from None
    body = json.dumps(aggregate_document(job), sort_keys=True, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    return filename(job.id), body.encode()
