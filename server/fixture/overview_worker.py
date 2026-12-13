
"""Run and validate the durable Personal Overview computation."""

from collections import defaultdict
from datetime import datetime
from pathlib import Path
import subprocess
from time import monotonic
from typing import NamedTuple
from zoneinfo import ZoneInfo

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap
from sqlalchemy import text

from fixture.analytics_jobs import FORMAT_VERSION, canonical
from fixture.analytics_worker import (
    bounded_int, extract_confidence_scores, prepare, require, run_r, validate_confidence_distributions,
)
from fixture.overview_validation import (matching_detection_ids, matching_incidents, same_number, split_windows,
                                         validate_bands, validate_overlaps, validate_period_comparison,
                                         validate_time_of_day)
from fixture.personal_overview import METHOD

R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "personal_overview.R"
OVERVIEW_TIMEOUT_SECONDS = 22
# The worker spools the R input in its 64 MiB /tmp. Bound the whole stream so an
# oversized scope fails once, without retries, instead of exhausting that space.
MAX_OVERVIEW_INPUT_BYTES = 32 * 1024 * 1024


def local_clock_ms(started_at: str, zone: str) -> int:
    """Milliseconds since local midnight at the session start in the displayed zone."""
    moment = datetime.fromisoformat(started_at)
    if moment.tzinfo is None or moment.utcoffset() is None:
        raise ValueError("Session start must carry an offset")
    local = moment.astimezone(ZoneInfo(zone))
    return ((local.hour * 60 + local.minute) * 60 + local.second) * 1000 + local.microsecond // 1000


class OverviewSource(NamedTuple):
    session: dict
    monitored_ms: int
    usable_ms: int
    class_exposure: dict[str, int]


def validate_kpis(metrics, records, behaviors):
    exposure = sum(record.monitored_ms for record in records)
    usable = sum(record.usable_ms for record in records)
    observed = sum(any(record.class_exposure[code] for code in behaviors) for record in records)
    incidents = warnings = 0
    for session, _, _, classes in records:
        matches = matching_detection_ids(session, behaviors)
        if any(classes[code] for code in behaviors):
            incidents += len({row["incidentId"] for row in matching_incidents(session, matches)})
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
    exposure = sum(record.monitored_ms for record in records)
    for row in rows:
        code = row["behavior"]
        eligible = [record for record in records if record.class_exposure[code]]
        durations = [[event["endMs"] - event["startMs"] for event in record.session["detections"]
                      if event["behavior"] == code] for record in eligible]
        usable = sum(record.class_exposure[code] for record in eligible)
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
    require(set(result) == {"kpis", "behaviors", "trend", "comparison", "overlaps", "bands", "timeOfDay",
                            "periodComparison", "confidenceDistributions"})
    records, prior = split_windows(scope, records)
    validate_kpis(result["kpis"], records, behaviors)
    validate_period_comparison(result["periodComparison"], result["kpis"], scope["prior"], records, prior,
                               behaviors, validate_kpis)
    validate_overlaps(result["overlaps"], records, behaviors)
    validate_bands(result["bands"], records, behaviors)
    validate_time_of_day(result["timeOfDay"], records, behaviors)
    validate_breakdown(result["behaviors"], records, behaviors)
    pooled_scores = {cat: [] for cat in ["normal", *behaviors]}
    for record in records:
        per_session = extract_confidence_scores(record.session, behaviors)
        for cat, vals in per_session.items():
            pooled_scores[cat].extend(vals)
    eligible = {
        "normal": any(record.usable_ms > 0 for record in records),
        **{b: any(record.class_exposure[b] > 0 for record in records) for b in behaviors},
    }
    validate_confidence_distributions(result["confidenceDistributions"], pooled_scores, eligible, behaviors)
    by_day = defaultdict(list)
    for record in records:
        by_day[record.session["localDate"]].append(record)
    trend = result["trend"]
    require([[point["from"], point["through"]] for point in trend] == scope["buckets"])
    for point in trend:
        days = [record for day, daily in by_day.items() if point["from"] <= day <= point["through"] for record in daily]
        validate_kpis({key: value for key, value in point.items() if key not in ("from", "through")}, days, behaviors)

    compared = records if scope["compare"] else []
    require([row["sessionId"] for row in result["comparison"]] == [entry.session["sessionId"] for entry in compared])
    for row, record in zip(result["comparison"], compared, strict=True):
        require(set(row) == {"sessionId", "kpis", "behaviors"})
        validate_kpis(row["kpis"], [record], behaviors)
        validate_breakdown(row["behaviors"], [record], behaviors)
    return result


def calculate_overview(rows, runner=run_r):
    deadline = monotonic() + OVERVIEW_TIMEOUT_SECONDS
    revision, scope = rows[0].overview_revision, rows[0].overview_scope
    zone = scope["timeZone"]
    require(type(zone) is str)
    records = []
    for row in rows:
        source = OverviewSource(*prepare(row.snapshot, row.input_revision, row.scope))
        source.session["localDate"] = row.local_day.isoformat()
        source.session["localStartMs"] = local_clock_ms(source.session["startedAt"], zone)
        records.append(source)
    request = {
        "schemaVersion": FORMAT_VERSION, "kind": "personalOverview", "methodVersion": METHOD,
        "inputRevision": revision, "inputs": {"scope": scope},
    }

    def run():
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired("Rscript", OVERVIEW_TIMEOUT_SECONDS)

        def frames():
            yield canonical(request).encode() + b"\n"
            for session, *_ in records:
                yield canonical(session).encode() + b"\n"

        return validate_overview(runner(frames(), remaining, script=R_SCRIPT, max_total_bytes=MAX_OVERVIEW_INPUT_BYTES),
                                 revision, scope, records)

    first, second = run(), run()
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
