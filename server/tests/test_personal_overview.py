
from datetime import date, datetime, timezone
import json
from pathlib import Path
import shutil

import pytest

from fixture.analytics_worker import run_r
from fixture.personal_overview import OverviewRequest, resolve_period

R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "personal_overview.R"
UTC = timezone.utc


def test_calendar_uses_inclusive_local_dates_and_partial_monday_weeks():
    def period(start, end):
        request = OverviewRequest.model_validate({"scope": {
            "range": {"kind": "custom", "from": start, "through": end},
            "timeZone": "America/New_York",
        }})
        return resolve_period(request.scope, datetime(2026, 11, 12, tzinfo=UTC), [])

    daily = period("2026-10-03", "2026-11-01")
    assert daily.local_date(datetime(2026, 11, 1, 3, 59, tzinfo=UTC)) == date(2026, 10, 31)
    assert daily.local_date(datetime(2026, 11, 1, 4, tzinfo=UTC)) == date(2026, 11, 1)
    # Both 01:30s at the autumn transition belong to the same local day.
    assert daily.local_date(datetime(2026, 11, 1, 5, 30, tzinfo=UTC)) == date(2026, 11, 1)
    assert daily.local_date(datetime(2026, 11, 1, 6, 30, tzinfo=UTC)) == date(2026, 11, 1)
    assert len(daily.buckets) == 30
    weekly = period("2026-10-03", "2026-11-02")
    assert weekly.buckets == [
        ("2026-10-03", "2026-10-04"), ("2026-10-05", "2026-10-11"),
        ("2026-10-12", "2026-10-18"), ("2026-10-19", "2026-10-25"),
        ("2026-10-26", "2026-11-01"), ("2026-11-02", "2026-11-02"),
    ]


def test_default_period_ends_on_today_in_the_displayed_zone():
    scope = OverviewRequest.model_validate({"scope": {"timeZone": "Africa/Cairo"}}).scope
    period = resolve_period(scope, datetime(2026, 12, 8, 23, tzinfo=UTC), [])
    assert period.from_day == date(2026, 11, 10)
    assert period.through == date(2026, 12, 9)


def session(identifier, minutes, day, events):
    elapsed = minutes * 60000
    first = {"detectionId": "d", "behavior": "drowsiness", "startMs": 20000, "endMs": 50000}
    second = {"detectionId": "p", "behavior": "phoneUse", "startMs": 40000, "endMs": 60000}
    detections = [first, second] if events == 2 else []
    incidents = [{"incidentId": "both", "startMs": 20000, "endMs": 60000, "detectionIds": ["d", "p"]}] if events == 2 else []
    if events:
        detections.append({"detectionId": "a", "behavior": "drowsiness", "startMs": 70000, "endMs": 80000})
        incidents.append({"incidentId": "one", "startMs": 70000, "endMs": 80000, "detectionIds": ["a"]})
    return {
        "sessionId": identifier, "localDate": day, "elapsedMs": elapsed,
        "versions": {"catalog": "c1", "model": "m1", "policy": "p1"},
        "intervals": [{"startMs": 0, "endMs": elapsed, "state": "usable",
                       "observableBehaviors": ["drowsiness", "phoneUse"]}],
        "detections": detections, "incidents": incidents,
        "warnings": [{"warningId": row["incidentId"], "detectionIds": row["detectionIds"]} for row in incidents],
    }


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_r_pools_exposure_and_matches_any_behavior_without_double_counting():
    scope = {
        "buckets": [["2026-10-03", "2026-10-03"], ["2026-10-04", "2026-10-04"], ["2026-10-05", "2026-10-05"]],
        "behaviors": ["drowsiness", "phoneUse", "eating"], "compare": True,
    }
    sources = [session("a", 15, "2026-10-03", 2), session("b", 30, "2026-10-05", 1)]
    request = {"schemaVersion": 1, "kind": "personalOverview", "methodVersion": "personal-overview-v1",
               "inputRevision": "fixture", "inputs": {"scope": scope}}

    def run(behaviors):
        scope["behaviors"] = behaviors
        frames = [(json.dumps(item) + "\n").encode() for item in [request, *sources]]
        return run_r(iter(frames), 20, script=R_SCRIPT)["result"]

    result = run(["drowsiness", "phoneUse", "eating"])
    expected = {"sessions": 2, "monitoredMs": 2700000, "usableMs": 2700000, "coverage": 1,
                "incidents": 3, "incidentRate": 4, "warnings": 3, "warningRate": 4,
                "behaviorMs": 60000, "behaviorShare": 60000 / 2700000, "observableSessions": 2}
    for key, value in expected.items():
        assert result["kpis"][key] == pytest.approx(value)
    assert result["trend"][1]["incidentRate"] is None
    assert result["trend"][1]["monitoredMs"] == 0
    assert result["comparison"][0]["kpis"]["incidentRate"] == 8
    assert result["comparison"][1]["kpis"]["incidentRate"] == 2
    assert result["comparison"][0]["behaviors"][-1]["eligibleSessions"] == 0
    filtered = run(["phoneUse"])
    assert filtered["kpis"]["incidents"] == filtered["kpis"]["warnings"] == 1
    assert filtered["kpis"]["behaviorMs"] == 20000
    assert filtered["kpis"]["monitoredMs"] == result["kpis"]["monitoredMs"]
    assert filtered["kpis"]["coverage"] == result["kpis"]["coverage"]
    assert filtered["trend"][2]["incidentRate"] == 0
    ineligible = run(["eating"])
    assert ineligible["kpis"]["coverage"] == 1
    assert ineligible["kpis"]["observableSessions"] == 0
    assert ineligible["kpis"]["incidentRate"] is None
    assert ineligible["kpis"]["behaviorShare"] is None
    assert ineligible["behaviors"][0]["sessionShare"] is None

    # Individually bounded sessions may jointly exceed the Session Detail wire limit.
    for source in sources:
        source["detections"][0]["measurements"] = ["a" * 560_000]
    assert run(["drowsiness", "phoneUse", "eating"]) == result
