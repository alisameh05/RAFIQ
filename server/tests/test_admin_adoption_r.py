from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import shutil
import subprocess

import pytest

from fixture.adoption import (
    ADOPTION_METHOD_VERSION,
    AdoptionRequest,
    _find_rscript,
    compute_adoption_with_r,
    resolve_adoption_dates,
)

UTC = timezone.utc
R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "adoption.R"
RSCRIPT_BIN = _find_rscript()


def _run_adoption_r(payload: dict) -> dict:
    assert RSCRIPT_BIN is not None, "Rscript is required for adoption R tests"
    proc = subprocess.run(
        [RSCRIPT_BIN, "--vanilla", str(R_SCRIPT)],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        timeout=20,
        check=True,
    )
    return json.loads(proc.stdout)


def _driver_fact(
    idx: int,
    signup_at: datetime,
    *,
    verified_at: datetime | None = None,
    completions: list[tuple[str, datetime]] | None = None,
) -> dict:
    return {
        "driverKey": f"drv-{idx:03d}",
        "signupAt": signup_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "verifiedAt": verified_at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if verified_at else None,
        "completions": [
            {
                "sessionId": sid,
                "endedAt": ended.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            for sid, ended in (completions or [])
        ],
    }


def _lease() -> dict:
    return {
        "jobId": "job-adoption-test-1",
        "leaseGeneration": 1,
        "leaseExpiresAt": "2026-12-11T12:00:00Z",
        "inputRevision": "rev-1",
    }


def test_date_ranges_and_daily_to_weekly_boundary():
    cov = datetime(2026, 11, 2, 18, 0, tzinfo=UTC)
    r7 = resolve_adoption_dates(
        AdoptionRequest.model_validate({"timeZone": "Africa/Cairo", "range": {"kind": "last7Days"}}),
        cov,
    )
    assert (r7.from_day.isoformat(), r7.through_day.isoformat()) == ("2026-10-27", "2026-11-02")
    assert len(r7.buckets) == 7

    r30 = resolve_adoption_dates(
        AdoptionRequest.model_validate({"timeZone": "Africa/Cairo", "range": {"kind": "last30Days"}}),
        cov,
    )
    assert len(r30.buckets) == 30
    assert r30.buckets[0] == ("2026-10-04", "2026-10-04")
    assert r30.buckets[-1] == ("2026-11-02", "2026-11-02")

    r31 = resolve_adoption_dates(
        AdoptionRequest.model_validate(
            {"timeZone": "America/New_York", "range": {"kind": "custom", "from": "2026-10-03", "through": "2026-11-02"}}
        ),
        cov,
    )
    assert r31.buckets == [
        ("2026-10-03", "2026-10-04"),
        ("2026-10-05", "2026-10-11"),
        ("2026-10-12", "2026-10-18"),
        ("2026-10-19", "2026-10-25"),
        ("2026-10-26", "2026-11-01"),
        ("2026-11-02", "2026-11-02"),
    ]


def test_r_cohort_seven_day_ordered_milestones_and_timezone():
    # 12 drivers in America/New_York:
    # - 10 sign up on 2026-11-01 (04:00Z = 2026-11-01 00:00 EDT) and verify + complete within 7 days.
    # - 1 signs up at 03:59Z (which is 2026-10-31 in America/New_York -> outside [2026-11-01, 2026-11-07]).
    # - 10 more sign up on 2026-11-01; verify at +7d +1s (outside 7-day window).
    facts = []
    # 10 full-funnel drivers
    for i in range(10):
        s = datetime(2026, 11, 1, 5, i, tzinfo=UTC)
        v = s + timedelta(days=1)
        c = s + timedelta(days=6, hours=23)
        facts.append(_driver_fact(i, s, verified_at=v, completions=[(f"00000000-0000-0000-0000-{i:012d}", c)]))
    # 1 driver before NY midnight -> belongs to 2026-10-31
    facts.append(
        _driver_fact(
            99,
            datetime(2026, 11, 1, 3, 59, tzinfo=UTC),
            verified_at=datetime(2026, 11, 1, 4, 10, tzinfo=UTC),
            completions=[("00000000-0000-0000-0000-000000000099", datetime(2026, 11, 1, 4, 20, tzinfo=UTC))],
        )
    )
    # 10 drivers who verify AFTER 7 days (not counted in verified/firstSession) -> 20 signups, 10 verified, 10 firstSession
    # Note: 20 - 10 = 10 (>= 10), so difference is safe!
    for i in range(10, 20):
        s = datetime(2026, 11, 1, 6, i, tzinfo=UTC)
        v = s + timedelta(days=7, seconds=1)
        c = s + timedelta(days=7, seconds=60)
        facts.append(_driver_fact(i, s, verified_at=v, completions=[(f"00000000-0000-0000-0000-{i:012d}", c)]))

    cov = datetime(2026, 11, 20, 0, 0, tzinfo=UTC)
    res = compute_adoption_with_r(
        AdoptionRequest.model_validate(
            {"timeZone": "America/New_York", "range": {"kind": "custom", "from": "2026-11-01", "through": "2026-11-07"}}
        ),
        facts,
        coverage_through=cov,
        lease=_lease(),
        runner=_run_adoption_r,
    )
    assert res["cohortComplete"] is True
    assert res["cards"]["signups"]["value"] == 20
    assert res["cards"]["verified"]["value"] == 10
    assert res["cards"]["firstSession"]["value"] == 10
    assert res["funnel"]["verificationConversion"]["status"] == "available"
    assert res["funnel"]["verificationConversion"]["value"] == pytest.approx(0.5)
    assert res["funnel"]["verificationConversion"]["denominator"] == 20
    assert res["funnel"]["firstSessionConversion"]["value"] == pytest.approx(1.0)
    assert res["funnel"]["firstSessionConversion"]["denominator"] == 10
    # Active drivers: 10 (from 11-07) + 1 (from 11-01 NY 04:20Z) + 10 (from 11-08) = 21? Wait:
    # Let's check: drv 0..9 ended on 2026-11-08 04:xx UTC -> 2026-11-07 23:xx EST -> inside [11-01, 11-07]!
    # drv 99 ended on 2026-11-01 04:20 UTC -> 2026-11-01 00:20 EDT -> inside [11-01, 11-07]!
    # drv 10..19 ended on 2026-11-08 06:xx UTC -> 2026-11-08 01:xx EST -> OUTSIDE [11-01, 11-07]!
    assert res["cards"]["activeDrivers"]["value"] == 11
    assert res["cards"]["completedSessions"]["value"] == 11


def test_r_suppresses_nine_vs_ten_and_repeated_sessions():
    # 9 drivers, 1 driver has 5 sessions -> 13 sessions total, but only 9 distinct drivers -> suppressed!
    facts_9 = []
    for i in range(9):
        s = datetime(2026, 11, 1, 10, i, tzinfo=UTC)
        comps = [(f"00000000-0000-0000-0001-{i:06d}{j:06d}", s + timedelta(hours=1 + j)) for j in range(5 if i == 0 else 1)]
        facts_9.append(_driver_fact(i, s, verified_at=s + timedelta(minutes=5), completions=comps))

    cov = datetime(2026, 11, 20, 0, 0, tzinfo=UTC)
    req = AdoptionRequest.model_validate(
        {"timeZone": "UTC", "range": {"kind": "custom", "from": "2026-11-01", "through": "2026-11-01"}}
    )
    res9 = compute_adoption_with_r(req, facts_9, coverage_through=cov, lease=_lease(), runner=_run_adoption_r)
    for key in ("signups", "verified", "firstSession", "activeDrivers", "completedSessions"):
        assert res9["cards"][key]["status"] == "suppressed"
        assert res9["cards"][key]["value"] is None
        assert res9["cards"][key]["reason"] == "suppressed"
    assert res9["funnel"]["verificationConversion"]["status"] == "suppressed"
    assert res9["funnel"]["firstSessionConversion"]["status"] == "suppressed"
    assert res9["trend"][0]["activeDrivers"]["status"] == "suppressed"
    assert res9["trend"][0]["completedSessions"]["status"] == "suppressed"

    # Add 10th driver -> all available!
    facts_10 = [
        *facts_9,
        _driver_fact(
            9,
            datetime(2026, 11, 1, 10, 9, tzinfo=UTC),
            verified_at=datetime(2026, 11, 1, 10, 14, tzinfo=UTC),
            completions=[("00000000-0000-0000-0001-000009000000", datetime(2026, 11, 1, 11, 9, tzinfo=UTC))],
        ),
    ]
    res10 = compute_adoption_with_r(req, facts_10, coverage_through=cov, lease=_lease(), runner=_run_adoption_r)
    assert res10["cards"]["signups"]["status"] == "available"
    assert res10["cards"]["signups"]["value"] == 10
    assert res10["cards"]["activeDrivers"]["value"] == 10
    assert res10["cards"]["completedSessions"]["value"] == 14


def test_r_suppresses_funnel_difference_under_ten():
    # 15 signups, 12 verified (15 - 12 = 3 < 10 -> verified & conversion suppressed!)
    facts = []
    for i in range(15):
        s = datetime(2026, 11, 1, 10, i, tzinfo=UTC)
        v = s + timedelta(minutes=5) if i < 12 else None
        facts.append(_driver_fact(i, s, verified_at=v))

    res = compute_adoption_with_r(
        AdoptionRequest.model_validate(
            {"timeZone": "UTC", "range": {"kind": "custom", "from": "2026-11-01", "through": "2026-11-01"}}
        ),
        facts,
        coverage_through=datetime(2026, 11, 20, 0, 0, tzinfo=UTC),
        lease=_lease(),
        runner=_run_adoption_r,
    )
    assert res["cards"]["signups"]["status"] == "available"
    assert res["cards"]["signups"]["value"] == 15
    assert res["cards"]["verified"]["status"] == "suppressed"
    assert res["cards"]["firstSession"]["status"] == "suppressed"
    assert res["funnel"]["verificationConversion"]["status"] == "suppressed"
    assert res["funnel"]["firstSessionConversion"]["status"] == "suppressed"


def test_r_complementary_suppression_across_buckets_and_revisions():
    # Day 1: 10 drivers; Day 2: 2 drivers -> Day 2 is suppressed.
    # Without complementary suppression, Day 1 (10) + Day 2 (suppressed) with total (12) would leak Day 2 = 2!
    facts = []
    for i in range(10):
        s = datetime(2026, 11, 1, 10, i, tzinfo=UTC)
        facts.append(_driver_fact(i, s, verified_at=s, completions=[(f"00000000-0000-0000-0002-{i:012d}", s)]))
    for i in range(10, 12):
        s = datetime(2026, 11, 2, 10, i, tzinfo=UTC)
        facts.append(_driver_fact(i, s, verified_at=s, completions=[(f"00000000-0000-0000-0002-{i:012d}", s)]))

    req = AdoptionRequest.model_validate(
        {"timeZone": "UTC", "range": {"kind": "custom", "from": "2026-11-01", "through": "2026-11-02"}}
    )
    res = compute_adoption_with_r(
        req,
        facts,
        coverage_through=datetime(2026, 11, 20, 0, 0, tzinfo=UTC),
        lease=_lease(),
        runner=_run_adoption_r,
    )
    assert res["cards"]["completedSessions"]["value"] == 12
    # Both buckets must be suppressed (complementary suppression)!
    assert res["trend"][0]["completedSessions"]["status"] == "suppressed"
    assert res["trend"][1]["completedSessions"]["status"] == "suppressed"

    # Cross-revision suppression: if prior revision had signups=10 for same range and now 12 (diff=2 < 10)
    prior = [
        {
            "rangeKind": "custom",
            "from": "2026-11-01",
            "through": "2026-11-02",
            "timeZone": "UTC",
            "signups": 10,
            "verified": 10,
            "firstSession": 10,
            "activeDrivers": 10,
            "completedSessions": 10,
        }
    ]
    res_rev = compute_adoption_with_r(
        req,
        facts,
        coverage_through=datetime(2026, 11, 20, 0, 0, tzinfo=UTC),
        lease=_lease(),
        prior_publications=prior,
        runner=_run_adoption_r,
    )
    assert res_rev["cards"]["signups"]["status"] == "suppressed"
    assert res_rev["cards"]["activeDrivers"]["status"] == "suppressed"
