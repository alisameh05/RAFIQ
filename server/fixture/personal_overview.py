
"""Resolve an owner-scoped overview against eligible, validated session results."""

from dataclasses import dataclass
from datetime import date, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator, model_validator
from sqlalchemy import text

from fixture.analytics_jobs import BEHAVIORS, RESULT_VERSION, authority_revision, canonical
from fixture.analytics_jobs import is_supported_versions, revision_for, scoped_response
from fixture.data_lifecycle import session_eligibility

# Version 3 adds local time-of-day buckets. Its new revision recomputes cached
# version 2 overviews, which also lacked confidence distributions.
METHOD = "personal-overview-v3"
PATH = "/api/v1/analysis/personal-overview"
MAX_PERIOD_DAYS = 3660
Behavior = Literal["drowsiness", "distraction", "phoneUse", "eating", "drinking"]


class PresetRange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["last7Days", "last30Days", "allHistory"]


class CustomRange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["custom"]
    from_day: date = Field(alias="from")
    through: date

    @field_validator("from_day", "through", mode="before")
    @classmethod
    def date_only(cls, value):
        if not isinstance(value, str) or len(value) != 10 or date.fromisoformat(value).isoformat() != value:
            raise ValueError("Enter a calendar date")
        return value

    @model_validator(mode="after")
    def check_bounds(self):
        if not 0 <= (self.through - self.from_day).days < MAX_PERIOD_DAYS:
            raise ValueError("Choose an inclusive date range of up to 3,660 days")
        return self


class OverviewScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    timeZone: str = Field(min_length=1, max_length=80)
    range: Annotated[PresetRange | CustomRange, Field(discriminator="kind")] = PresetRange(kind="last30Days")
    behaviors: list[Behavior] = Field(default_factory=list, max_length=len(BEHAVIORS))
    sessionIds: list[UUID] = Field(default_factory=list, max_length=4)

    @field_validator("timeZone")
    @classmethod
    def iana_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("Use a recognized IANA time zone") from None
        return value

    @model_validator(mode="after")
    def check_selection(self):
        if len(self.sessionIds) == 1 or len(set(self.sessionIds)) != len(self.sessionIds):
            raise ValueError("Choose two to four distinct sessions or use all eligible sessions")
        if len(set(self.behaviors)) != len(self.behaviors):
            raise ValueError("Choose distinct behaviors")
        return self


class OverviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scope: OverviewScope
    retryFailed: StrictBool = False


@dataclass(frozen=True)
class Period:
    zone: ZoneInfo
    from_day: date | None
    through: date | None

    def local_date(self, value: datetime) -> date:
        return value.astimezone(self.zone).date()

    def includes(self, day: date) -> bool:
        return self.from_day is not None and self.from_day <= day <= self.through

    @property
    def grouping(self) -> str:
        return "week" if self.from_day and (self.through - self.from_day).days >= 30 else "day"

    @property
    def buckets(self) -> list[tuple[str, str]]:
        if self.from_day is None:
            return []
        start = self.from_day
        buckets = []
        while True:
            until_monday = 6 - start.weekday() if self.grouping == "week" else 0
            end = start + timedelta(days=min(until_monday, (self.through - start).days))
            buckets.append((start.isoformat(), end.isoformat()))
            if end == self.through:
                return buckets
            start = end + timedelta(days=1)


def resolve_period(scope: OverviewScope, now: datetime, starts: list[datetime]) -> Period:
    zone = ZoneInfo(scope.timeZone)
    today = now.astimezone(zone).date()
    if isinstance(scope.range, CustomRange):
        return Period(zone, scope.range.from_day, scope.range.through)
    if scope.range.kind == "allHistory":
        return Period(zone, min((value.astimezone(zone).date() for value in starts), default=None),
                      today if starts else None)
    days_back = 6 if scope.range.kind == "last7Days" else 29
    return Period(zone, today - timedelta(days=days_back), today)


def preceding_period(scope: OverviewScope, current: Period) -> Period | None:
    if scope.range.kind == "allHistory" or current.from_day is None or current.through is None:
        return None
    length = (current.through - current.from_day).days + 1
    if current.from_day.toordinal() <= length:
        return None
    return Period(current.zone, current.from_day - timedelta(days=length),
                  current.from_day - timedelta(days=1))


def candidate_sessions(connection, owner, authority):
    return connection.execute(text(f"""
        SELECT s.id AS session_id, s.started_at, s.state AS session_state, s.versions,
               job.id, job.input_revision, job.state, job.reason, job.result, job.updated_at
        FROM rafiq_fixture.sessions s
        LEFT JOIN LATERAL (
            SELECT id, input_revision, state, reason, result, updated_at
            FROM rafiq_fixture.session_analysis_jobs
            WHERE driver_id = s.driver_id AND session_id = s.id AND authority_revision = :authority
              AND source_finalization = s.finalization_fingerprint
            ORDER BY (state = 'ready') DESC, updated_at DESC, id DESC LIMIT 1
        ) job ON s.state = 'ended'
        WHERE s.driver_id = :owner AND s.state IN ('ended', 'syncing') AND {session_eligibility("s")}
        ORDER BY s.started_at DESC, s.id DESC
    """), {"owner": owner, "authority": authority}).mappings().all()


