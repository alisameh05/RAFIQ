"""Durable report evidence jobs for the synthetic loopback MCP fixture."""

import argparse
from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from statistics import mean
from time import sleep, time
from typing import Annotated, Literal, NotRequired
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BeforeValidator, Field, TypeAdapter

from fixture.mcp_reads import (
    ELIGIBLE_SESSIONS, METRICS, Metric, Object, Ratio, ReadProblem, ReadTool, WireUuid, call_tool, validated_metrics,
)


AUTHOR = "reports:author"
DAY = 86400
LEASE_SECONDS = 10
MAX_ATTEMPTS = 3
TEMPLATES = {
    "session": {"version": "session-1", "kind": "session", "sectionIds": ["coverage", "incidents"]},
    "personalTrend": {"version": "personal-trend-1", "kind": "personalTrend", "sectionIds": ["trend"]},
}
Behavior = Annotated[str, Field(pattern=r"^[a-z][a-zA-Z0-9]{0,39}$")]
Identifier = Annotated[str, Field(min_length=1, max_length=128)]
Limitation = Annotated[str, Field(min_length=1, max_length=250)]


def iso_date(value):
    if not isinstance(value, str) or len(value) != 10 or value[4] != "-" or value[7] != "-":
        raise ValueError("Use an ISO calendar date")
    return date.fromisoformat(value)


CalendarDate = Annotated[date, BeforeValidator(iso_date)]


class RelativeRange(Object):
    kind: Literal["last7Days", "last30Days", "allHistory"]


class CustomRange(Object):
    kind: Literal["custom"]
    from_: Annotated[CalendarDate, Field(alias="from")]
    through: CalendarDate


class Scope(Object):
    range: RelativeRange | CustomRange
    timeZone: Annotated[str, Field(min_length=1, max_length=80)]
    behaviors: list[Behavior] = Field(max_length=30)
    sessionIds: NotRequired[Annotated[list[WireUuid], Field(min_length=2, max_length=4)]]


class SessionStart(Object):
    requestId: WireUuid
    kind: Literal["session"]
    sessionId: WireUuid


class TrendStart(Object):
    requestId: WireUuid
    kind: Literal["personalTrend"]
    scope: Scope


class JobId(Object):
    jobId: Identifier


class Status(JobId):
    state: Literal["queued", "processing", "ready", "blocked", "failed"]


class Template(Object):
    version: Annotated[str, Field(min_length=1, max_length=64)]
    kind: Literal["session", "personalTrend"]
    sectionIds: Annotated[list[Identifier], Field(min_length=1)]


class Evidence(Object):
    evidenceId: Identifier
    sessionId: WireUuid | None
    figure: Metric


class EvidenceResult(Object):
    evidence: list[Evidence]
    limitations: list[Limitation]


class Inputs(JobId, EvidenceResult):
    template: Template
    scopeSessionIds: list[WireUuid]


REPORT_TOOLS = {
    "start_report": ReadTool("Start a report for a selected session or personal trend.",
                             TypeAdapter(SessionStart | TrendStart), TypeAdapter(Status)),
    "get_report_status": ReadTool("Check the state of an authorized report job.",
                                  TypeAdapter(JobId), TypeAdapter(Status)),
    "get_report_inputs": ReadTool("Read the approved evidence for an authorized report job.",
                                  TypeAdapter(JobId), TypeAdapter(Inputs)),
}


