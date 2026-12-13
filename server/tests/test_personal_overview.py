
from datetime import date, datetime, timezone
import json
from pathlib import Path
import shutil

import pytest

from fixture.analytics_worker import run_r
from fixture.overview_worker import OverviewSource, local_clock_ms, validate_overview
from fixture.personal_overview import METHOD, OverviewRequest, preceding_period, resolve_period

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
        "sessionId": identifier, "localDate": day, "localStartMs": 0, "elapsedMs": elapsed,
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
    request = {"schemaVersion": 1, "kind": "personalOverview", "methodVersion": METHOD,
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
    assert result["comparison"][0]["kpis"]["behaviorMs"] == 50000
    assert result["overlaps"] == [
        {"left": "drowsiness", "right": "phoneUse", "incidents": 1, "jointSessions": 2},
        {"left": "drowsiness", "right": "eating", "incidents": None, "jointSessions": 0},
        {"left": "phoneUse", "right": "eating", "incidents": None, "jointSessions": 0},
    ]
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


def test_previous_window_uses_equal_inclusive_local_days_and_all_history_withholds():
    now = datetime(2026, 11, 2, tzinfo=UTC)
    scope = OverviewRequest.model_validate({"scope": {"timeZone": "America/New_York", "range": {
        "kind": "custom", "from": "2026-10-31", "through": "2026-11-02",
    }}}).scope
    prior = preceding_period(scope, resolve_period(scope, now, []))
    assert prior.zone.key == "America/New_York"
    assert (prior.from_day, prior.through) == (date(2026, 10, 28), date(2026, 10, 30))
    history = OverviewRequest.model_validate({"scope": {"timeZone": "UTC", "range": {"kind": "allHistory"}}}).scope
    assert preceding_period(history, resolve_period(history, now, [now])) is None


def analyze(sources, *, prior=None):
    behaviors = ["drowsiness", "phoneUse", "eating"]
    scope = {"buckets": [["2026-10-03", "2026-10-03"]], "behaviors": behaviors, "compare": False, "prior": prior}
    request = {"schemaVersion": 1, "kind": "personalOverview", "methodVersion": METHOD,
               "inputRevision": "fixture", "inputs": {"scope": scope}}
    frames = [(json.dumps(row) + "\n").encode() for row in [request, *sources]]
    response = run_r(iter(frames), 20, script=R_SCRIPT)
    records = []
    for source in sources:
        observed = {code: sum(interval["endMs"] - interval["startMs"] for interval in source["intervals"]
                              if code in interval["observableBehaviors"]) for code in behaviors}
        usable = sum(interval["endMs"] - interval["startMs"] for interval in source["intervals"]
                     if interval["state"] == "usable")
        monitored = source["elapsedMs"] - sum(interval["endMs"] - interval["startMs"]
                                               for interval in source["intervals"]
                                               if interval["state"] == "deliberatePause")
        records.append(OverviewSource(source, monitored, usable, observed))
    return validate_overview(response, "fixture", scope, records)


def interval(start, end, state="usable", behaviors=("drowsiness", "phoneUse")):
    return {"startMs": start, "endMs": end, "state": state, "observableBehaviors": list(behaviors)}


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_overlap_requires_positive_joint_observation_and_counts_the_incident_once():
    actual = session("actual", 15, "2026-10-03", 2)
    actual["detections"].pop()
    actual["incidents"].pop()
    actual["warnings"].pop()
    result = analyze([actual])
    assert result["kpis"]["behaviorMs"] == 40000
    assert result["overlaps"][0] == {"left": "drowsiness", "right": "phoneUse", "jointSessions": 1, "incidents": 1}

    # A second intersecting constituent still belongs to the same incident.
    actual["detections"].append({"detectionId": "another", "behavior": "phoneUse", "startMs": 41000, "endMs": 59000})
    actual["incidents"][0]["detectionIds"].append("another")
    assert analyze([actual])["overlaps"][0]["incidents"] == 1
    actual["intervals"] = [interval(0, 41000, behaviors=("drowsiness",)),
                           interval(41000, 50000, behaviors=("phoneUse",)),
                           interval(50000, 900000)]
    assert analyze([actual])["overlaps"][0]["incidents"] == 0
    actual["intervals"].pop()
    actual["intervals"].append(interval(50000, 900000, behaviors=("phoneUse",)))
    assert analyze([actual])["overlaps"][0]["incidents"] is None


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_elapsed_bands_pool_exposure_and_use_the_monitored_clock_at_each_edge():
    long = session("long", 61, "2026-10-03", 0)
    long["elapsedMs"] = 3720000
    long["intervals"] = [interval(0, 120000), interval(120000, 180000, "deliberatePause", ()),
                         interval(180000, 300000, "observationLoss", ()), interval(300000, 3720000)]
    for index, start in enumerate((359999, 360000, 959999, 960000, 1859999, 1860000, 3659999, 3660000)):
        key = str(index)
        long["detections"].append({"detectionId": key, "behavior": "drowsiness", "startMs": start, "endMs": start + 1})
        long["incidents"].append({"incidentId": key, "startMs": start, "endMs": start + 1, "detectionIds": [key]})
    short = session("short", 5, "2026-10-03", 0)
    bands = analyze([long, short])["bands"]
    assert [band["incidents"] for band in bands] == [1, 2, 2, 2, 1]
    assert [band["monitoredMs"] for band in bands] == [600000, 600000, 900000, 1800000, 60000]
    assert [band["sessions"] for band in bands] == [2, 1, 1, 1, 1]
    assert [band["coverage"] for band in bands] == [0.8, 1, 1, 1, 1]
    assert [band["incidentRate"] for band in bands] == [6, 12, 8, 4, 60]
    no_exposure = analyze([short])["bands"]
    assert no_exposure[0]["incidentRate"] == 0
    assert no_exposure[1]["incidentRate"] is None

    gap = session("gap", 15, "2026-10-03", 0)
    gap["intervals"] = [interval(0, 300000, behaviors=()),
                        interval(300000, 900000, "observationLoss", ())]
    missing = analyze([gap])["bands"]
    assert [(band["coverage"], band["sessions"], band["observableSessions"], band["incidentRate"])
            for band in missing[:2]] == [(1, 1, 0, None), (0, 1, 0, None)]


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
@pytest.mark.parametrize(("monitored", "usable", "prior_model", "reason"), [
    (899999, 899999, "m1", "priorLowExposure"),
    (900000, 809999, "m1", "priorLowCoverage"),
    (900000, 810000, "m1", None),
    (900000, 810000, "m2", "versionsUnverified"),
])
def test_period_gate_preserves_figures_and_uses_absolute_change_from_a_measured_zero(monitored, usable, prior_model, reason):
    current = session("current", 15, "2026-10-03", 1)
    current["intervals"] = [interval(0, 810000), interval(810000, 900000, "observationLoss", ())]
    prior = session("prior", 15, "2026-10-02", 0)
    prior["elapsedMs"] = monitored
    prior["versions"]["model"] = prior_model
    prior["intervals"] = [interval(0, usable)]
    if usable < monitored:
        prior["intervals"].append(interval(usable, monitored, "observationLoss", ()))
    result = analyze([current, prior], prior={"from": "2026-10-02", "through": "2026-10-02"})
    assert result["kpis"]["incidentRate"] == 4
    assert result["kpis"]["coverage"] == 0.9
    assert result["periodComparison"]["prior"]["kpis"]["incidentRate"] == 0
    assert result["periodComparison"]["findings"][0] == {
        "metric": "incidentRate", "reason": reason, "absoluteChange": 4 if reason is None else None,
        "relativeChange": None,
    }


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_period_findings_distinguish_no_window_empty_prior_and_unavailable_values():
    current = session("current", 15, "2026-10-03", 1)
    result = analyze([current])
    assert result["periodComparison"]["prior"] is None
    assert result["periodComparison"]["findings"][0]["reason"] == "noPriorWindow"
    window = {"from": "2026-10-02", "through": "2026-10-02"}
    result = analyze([current], prior=window)
    assert result["periodComparison"]["prior"]["kpis"]["sessions"] == 0
    assert result["periodComparison"]["findings"][0]["reason"] == "priorNoSessions"
    cue_gap = session("prior", 15, "2026-10-02", 0)
    cue_gap["intervals"] = [interval(0, 900000, behaviors=())]
    result = analyze([current, cue_gap], prior=window)
    assert result["periodComparison"]["prior"]["kpis"]["coverage"] == 1
    assert result["periodComparison"]["findings"][0]["reason"] == "unavailableValue"


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_overview_pools_confidence_distributions_across_selected_sessions():
    s1 = session("s1", 10, "2026-10-03", 1)
    s1["datasetRows"] = [
        {"atMs": 1000, "behavior": "Normal", "confidence": 0.2},
        {"atMs": 2000, "behavior": "Normal", "confidence": 0.4},
        {"atMs": 3000, "behavior": "Drowsy", "confidence": 0.7},
    ]
    s2 = session("s2", 10, "2026-10-03", 1)
    s2["datasetRows"] = [
        {"atMs": 1000, "behavior": "Normal", "confidence": 0.6},
        {"atMs": 2000, "behavior": "Normal", "confidence": 0.8},
        {"atMs": 3000, "behavior": "Drowsy", "confidence": 0.9},
        {"atMs": 4000, "behavior": "Drowsy", "confidence": 1.0},
    ]
    prior = session("prior", 10, "2026-10-02", 1)
    prior["datasetRows"] = [
        {"atMs": 1000, "behavior": "Normal", "confidence": 0.05},
        {"atMs": 2000, "behavior": "Drowsy", "confidence": 0.1},
    ]
    result = analyze([s1, s2, prior], prior={"from": "2026-10-02", "through": "2026-10-02"})
    by_name = {row["behavior"]: row for row in result["confidenceDistributions"]}
    assert list(by_name) == ["normal", "drowsiness", "phoneUse", "eating"]

    # Pooled Normal across s1 + s2 only (prior excluded): [0.2, 0.4, 0.6, 0.8]
    # min=0.2, q1=0.35, median=0.5, mean=0.5, q3=0.65, max=0.8, bins=[0, 1, 1, 1, 1]
    normal = by_name["normal"]
    assert normal["status"] == "available" and normal["count"] == 4
    assert normal["min"] == pytest.approx(0.2, abs=1e-6)
    assert normal["q1"] == pytest.approx(0.35, abs=1e-6)
    assert normal["median"] == pytest.approx(0.5, abs=1e-6)
    assert normal["mean"] == pytest.approx(0.5, abs=1e-6)
    assert normal["q3"] == pytest.approx(0.65, abs=1e-6)
    assert normal["max"] == pytest.approx(0.8, abs=1e-6)
    assert normal["bins"] == [0, 1, 1, 1, 1]

    # Pooled Drowsy: [0.7, 0.9, 1.0] -> min=0.7, q1=0.8, median=0.9, mean=2.6/3, q3=0.95, max=1.0
    drowsy = by_name["drowsiness"]
    assert drowsy["status"] == "available" and drowsy["count"] == 3
    assert drowsy["min"] == pytest.approx(0.7, abs=1e-6)
    assert drowsy["q1"] == pytest.approx(0.8, abs=1e-6)
    assert drowsy["median"] == pytest.approx(0.9, abs=1e-6)
    assert drowsy["mean"] == pytest.approx(2.6 / 3, abs=1e-6)
    assert drowsy["q3"] == pytest.approx(0.95, abs=1e-6)
    assert drowsy["max"] == pytest.approx(1.0, abs=1e-6)
    assert drowsy["bins"] == [0, 0, 0, 1, 2]

    assert by_name["phoneUse"] == {
        "behavior": "phoneUse", "status": "available", "count": 0,
        "min": None, "q1": None, "median": None, "mean": None, "q3": None, "max": None,
        "bins": [0, 0, 0, 0, 0],
    }
    assert by_name["eating"] == {
        "behavior": "eating", "status": "unavailable", "count": None,
        "min": None, "q1": None, "median": None, "mean": None, "q3": None, "max": None,
        "bins": None,
    }


def test_overview_method_is_versioned_for_time_of_day_patterns():
    assert METHOD == "personal-overview-v3"


def test_local_clock_uses_the_displayed_zone_offset_at_session_start():
    assert local_clock_ms("2026-10-03T22:30:00+00:00", "UTC") == 81_000_000
    assert local_clock_ms("2026-10-03T22:30:00.250000+00:00", "UTC") == 81_000_250
    # Both 01:30s at the autumn transition map to the same local wall-clock offset.
    assert local_clock_ms("2026-11-01T05:30:00+00:00", "America/New_York") == 5_400_000
    assert local_clock_ms("2026-11-01T06:30:00+00:00", "America/New_York") == 5_400_000
    assert local_clock_ms("2026-10-03T23:59:59.999000+00:00", "UTC") == 86_399_999
    with pytest.raises(ValueError):
        local_clock_ms("2026-10-03T22:30:00", "UTC")


TIME_OF_DAY_HOURS = [(0, 6), (6, 12), (12, 18), (18, 24)]


def incident_at(source, key, start):
    source["detections"].append({"detectionId": key, "behavior": "drowsiness", "startMs": start, "endMs": start + 1})
    source["incidents"].append({"incidentId": key, "startMs": start, "endMs": start + 1, "detectionIds": [key]})


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_time_of_day_wraps_midnight_skips_deliberate_pauses_and_assigns_incidents_by_local_start():
    night = session("night", 90, "2026-10-03", 0)
    night["localStartMs"] = 23 * 3_600_000
    night["intervals"] = [interval(0, 1_800_000), interval(1_800_000, 2_400_000, "deliberatePause", ()),
                          interval(2_400_000, 3_600_000, "observationLoss", ()), interval(3_600_000, 5_400_000)]
    for key, start in (("e1", 600_000), ("e2", 1_799_999), ("n1", 3_600_000), ("n2", 4_500_000)):
        incident_at(night, key, start)
    noon = session("noon", 60, "2026-10-03", 0)
    noon["localStartMs"] = 41_400_000
    incident_at(noon, "a1", 2_700_000)

    rows = analyze([night, noon])["timeOfDay"]
    assert [(row["fromHour"], row["throughHour"]) for row in rows] == TIME_OF_DAY_HOURS
    assert [row["monitoredMs"] for row in rows] == [1_800_000, 1_800_000, 1_800_000, 3_000_000]
    assert [row["usableMs"] for row in rows] == [1_800_000, 1_800_000, 1_800_000, 1_800_000]
    assert [row["incidents"] for row in rows] == [2, 0, 1, 2]
    assert [row["sessions"] for row in rows] == [1, 1, 1, 1]
    assert [row["observableSessions"] for row in rows] == [1, 1, 1, 1]
    assert [row["coverage"] for row in rows] == [1, 1, 1, 0.6]
    assert rows[0]["incidentRate"] == 4 and rows[1]["incidentRate"] == 0 and rows[2]["incidentRate"] == 2
    assert rows[3]["incidentRate"] == pytest.approx(2.4, abs=1e-9)


@pytest.mark.skipif(shutil.which("Rscript") is None, reason="Rscript is required")
def test_time_of_day_keeps_exposure_but_withholds_rates_without_selected_observation():
    blind = session("blind", 30, "2026-10-03", 0)
    blind["localStartMs"] = 7 * 3_600_000
    blind["intervals"] = [interval(0, 1_800_000, behaviors=())]
    incident_at(blind, "x", 60_000)
    rows = analyze([blind])["timeOfDay"]
    assert rows[1] == {"fromHour": 6, "throughHour": 12, "monitoredMs": 1_800_000, "usableMs": 1_800_000,
                       "incidents": 0, "sessions": 1, "observableSessions": 0, "coverage": 1,
                       "incidentRate": None}
    assert all(row["monitoredMs"] == 0 and row["coverage"] is None and row["incidentRate"] is None
               for index, row in enumerate(rows) if index != 1)

    # A session spanning a full local day contributes to every bucket once.
    day = session("day", 24 * 60 + 60, "2026-10-03", 0)
    day["localStartMs"] = 23 * 3_600_000
    rows = analyze([day])["timeOfDay"]
    assert [row["monitoredMs"] for row in rows] == [21_600_000, 21_600_000, 21_600_000, 25_200_000]
    assert all(row["sessions"] == 1 for row in rows)