def candidate_state(row):
    if row["session_state"] == "syncing" or row["state"] in ("queued", "processing"):
        return "syncing"
    if row["state"] == "ready" and is_supported_versions(row["versions"]):
        result = scoped_response(row, {"id": row["session_id"], "versions": row["versions"]})["result"]
        if result and result["provenance"]["analysisVersion"] == RESULT_VERSION:
            return "ready"
    return "unavailable"


def overview(connection, owner, scope: OverviewScope, *, retry_failed=False):
    authority = authority_revision(connection)
    candidates = candidate_sessions(connection, owner, authority)
    now = connection.execute(text("SELECT statement_timestamp()")).scalar_one()
    period = resolve_period(scope, now, [row["started_at"] for row in candidates])
    behaviors = [code for code in BEHAVIORS if not scope.behaviors or code in scope.behaviors]
    session_ids = set(scope.sessionIds)
    prior_period = preceding_period(scope, period)
    scoped, sources, prior_sources, options = [], [], [], []
    for row in candidates:
        day = period.local_date(row["started_at"])
        status = candidate_state(row)
        option = {"sessionId": str(row["session_id"]), "startedAt": row["started_at"].isoformat(),
                  "localDate": day.isoformat(), "status": status, "versions": row["versions"],
                  "inputRevision": row["input_revision"] if status == "ready" else None}
        options.append(option)
        if session_ids and row["session_id"] not in session_ids:
            continue
        if period.includes(day):
            scoped.append(option)
            window_sources = sources
        elif prior_period is not None and prior_period.includes(day):
            window_sources = prior_sources
        else:
            continue
        if status == "ready":
            window_sources.append({"jobId": str(row["id"]), "sessionId": str(row["session_id"]),
                                   "inputRevision": row["input_revision"], "localDate": day.isoformat()})

    result_scope = {"range": scope.range.model_dump(by_alias=True, mode="json"),
                    "timeZone": scope.timeZone, "behaviors": behaviors,
                    "sessionIds": sorted(map(str, session_ids))}
    counts = {status: sum(row["status"] == status for row in scoped)
              for status in ("ready", "syncing", "unavailable")}
    invalid = sorted(set(result_scope["sessionIds"]) - {source["sessionId"] for source in sources})
    contributors = sources + prior_sources if not invalid else sources
    snapshot = {"scope": result_scope, "periodFrom": period.from_day.isoformat() if period.from_day else None,
                "periodThrough": period.through.isoformat() if period.through else None,
                "grouping": period.grouping, "options": options, "counts": counts,
                "today": period.local_date(now).isoformat(),
                "invalidSessionIds": invalid,
                "sourceIds": [source["sessionId"] for source in contributors],
                "sourceRevision": revision_for(canonical(contributors))}
    if invalid or not contributors:
        return {**snapshot, "state": "unavailable" if invalid else "empty"}

    prior = ({"from": prior_period.from_day.isoformat(), "through": prior_period.through.isoformat()}
             if prior_period else None)
    r_scope = {"buckets": period.buckets, "behaviors": behaviors, "compare": bool(session_ids), "prior": prior,
               "timeZone": scope.timeZone}
    revision = revision_for(canonical({"method": METHOD, "scope": result_scope, "rScope": r_scope,
                                       "sources": contributors, "authority": authority}))
    job = connection.execute(text("""
        SELECT id, state, result FROM rafiq_fixture.overview_jobs
        WHERE driver_id = :owner AND input_revision = :revision
    """), {"owner": owner, "revision": revision}).mappings().one_or_none()
    if job is None:
        job_id = uuid4()
        connection.execute(text("""
            INSERT INTO rafiq_fixture.overview_jobs (id, driver_id, input_revision, scope)
            VALUES (:id, :owner, :revision, CAST(:scope AS jsonb))
        """), {"id": job_id, "owner": owner, "revision": revision, "scope": canonical(r_scope)})
        connection.execute(text("""
            INSERT INTO rafiq_fixture.overview_sources (overview_id, driver_id, source_id, position, local_day)
            VALUES (:id, :owner, :source, :position, :day)
        """), [{"id": job_id, "owner": owner, "source": UUID(source["jobId"]), "position": position,
                "day": date.fromisoformat(source["localDate"])} for position, source in enumerate(contributors)])
        return {**snapshot, "state": "pending", "jobId": str(job_id)}
    if job["state"] == "ready":
        result = job["result"]
        if (result.get("provenance", {}).get("inputRevision") == revision
                and result["provenance"].get("methodVersion") == METHOD):
            return {**snapshot, "state": "ready", "result": result}
        return {**snapshot, "state": "failed"}
    if job["state"] == "failed":
        if not retry_failed:
            return {**snapshot, "state": "failed"}
        connection.execute(text("""
            UPDATE rafiq_fixture.overview_jobs SET state = 'queued', attempts = 0, updated_at = clock_timestamp()
            WHERE id = :id AND driver_id = :owner AND state = 'failed'
        """), {"id": job["id"], "owner": owner})
    return {**snapshot, "state": "pending", "jobId": str(job["id"])}