@contextmanager
def transaction(database: Path, *, write=False):
    db = sqlite3.connect(database, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        with db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db
    finally:
        db.close()


def seed_reports(db, drivers):
    accounts_exist = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='report_accounts'"
    ).fetchone()
    db.execute("""CREATE TABLE IF NOT EXISTS report_accounts (
        driver TEXT PRIMARY KEY, active INTEGER NOT NULL CHECK (active IN (0, 1)))""")
    if not accounts_exist:
        db.executemany("INSERT INTO report_accounts VALUES (?, 1)", ((driver,) for driver in drivers))
    db.execute("""CREATE TABLE IF NOT EXISTS report_jobs (
        id TEXT PRIMARY KEY, driver TEXT NOT NULL, client TEXT NOT NULL, grant_id TEXT NOT NULL,
        request_id TEXT NOT NULL, request_body TEXT NOT NULL, plan TEXT NOT NULL,
        expires REAL NOT NULL, state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
        lease_until REAL, result TEXT,
        UNIQUE (driver, client, grant_id, request_id)
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS report_claim ON report_jobs (state, lease_until)")


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def revision(value):
    return sha256(canonical(value).encode()).hexdigest()


def eligible_sources(db, driver, now):
    return db.execute(ELIGIBLE_SESSIONS + " ORDER BY started_at, id", (driver, now)).fetchall()


def has_authority(db, authority):
    driver, client, grant_id = authority
    return db.execute("""SELECT 1 FROM grants JOIN report_accounts USING (driver)
                         WHERE driver=? AND client=? AND id=? AND scope=? AND active=1""",
                      (driver, client, grant_id, AUTHOR)).fetchone() is not None


def canonical_request(request):
    value = REPORT_TOOLS["start_report"].inputs.dump_python(request, by_alias=True, mode="json")
    if "scope" in value:
        scope = value["scope"]
        for field in ("behaviors", "sessionIds"):
            if field in scope:
                if len(scope[field]) != len(set(scope[field])):
                    raise ReadProblem("invalidInput")
                scope[field].sort()
    return canonical(value)


def trend_sources(rows, scope, now):
    try:
        zone = UTC if scope["timeZone"] == "UTC" else ZoneInfo(scope["timeZone"])
    except (ValueError, ZoneInfoNotFoundError):
        raise ReadProblem("invalidInput") from None
    end = datetime.fromtimestamp(now, zone).date()
    start = date.min
    bounds = scope["range"]
    kind = bounds["kind"]
    if kind == "custom":
        start, end = bounds["from_"], bounds["through"]
        if start > end:
            raise ReadProblem("invalidInput")
    elif kind != "allHistory":
        start = end - timedelta(days=6 if kind == "last7Days" else 29)
    selected = {str(identifier) for identifier in scope.get("sessionIds", ())}
    scoped = [row for row in rows if (not selected or row["id"] in selected)
              and start <= datetime.fromisoformat(row["started_at"]).astimezone(zone).date() <= end]
    if len(scoped) < 2 or (selected and selected != {row["id"] for row in scoped}):
        raise ReadProblem("resourceUnavailable")
    return scoped


def freeze_plan(rows, request, now):
    kind = request["kind"]
    if kind == "session":
        selected = [row for row in rows if row["id"] == str(request["sessionId"])]
        if not selected:
            raise ReadProblem("resourceUnavailable")
    else:
        selected = trend_sources(rows, request["scope"], now)
    sources = []
    for row in selected:
        payload = json.loads(row["payload"])
        sources.append({"id": row["id"], "revision": revision(dict(row)), "analysis": payload["rResult"]})
    plan = {"template": TEMPLATES[kind], "sources": sources}
    if kind == "personalTrend":
        ids = [source["id"] for source in sources]
        if request["scope"]["behaviors"] not in ([], ["drowsiness"]):
            raise ReadProblem("notReady")
        plan["trend"] = trend_fixture(ids)
    else:
        plan["trend"] = None
    plan["analysisRevision"] = revision([plan["trend"], *(source["analysis"] for source in sources)])
    return plan


def trend_fixture(ids):
    # The fixture covers the observed and lost sessions, with or without the paused one.
    path = Path(__file__).with_name("mcp_trend_results.json")
    for result in json.loads(path.read_text(encoding="utf-8")):
        if result["scopeSessionIds"] == ids:
            return result
    raise ReadProblem("notReady")


def eligible_job(db, job, authority, now, rows=None):
    if not job or job["expires"] <= now or not has_authority(db, authority):
        return False
    if rows is None:
        rows = eligible_sources(db, authority[0], now)
    ids = {row["id"] for row in rows}
    return all(source["id"] in ids for source in json.loads(job["plan"])["sources"])


def report_operation(db, now, authority, name, args):
    if not has_authority(db, authority):
        raise ReadProblem("resourceUnavailable")
    match = """SELECT * FROM report_jobs WHERE driver=? AND client=? AND grant_id=?"""
    if name == "start_report":
        body = canonical_request(args)
        request_id = str(args["requestId"])
        job = db.execute(match + " AND request_id=?", (*authority, request_id)).fetchone()
        rows = eligible_sources(db, authority[0], now)
        if job is None:
            plan = freeze_plan(rows, args, now)
            job_id = uuid4().hex
            db.execute("""INSERT INTO report_jobs
                          (id, driver, client, grant_id, request_id, request_body, plan, expires, state)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued')""",
                       (job_id, *authority, request_id, body, canonical(plan), now + 30 * DAY))
            return {"jobId": job_id, "state": "queued"}
        if not eligible_job(db, job, authority, now, rows):
            raise ReadProblem("resourceUnavailable")
        if job["request_body"] != body:
            raise ReadProblem("conflict")
    else:
        job = db.execute(match + " AND id=?", (*authority, args["jobId"])).fetchone()
        if not eligible_job(db, job, authority, now):
            raise ReadProblem("resourceUnavailable")
    if name == "get_report_inputs":
        if job["state"] != "ready":
            raise ReadProblem("notReady")
        return json.loads(job["result"])
    return {"jobId": job["id"], "state": job["state"]}


def call_report(db, now, authority, name, arguments):
    return call_tool(REPORT_TOOLS[name], arguments,
                     lambda args: report_operation(db, now, authority, name, args))


