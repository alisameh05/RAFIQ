"""M06/M09/M10 adoption fact projection, leased R execution, and two-stage disclosure boundary."""

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

ADOPTION_METHOD_VERSION = "adoption-v1"
ADOPTION_R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "adoption.R"
ADOPTION_LEASE_SECONDS = 30
ADOPTION_TIMEOUT_SECONDS = 20
RETENTION_DAYS = 90
MIN_DISCLOSURE_GROUP = 10
UTC = timezone.utc


class AdoptionLast7Days(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["last7Days"]


class AdoptionLast30Days(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["last30Days"]


class AdoptionAllHistory(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["allHistory"]


class AdoptionCustomRange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["custom"]
    from_: date = Field(alias="from")
    through: date

    @model_validator(mode="after")
    def validate_order(self):
        if self.from_ > self.through:
            raise ValueError("'from' must not be after 'through'")
        return self


AdoptionRange = Annotated[
    AdoptionLast7Days | AdoptionLast30Days | AdoptionAllHistory | AdoptionCustomRange,
    Field(discriminator="kind"),
]


class AdoptionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timeZone: str = Field(min_length=1, max_length=80)
    range: AdoptionRange

    @field_validator("timeZone")
    @classmethod
    def validate_timezone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValueError("Invalid IANA time zone") from None
        return value


class AdoptionMetric(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["available", "unavailable", "suppressed", "incomplete"]
    value: float | int | None
    unit: str = Field(min_length=1, max_length=50)
    denominator: float | int | None
    sampleSize: int | None
    reason: str | None


class AdoptionCards(BaseModel):
    model_config = ConfigDict(extra="forbid")
    signups: AdoptionMetric
    verified: AdoptionMetric
    firstSession: AdoptionMetric
    activeDrivers: AdoptionMetric
    completedSessions: AdoptionMetric


class AdoptionFunnel(BaseModel):
    model_config = ConfigDict(extra="forbid")
    verificationConversion: AdoptionMetric
    firstSessionConversion: AdoptionMetric


class AdoptionPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_: date = Field(alias="from")
    through: date
    activeDrivers: AdoptionMetric
    completedSessions: AdoptionMetric


class Adoption(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timeZone: str
    from_: date | None = Field(alias="from")
    through: date | None
    publicationRevision: str | None
    coverageThrough: str | None
    cohortComplete: bool
    cards: AdoptionCards
    funnel: AdoptionFunnel
    trend: list[AdoptionPoint]


@dataclass(frozen=True)
class ResolvedAdoptionDates:
    time_zone: str
    from_day: date | None
    through_day: date | None
    granularity: Literal["day", "week"]
    buckets: list[tuple[str, str]]
    cohort_complete: bool


def _local_date(ts: datetime, tz_name: str) -> date:
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=UTC)
    return ts.astimezone(ZoneInfo(tz_name)).date()


def _parse_iso(ts: str) -> datetime:
    return datetime.fromisoformat(ts.replace("Z", "+00:00"))


def _build_buckets(from_day: date, through_day: date) -> tuple[Literal["day", "week"], list[tuple[str, str]]]:
    span_days = (through_day - from_day).days + 1
    if span_days <= 30:
        return "day", [
            ((from_day + timedelta(days=offset)).isoformat(), (from_day + timedelta(days=offset)).isoformat())
            for offset in range(span_days)
        ]
    buckets: list[tuple[str, str]] = []
    cursor = from_day
    while cursor <= through_day:
        days_until_sunday = 6 - cursor.weekday()
        week_end = min(through_day, cursor + timedelta(days=days_until_sunday))
        buckets.append((cursor.isoformat(), week_end.isoformat()))
        cursor = week_end + timedelta(days=1)
    return "week", buckets


def resolve_adoption_dates(
    request: AdoptionRequest,
    coverage_through: datetime | None,
    *,
    earliest_day: date | None = None,
) -> ResolvedAdoptionDates:
    tz_name = request.timeZone
    if coverage_through is None:
        if request.range.kind == "custom":
            from_day = request.range.from_
            through_day = request.range.through
            granularity, buckets = _build_buckets(from_day, through_day)
            return ResolvedAdoptionDates(tz_name, from_day, through_day, granularity, buckets, False)
        return ResolvedAdoptionDates(tz_name, None, None, "day", [], False)

    today_local = _local_date(coverage_through, tz_name)
    kind = request.range.kind
    if kind == "last7Days":
        through_day = today_local
        from_day = today_local - timedelta(days=6)
    elif kind == "last30Days":
        through_day = today_local
        from_day = today_local - timedelta(days=29)
    elif kind == "allHistory":
        through_day = today_local
        from_day = min(earliest_day, today_local) if earliest_day is not None else today_local
    else:
        from_day = request.range.from_
        through_day = request.range.through

    granularity, buckets = _build_buckets(from_day, through_day)
    # Cohort is complete only if 7 full days have elapsed after the end of `through_day` in `tz_name`.
    tz = ZoneInfo(tz_name)
    through_end_local = datetime(
        through_day.year, through_day.month, through_day.day, 23, 59, 59, tzinfo=tz
    ) + timedelta(seconds=1)
    cohort_complete = coverage_through >= (through_end_local + timedelta(days=7)).astimezone(UTC)
    return ResolvedAdoptionDates(tz_name, from_day, through_day, granularity, buckets, cohort_complete)


def _find_rscript() -> str:
    found = shutil.which("Rscript")
    if found:
        return found
    for candidate in sorted(Path("C:/Program Files/R").glob("R-*/bin/x64/Rscript.exe"), reverse=True):
        if candidate.is_file():
            return str(candidate)
    raise RuntimeError("Rscript binary is unavailable")


def run_adoption_r(payload: dict, *, timeout: int = ADOPTION_TIMEOUT_SECONDS) -> dict:
    rscript = _find_rscript()
    proc = subprocess.run(
        [rscript, "--vanilla", str(ADOPTION_R_SCRIPT)],
        input=json.dumps(payload),
        text=True,
        capture_output=True,
        timeout=timeout,
        check=True,
    )
    return json.loads(proc.stdout)


def _suppressed_metric(unit: str = "count") -> dict:
    return {
        "status": "suppressed",
        "value": None,
        "unit": unit,
        "denominator": None,
        "sampleSize": None,
        "reason": "suppressed",
    }


def _unavailable_metric(reason: str = "expired", unit: str = "count") -> dict:
    return {
        "status": "unavailable",
        "value": None,
        "unit": unit,
        "denominator": None,
        "sampleSize": None,
        "reason": reason,
    }


def _is_small_group(n: int | None) -> bool:
    return n is not None and 0 < n < MIN_DISCLOSURE_GROUP


def apply_response_disclosure_boundary(
    result: dict,
    *,
    facts: list[dict],
    prior_publications: list[dict] | None = None,
    expired_detail: bool = False,
    expired_reason: str = "expired",
) -> dict:
    """Second-stage FastAPI response-boundary disclosure check."""
    tz = result["timeZone"]
    from_day = result["from"]
    through_day = result["through"]
    cards = result["cards"]
    funnel = result["funnel"]
    trend = result["trend"]

    if expired_detail:
        cards["activeDrivers"] = _unavailable_metric(expired_reason, "count")
        for key in ("signups", "verified", "firstSession", "completedSessions"):
            if cards[key]["status"] == "available" and from_day is not None:
                # Cohort/session totals requiring expired detail must not be fabricated.
                cards[key] = _unavailable_metric(expired_reason, "count")
        funnel["verificationConversion"] = _unavailable_metric(expired_reason, "ratio")
        funnel["firstSessionConversion"] = _unavailable_metric(expired_reason, "ratio")

    # Re-verify distinct contributor counts from facts at the response boundary.
    if from_day is not None and through_day is not None and not expired_detail:
        signup_set: set[str] = set()
        verified_set: set[str] = set()
        first_set: set[str] = set()
        active_set: set[str] = set()
        bucket_driver_sets: list[set[str]] = [set() for _ in trend]
        seen_sessions: set[str] = set()

        for fact in facts:
            dk = fact["driverKey"]
            s_epoch = _parse_iso(fact["signupAt"])
            v_epoch = _parse_iso(fact["verifiedAt"]) if fact.get("verifiedAt") else None
            s_day = fact.get("signupLocalDate") or _local_date(s_epoch, tz).isoformat()
            in_cohort = from_day <= s_day <= through_day
            v_ok = bool(in_cohort and v_epoch is not None and s_epoch <= v_epoch < s_epoch + timedelta(days=7))
            if in_cohort:
                signup_set.add(dk)
                if v_ok:
                    verified_set.add(dk)
            first_ok = False
            for comp in fact.get("completions") or []:
                sid = comp["sessionId"]
                if sid in seen_sessions:
                    continue
                seen_sessions.add(sid)
                e_epoch = _parse_iso(comp["endedAt"])
                e_day = comp.get("endedLocalDate") or _local_date(e_epoch, tz).isoformat()
                if from_day <= e_day <= through_day:
                    active_set.add(dk)
                    for idx, point in enumerate(trend):
                        if point["from"] <= e_day <= point["through"]:
                            bucket_driver_sets[idx].add(dk)
                if in_cohort and v_ok and not first_ok and v_epoch <= e_epoch < s_epoch + timedelta(days=7):
                    first_ok = True
            if first_ok:
                first_set.add(dk)

        n_s, n_v, n_f, n_a = len(signup_set), len(verified_set), len(first_set), len(active_set)
        if _is_small_group(n_s):
            cards["signups"] = _suppressed_metric("count")
        if cards["signups"]["status"] == "suppressed" or _is_small_group(n_v) or _is_small_group(n_s - n_v):
            cards["verified"] = _suppressed_metric("count")
        if cards["verified"]["status"] == "suppressed" or _is_small_group(n_f) or _is_small_group(n_v - n_f):
            cards["firstSession"] = _suppressed_metric("count")
        if _is_small_group(n_a):
            cards["activeDrivers"] = _suppressed_metric("count")
            cards["completedSessions"] = _suppressed_metric("count")

        for idx, point in enumerate(trend):
            if _is_small_group(len(bucket_driver_sets[idx])):
                point["activeDrivers"] = _suppressed_metric("count")
                point["completedSessions"] = _suppressed_metric("count")

    # Cross-revision / overlapping range check at boundary
    for prior in prior_publications or []:
        if prior.get("timeZone") != tz:
            continue
        p_from, p_through = prior.get("from"), prior.get("through")
        if not (from_day and through_day and p_from and p_through):
            continue
        if p_through < from_day or p_from > through_day:
            continue
        for key in ("signups", "verified", "firstSession", "activeDrivers", "completedSessions"):
            cur_val = cards[key].get("value")
            prev_val = prior.get(key)
            if cur_val is not None and prev_val is not None:
                diff = abs(int(cur_val) - int(prev_val))
                if 0 < diff < MIN_DISCLOSURE_GROUP:
                    cards[key] = _suppressed_metric("count")
                    if key == "signups":
                        cards["verified"] = _suppressed_metric("count")
                        cards["firstSession"] = _suppressed_metric("count")
                    elif key == "verified":
                        cards["firstSession"] = _suppressed_metric("count")
                    elif key in ("activeDrivers", "completedSessions"):
                        cards["activeDrivers"] = _suppressed_metric("count")
                        cards["completedSessions"] = _suppressed_metric("count")

    # Enforce funnel conversion suppression if either stage is suppressed/unavailable
    if cards["signups"]["status"] == "suppressed" or cards["verified"]["status"] == "suppressed":
        funnel["verificationConversion"] = _suppressed_metric("ratio")
    elif cards["signups"]["status"] != "available" or cards["verified"]["status"] != "available":
        funnel["verificationConversion"] = _unavailable_metric(
            cards["verified"].get("reason") or cards["signups"].get("reason") or "insufficientData", "ratio"
        )
    if cards["verified"]["status"] == "suppressed" or cards["firstSession"]["status"] == "suppressed":
        funnel["firstSessionConversion"] = _suppressed_metric("ratio")
    elif cards["verified"]["status"] != "available" or cards["firstSession"]["status"] != "available":
        funnel["firstSessionConversion"] = _unavailable_metric(
            cards["firstSession"].get("reason") or cards["verified"].get("reason") or "insufficientData", "ratio"
        )

    # Complementary bucket suppression check
    if cards["completedSessions"]["status"] == "available" and len(trend) > 1:
        sup_indices = [i for i, p in enumerate(trend) if p["completedSessions"]["status"] == "suppressed"]
        if len(sup_indices) == 1:
            nonzero_released = [
                (i, int(p["completedSessions"]["value"]))
                for i, p in enumerate(trend)
                if p["completedSessions"]["status"] == "available" and int(p["completedSessions"]["value"]) > 0
            ]
            if nonzero_released:
                pick_idx = min(nonzero_released, key=lambda item: item[1])[0]
                trend[pick_idx]["activeDrivers"] = _suppressed_metric("count")
                trend[pick_idx]["completedSessions"] = _suppressed_metric("count")
            else:
                cards["completedSessions"] = _suppressed_metric("count")

    return result


def compute_adoption_with_r(
    request: AdoptionRequest,
    facts: list[dict],
    *,
    coverage_through: datetime | None,
    lease: dict,
    earliest_day: date | None = None,
    prior_publications: list[dict] | None = None,
    historical_buckets: list[dict] | None = None,
    expired_detail: bool = False,
    expired_reason: str = "expired",
    publication_revision: str | None = None,
    runner=None,
) -> dict:
    resolved = resolve_adoption_dates(request, coverage_through, earliest_day=earliest_day)
    tz = request.timeZone
    enriched_facts = []
    for fact in facts:
        s_dt = _parse_iso(fact["signupAt"])
        completions = []
        for comp in fact.get("completions") or []:
            e_dt = _parse_iso(comp["endedAt"])
            completions.append({
                "sessionId": comp["sessionId"],
                "endedAt": comp["endedAt"],
                "endedLocalDate": _local_date(e_dt, tz).isoformat(),
            })
        enriched_facts.append({
            "driverKey": fact["driverKey"],
            "signupAt": fact["signupAt"],
            "signupLocalDate": _local_date(s_dt, tz).isoformat(),
            "verifiedAt": fact.get("verifiedAt"),
            "completions": completions,
        })

    cov_str = coverage_through.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ") if coverage_through else None
    r_request = {
        "schemaVersion": 1,
        "kind": "adoption",
        "lease": lease,
        "methodVersion": ADOPTION_METHOD_VERSION,
        "inputs": {
            "request": request.model_dump(by_alias=True, mode="json"),
            "facts": enriched_facts,
            "coverageThrough": cov_str,
            "publicationRevision": publication_revision or lease["inputRevision"],
            "resolvedScope": {
                "from": resolved.from_day.isoformat() if resolved.from_day else None,
                "through": resolved.through_day.isoformat() if resolved.through_day else None,
                "granularity": resolved.granularity,
                "buckets": [{"from": b_from, "through": b_through} for b_from, b_through in resolved.buckets],
                "cohortComplete": resolved.cohort_complete,
            },
            "priorPublications": prior_publications or [],
            "historicalBuckets": historical_buckets or [],
            "expiredDetail": expired_detail,
            "expiredReason": expired_reason,
        },
    }

    r_runner = runner or run_adoption_r
    r_response = r_runner(r_request)
    if r_response.get("schemaVersion") != 1 or r_response.get("kind") != "adoption" or r_response.get("state") != "computed":
        raise RuntimeError(f"R adoption computation failed: {r_response.get('error')}")
    result = apply_response_disclosure_boundary(
        r_response["result"],
        facts=enriched_facts,
        prior_publications=prior_publications,
        expired_detail=expired_detail,
        expired_reason=expired_reason,
    )
    Adoption.model_validate(result)
    return result


# --- M09/M10 Restricted Adoption Fact Projection & Scrubbing ---


def record_adoption_signup(connection: Connection, driver_id: UUID | str, signup_at: datetime) -> None:
    at = signup_at.astimezone(UTC) if signup_at.tzinfo else signup_at.replace(tzinfo=UTC)
    expires = at + timedelta(days=RETENTION_DAYS)
    connection.execute(text("""
        INSERT INTO rafiq_fixture.adoption_facts (driver_key, signup_at, retention_expires_at, updated_at)
        VALUES (:driver_key, :signup_at, :expires, clock_timestamp())
        ON CONFLICT (driver_key) DO NOTHING
    """), {"driver_key": str(driver_id), "signup_at": at, "expires": expires})


def record_adoption_verification(connection: Connection, driver_id: UUID | str, verified_at: datetime) -> None:
    at = verified_at.astimezone(UTC) if verified_at.tzinfo else verified_at.replace(tzinfo=UTC)
    expires = at + timedelta(days=RETENTION_DAYS)
    connection.execute(text("""
        INSERT INTO rafiq_fixture.adoption_facts (driver_key, signup_at, verified_at, retention_expires_at, updated_at)
        VALUES (:driver_key, :verified_at, :verified_at, :expires, clock_timestamp())
        ON CONFLICT (driver_key) DO UPDATE SET
            verified_at = coalesce(rafiq_fixture.adoption_facts.verified_at, excluded.verified_at),
            retention_expires_at = greatest(rafiq_fixture.adoption_facts.retention_expires_at, excluded.retention_expires_at),
            updated_at = clock_timestamp()
    """), {"driver_key": str(driver_id), "verified_at": at, "expires": expires})


def record_adoption_session_completion(
    connection: Connection, driver_id: UUID | str, session_id: UUID | str, ended_at: datetime
) -> None:
    at = ended_at.astimezone(UTC) if ended_at.tzinfo else ended_at.replace(tzinfo=UTC)
    expires = at + timedelta(days=RETENTION_DAYS)
    record_adoption_signup(connection, driver_id, at)
    connection.execute(text("""
        INSERT INTO rafiq_fixture.adoption_completion_facts
            (session_id, driver_key, ended_at, durable_synced_at, retention_expires_at)
        VALUES (:session_id, :driver_key, :ended_at, clock_timestamp(), :expires)
        ON CONFLICT (session_id) DO NOTHING
    """), {"session_id": str(session_id), "driver_key": str(driver_id), "ended_at": at, "expires": expires})
    connection.execute(text("""
        UPDATE rafiq_fixture.adoption_facts
        SET retention_expires_at = greatest(retention_expires_at, :expires), updated_at = clock_timestamp()
        WHERE driver_key = :driver_key
    """), {"driver_key": str(driver_id), "expires": expires})


def scrub_adoption_driver(connection: Connection, driver_id: UUID | str) -> None:
    key = str(driver_id)
    connection.execute(text("DELETE FROM rafiq_fixture.adoption_completion_facts WHERE driver_key = :key"), {"key": key})
    connection.execute(text("DELETE FROM rafiq_fixture.adoption_facts WHERE driver_key = :key"), {"key": key})


def scrub_adoption_session(connection: Connection, session_id: UUID | str) -> None:
    connection.execute(
        text("DELETE FROM rafiq_fixture.adoption_completion_facts WHERE session_id = :sid"),
        {"sid": str(session_id)},
    )


def purge_expired_adoption_facts(connection: Connection, *, now: datetime | None = None) -> int:
    cutoff = (now or datetime.now(UTC)).astimezone(UTC)
    connection.execute(
        text("DELETE FROM rafiq_fixture.adoption_completion_facts WHERE retention_expires_at <= :cutoff"),
        {"cutoff": cutoff},
    )
    res = connection.execute(
        text("DELETE FROM rafiq_fixture.adoption_facts WHERE retention_expires_at <= :cutoff"),
        {"cutoff": cutoff},
    )
    return res.rowcount or 0


def _iso_z(val: Any) -> str:
    if isinstance(val, str):
        dt = _parse_iso(val)
    else:
        dt = val
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _json_cast(connection: Connection, name: str) -> str:
    return f":{name}" if connection.dialect.name == "sqlite" else f"CAST(:{name} AS jsonb)"


def resolve_adoption_from_db(
    connection: Connection,
    request: AdoptionRequest,
    *,
    runner=None,
    now: datetime | None = None,
) -> dict:
    coverage_through = (now or datetime.now(UTC)).astimezone(UTC)
    purge_expired_adoption_facts(connection, now=coverage_through)

    fact_rows = connection.execute(text("""
        SELECT driver_key, signup_at, verified_at FROM rafiq_fixture.adoption_facts
        ORDER BY signup_at ASC, driver_key ASC
    """)).mappings().all()
    comp_rows = connection.execute(text("""
        SELECT session_id, driver_key, ended_at FROM rafiq_fixture.adoption_completion_facts
        ORDER BY ended_at ASC, session_id ASC
    """)).mappings().all()

    comps_by_driver: dict[str, list[dict]] = {}
    for row in comp_rows:
        comps_by_driver.setdefault(str(row["driver_key"]), []).append({
            "sessionId": str(row["session_id"]),
            "endedAt": _iso_z(row["ended_at"]),
        })

    facts = [
        {
            "driverKey": str(row["driver_key"]),
            "signupAt": _iso_z(row["signup_at"]),
            "verifiedAt": _iso_z(row["verified_at"]) if row["verified_at"] is not None else None,
            "completions": comps_by_driver.get(str(row["driver_key"]), []),
        }
        for row in fact_rows
    ]

    # Check anonymous published buckets for historical dates
    hist_rows = connection.execute(text("""
        SELECT bucket_granularity, bucket_from, bucket_through, active_drivers, completed_sessions
        FROM rafiq_fixture.adoption_published_buckets
        WHERE time_zone = :tz
        ORDER BY bucket_from ASC
    """), {"tz": request.timeZone}).mappings().all()

    earliest_days: list[date] = []
    for f in facts:
        earliest_days.append(_local_date(_parse_iso(f["signupAt"]), request.timeZone))
        for c in f["completions"]:
            earliest_days.append(_local_date(_parse_iso(c["endedAt"]), request.timeZone))
    for h in hist_rows:
        b_from = date.fromisoformat(str(h["bucket_from"]))
        earliest_days.append(b_from)
    earliest_day = min(earliest_days) if earliest_days else None

    resolved = resolve_adoption_dates(request, coverage_through, earliest_day=earliest_day)
    historical_buckets = []
    for h in hist_rows:
        if h["bucket_granularity"] == resolved.granularity:
            ad = h["active_drivers"] if isinstance(h["active_drivers"], dict) else json.loads(h["active_drivers"])
            cs = h["completed_sessions"] if isinstance(h["completed_sessions"], dict) else json.loads(h["completed_sessions"])
            historical_buckets.append({
                "from": str(h["bucket_from"]),
                "through": str(h["bucket_through"]),
                "activeDrivers": ad,
                "completedSessions": cs,
            })

    # Determine if requested range relies on historical buckets whose live source facts expired/were deleted
    live_earliest = min(
        (_local_date(_parse_iso(f["signupAt"]), request.timeZone) for f in facts),
        default=None,
    )
    if facts:
        for f in facts:
            for c in f["completions"]:
                d = _local_date(_parse_iso(c["endedAt"]), request.timeZone)
                if live_earliest is None or d < live_earliest:
                    live_earliest = d
    expired_detail = bool(
        resolved.from_day is not None
        and historical_buckets
        and (
            live_earliest is None
            or any(
                hb["through"] < live_earliest.isoformat()
                and not (hb["through"] < resolved.from_day.isoformat() or hb["from"] > resolved.through_day.isoformat())
                for hb in historical_buckets
            )
        )
    )

    prior_rows = connection.execute(text("""
        SELECT publication_revision, time_zone, range_from, range_through, result
        FROM rafiq_fixture.adoption_publication_revisions
        WHERE time_zone = :tz
        ORDER BY published_at DESC
        LIMIT 25
    """), {"tz": request.timeZone}).mappings().all()

    prior_publications = []
    for pr in prior_rows:
        res_obj = pr["result"] if isinstance(pr["result"], dict) else json.loads(pr["result"])
        cards = res_obj.get("cards", {})
        prior_publications.append({
            "publicationRevision": pr["publication_revision"],
            "timeZone": pr["time_zone"],
            "from": res_obj.get("from"),
            "through": res_obj.get("through"),
            "signups": cards.get("signups", {}).get("value"),
            "verified": cards.get("verified", {}).get("value"),
            "firstSession": cards.get("firstSession", {}).get("value"),
            "activeDrivers": cards.get("activeDrivers", {}).get("value"),
            "completedSessions": cards.get("completedSessions", {}).get("value"),
        })

    # Create leased M06 job record
    job_id = str(uuid4())
    input_rev = "sha256:" + hashlib.sha256(
        json.dumps({"facts": facts, "request": request.model_dump(by_alias=True, mode="json")}, sort_keys=True).encode()
    ).hexdigest()
    lease_expires = (coverage_through + timedelta(seconds=ADOPTION_LEASE_SECONDS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    lease = {
        "jobId": job_id,
        "leaseGeneration": 1,
        "leaseExpiresAt": lease_expires,
        "inputRevision": input_rev,
    }
    pub_rev = f"pub-{input_rev[7:19]}"

    req_cast = _json_cast(connection, "req")
    connection.execute(text(f"""
        INSERT INTO rafiq_fixture.adoption_jobs (id, request, status, generation, lease_until, input_revision)
        VALUES (:id, {req_cast}, 'running', 1, :lease_until, :input_rev)
    """), {
        "id": job_id,
        "req": json.dumps(request.model_dump(by_alias=True, mode="json")),
        "lease_until": coverage_through + timedelta(seconds=ADOPTION_LEASE_SECONDS),
        "input_rev": input_rev,
    })

    result = compute_adoption_with_r(
        request,
        facts,
        coverage_through=coverage_through,
        lease=lease,
        earliest_day=earliest_day,
        prior_publications=prior_publications,
        historical_buckets=historical_buckets,
        expired_detail=expired_detail,
        expired_reason="expired",
        publication_revision=pub_rev,
        runner=runner,
    )

    # Persist anonymous disclosure-checked buckets (without driver keys)
    ad_cast = _json_cast(connection, "ad")
    cs_cast = _json_cast(connection, "cs")
    for point in result["trend"]:
        connection.execute(text(f"""
            INSERT INTO rafiq_fixture.adoption_published_buckets
                (bucket_granularity, time_zone, bucket_from, bucket_through, active_drivers, completed_sessions, publication_revision, coverage_through)
            VALUES (:gran, :tz, :bfrom, :bthrough, {ad_cast}, {cs_cast}, :pub_rev, :cov)
            ON CONFLICT (bucket_granularity, time_zone, bucket_from, bucket_through) DO UPDATE SET
                active_drivers = excluded.active_drivers,
                completed_sessions = excluded.completed_sessions,
                publication_revision = excluded.publication_revision,
                coverage_through = excluded.coverage_through,
                published_at = clock_timestamp()
        """), {
            "gran": resolved.granularity,
            "tz": request.timeZone,
            "bfrom": point["from"],
            "bthrough": point["through"],
            "ad": json.dumps(point["activeDrivers"]),
            "cs": json.dumps(point["completedSessions"]),
            "pub_rev": pub_rev,
            "cov": coverage_through,
        })

    # Record publication revision if not identical to latest
    res_cast = _json_cast(connection, "res")
    connection.execute(text(f"""
        INSERT INTO rafiq_fixture.adoption_publication_revisions
            (publication_revision, time_zone, range_kind, range_from, range_through, coverage_through, result)
        VALUES (:pub_rev, :tz, :kind, :rfrom, :rthrough, :cov, {res_cast})
        ON CONFLICT (publication_revision) DO NOTHING
    """), {
        "pub_rev": pub_rev,
        "tz": request.timeZone,
        "kind": request.range.kind,
        "rfrom": resolved.from_day.isoformat() if resolved.from_day else None,
        "rthrough": resolved.through_day.isoformat() if resolved.through_day else None,
        "cov": coverage_through,
        "res": json.dumps(result),
    })

    connection.execute(text(f"""
        UPDATE rafiq_fixture.adoption_jobs
        SET status = 'ready', result = {res_cast}, lease_until = NULL, updated_at = clock_timestamp()
        WHERE id = :id AND generation = 1
    """), {"id": job_id, "res": json.dumps(result)})

    return result
