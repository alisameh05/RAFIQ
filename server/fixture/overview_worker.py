
"""Run and validate the durable Personal Overview computation."""

from collections import defaultdict
from math import isclose
from pathlib import Path
import subprocess
from time import monotonic

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap
from sqlalchemy import text

from fixture.analytics_jobs import FORMAT_VERSION, canonical
from fixture.analytics_worker import EPSILON, R_TIMEOUT_SECONDS, bounded_int, prepare, require, run_r
from fixture.personal_overview import METHOD

R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "personal_overview.R"


def same_number(value, expected):
    if expected is None:
        return value is None
    if type(value) not in (int, float):
        return False
    return value == expected if type(expected) is int else isclose(value, expected, rel_tol=0, abs_tol=EPSILON)


def validate_kpis(metrics, records, behaviors):
    exposure = sum(record[1] for record in records)
    usable = sum(record[2] for record in records)
    observed = sum(any(record[3][code] for code in behaviors) for record in records)
    incidents = warnings = 0
    for session, _, _, classes in records:
        matches = {detection["detectionId"] for detection in session["detections"]
                   if detection["behavior"] in behaviors}
        if any(classes[code] for code in behaviors):
            incidents += len({row["incidentId"] for row in session["incidents"]
                              if matches.intersection(row["detectionIds"])})
        warnings += len({row["warningId"] for row in session["warnings"]
                         if matches.intersection(row["detectionIds"])})
    duration = metrics["behaviorMs"]
    require(bounded_int(duration, usable) if observed else duration is None)
    expected = {
        "sessions": len(records), "monitoredMs": exposure, "usableMs": usable,
        "coverage": usable / exposure if exposure else None,
        "observableSessions": observed, "incidents": incidents if observed else None,
        "warnings": warnings if records else None, "behaviorMs": duration,
        "incidentRate": incidents / (exposure / 3_600_000) if observed and exposure else None,
        "warningRate": warnings / (exposure / 3_600_000) if observed and exposure else None,
        "behaviorShare": duration / exposure if observed and exposure else None,
    }
    require(set(metrics) == set(expected) and all(same_number(metrics[key], value) for key, value in expected.items()))


def validate_breakdown(rows, records, behaviors):
    require([row["behavior"] for row in rows] == behaviors)
    exposure = sum(record[1] for record in records)
    for row in rows:
        code = row["behavior"]
        eligible = [record for record in records if record[3][code]]
        durations = [[event["endMs"] - event["startMs"] for event in record[0]["detections"]
                      if event["behavior"] == code] for record in eligible]
        usable = sum(record[3][code] for record in eligible)
        detected = sum(bool(values) for values in durations)
        duration = row["durationMs"]
        require(bounded_int(duration, min(usable, sum(map(sum, durations)))) if eligible else duration is None)
        expected = {
            "usableMs": usable, "coverage": usable / exposure if exposure else None, "eligibleSessions": len(eligible),
            "detectedSessions": detected, "durationMs": duration,
            "count": sum(map(len, durations)) if eligible else None,
            "sessionShare": detected / len(eligible) if eligible else None,
        }
        require(set(row) == {*expected, "behavior"} and all(same_number(row[key], value) for key, value in expected.items()))


def validate_overview(response, revision, scope, records):
    envelope = {"schemaVersion": FORMAT_VERSION, "kind": "personalOverview",
                "methodVersion": METHOD, "inputRevision": revision}
    require(set(response) == {*envelope, "result"} and all(response[key] == value for key, value in envelope.items()))
    result = response["result"]
    behaviors = scope["behaviors"]
    require(set(result) == {"kpis", "behaviors", "trend", "comparison"})
    validate_kpis(result["kpis"], records, behaviors)
    validate_breakdown(result["behaviors"], records, behaviors)
    by_day = defaultdict(list)
    for record in records:
        by_day[record[0]["localDate"]].append(record)
    trend = result["trend"]
    require([[point["from"], point["through"]] for point in trend] == scope["buckets"])
    for point in trend:
        days = [record for day, daily in by_day.items() if point["from"] <= day <= point["through"] for record in daily]
        validate_kpis({key: value for key, value in point.items() if key not in ("from", "through")}, days, behaviors)

    compared = records if scope["compare"] else []
    require([row["sessionId"] for row in result["comparison"]] == [entry[0]["sessionId"] for entry in compared])
    for row, record in zip(result["comparison"], compared, strict=True):
        require(set(row) == {"sessionId", "kpis", "behaviors"})
        validate_kpis(row["kpis"], [record], behaviors)
        validate_breakdown(row["behaviors"], [record], behaviors)
    return result


def calculate_overview(rows, runner=run_r):
    revision, scope = rows[0].overview_revision, rows[0].overview_scope
    records = []
    for row in rows:
        source = prepare(row.snapshot, row.input_revision, row.scope)
        source[0]["localDate"] = row.local_day.isoformat()
        records.append(source)
    request = {
        "schemaVersion": FORMAT_VERSION, "kind": "personalOverview", "methodVersion": METHOD,
        "inputRevision": revision, "inputs": {"scope": scope, "sessions": [entry[0] for entry in records]},
    }
    payload = canonical(request).encode()
    deadline = monotonic() + R_TIMEOUT_SECONDS
    first = validate_overview(runner(payload, R_TIMEOUT_SECONDS, script=R_SCRIPT), revision, scope, records)
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired("Rscript", R_TIMEOUT_SECONDS)
    second = validate_overview(runner(payload, remaining, script=R_SCRIPT), revision, scope, records)
    # R is deterministic for this scope. Require matching output at full serialized precision.
    require(canonical(first) == canonical(second))
    return canonical({**first, "provenance": {"inputRevision": revision, "methodVersion": METHOD,
                                               "independentRerun": True, "observationUnit": "session"}})


def claim_overview(connection):
    return connection.execute(text("SELECT * FROM rafiq_fixture.claim_overview()")).one_or_none()


def process_overview_claim(engine, claim, *, is_stopping=lambda: False):
    params = {"id": claim.job_id, "holder": claim.holder}
    with engine.begin() as connection:
        rows = connection.execute(text("SELECT * FROM rafiq_fixture.read_overview(:id, :holder)"), params).all()
    payload, retryable = None, not rows
    if rows:
        try:
            payload = calculate_overview(rows)
        except (OSError, subprocess.SubprocessError):
            retryable = True
        except (ValueError, KeyError, TypeError, AttributeError, IndexError, OverflowError, RecursionError, InvalidTag, InvalidUnwrap):
            pass
    if is_stopping():
        return None
    with engine.begin() as connection:
        return connection.execute(text("""
            SELECT rafiq_fixture.finish_overview(:id, :holder, CAST(:payload AS jsonb), :retryable)
        """), {**params, "payload": payload, "retryable": retryable}).scalar_one()