class TrendResult(EvidenceResult):
    scopeSessionIds: list[WireUuid]
    sourceCoverage: list[Ratio | None]
    analysisVersion: Literal["synthetic-trend-1"]


TREND_RESULT = TypeAdapter(TrendResult)


@dataclass(frozen=True)
class ReportLease:
    job_id: str
    generation: int
    plan: str


def claim_report(database: Path, clock: Callable[[], float] = time):
    with transaction(database, write=True) as db:
        now = clock()
        while job := db.execute("""SELECT * FROM report_jobs
                                   WHERE state='queued' OR (state='processing' AND lease_until<=?)
                                   ORDER BY rowid LIMIT 1""", (now,)).fetchone():
            authority = (job["driver"], job["client"], job["grant_id"])
            if not eligible_job(db, job, authority, now):
                db.execute("UPDATE report_jobs SET state='blocked', lease_until=NULL WHERE id=?", (job["id"],))
            elif job["generation"] >= MAX_ATTEMPTS:
                db.execute("UPDATE report_jobs SET state='failed', lease_until=NULL WHERE id=?", (job["id"],))
            else:
                generation = job["generation"] + 1
                db.execute("""UPDATE report_jobs SET state='processing', generation=?, lease_until=? WHERE id=?""",
                           (generation, now + LEASE_SECONDS, job["id"]))
                return ReportLease(job["id"], generation, job["plan"])
    return None


def build_inputs(lease: ReportLease):
    plan = json.loads(lease.plan)
    sources = plan["sources"]
    ids = [source["id"] for source in sources]
    trend = plan["trend"]
    if plan["analysisRevision"] != revision([trend, *(source["analysis"] for source in sources)]):
        raise ValueError("Analysis revision mismatch")
    if trend is None:
        metrics = validated_metrics(sources[0]["analysis"], ids[0])
        evidence = [{"sessionId": ids[0], "figure": figure} for figure in metrics]
        limitations = ["This report describes one controlled session."]
        if len(metrics) < len(METRICS):
            limitations.append("Figures with insufficient observable data are unavailable.")
    else:
        validated = TREND_RESULT.dump_python(TREND_RESULT.validate_python(trend), mode="json")
        if validated["scopeSessionIds"] != ids:
            raise ValueError("Trend source mismatch")
        evidence = validated["evidence"]
        limitations = validated["limitations"]
        if len(evidence) != 1:
            raise ValueError("The synthetic trend requires one aggregate")
        source_coverage = []
        for source in sources:
            figures = {figure["metricCode"]: figure["value"]
                       for figure in validated_metrics(source["analysis"], source["id"])}
            source_coverage.append(figures.get("usableCoverage"))
        if source_coverage != validated["sourceCoverage"]:
            raise ValueError("Trend contributors do not match the approved analysis")
        coverage = [value for value in source_coverage if value is not None]
        if len(coverage) < 2 or evidence[0]["sessionId"] is not None or evidence[0]["figure"] != {
            "metricCode": "usableCoverage", "unit": "ratio", "method": "meanSessionCoverage",
            "value": mean(coverage),
        }:
            raise ValueError("Trend metric does not match the approved aggregate")
    for item in evidence:
        item["evidenceId"] = revision([lease.job_id, item["sessionId"], item["figure"]["metricCode"]])
    output = {"jobId": lease.job_id, "template": plan["template"],
              "scopeSessionIds": ids, "evidence": evidence, "limitations": limitations}
    adapter = REPORT_TOOLS["get_report_inputs"].output
    return canonical(adapter.dump_python(adapter.validate_python(output), mode="json"))


def complete_report(database: Path, lease: ReportLease, clock: Callable[[], float] = time):
    try:
        result = build_inputs(lease)
    except (KeyError, TypeError, ValueError):
        result = None
    with transaction(database, write=True) as db:
        now = clock()
        job = db.execute("""SELECT * FROM report_jobs WHERE id=? AND state='processing'
                            AND generation=? AND lease_until>?""",
                         (lease.job_id, lease.generation, now)).fetchone()
        if not job or lease.plan != job["plan"]:
            return False
        authority = (job["driver"], job["client"], job["grant_id"])
        if not eligible_job(db, job, authority, now):
            state, result = "blocked", None
        else:
            state = "ready" if result is not None else "failed"
        db.execute("UPDATE report_jobs SET state=?, result=?, lease_until=NULL WHERE id=?",
                   (state, result, lease.job_id))
        return state == "ready"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--once", action="store_true", help="Process at most one available job and exit")
    args = parser.parse_args()
    if not args.database.is_file():
        parser.error("Start the loopback MCP service with this database first")
    while True:
        lease = claim_report(args.database)
        if lease:
            complete_report(args.database, lease)
        if args.once:
            return
        if not lease:
            sleep(0.25)


if __name__ == "__main__":
    main()
