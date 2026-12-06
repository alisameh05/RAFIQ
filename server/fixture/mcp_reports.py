"""Durable report evidence jobs for the synthetic loopback MCP fixture."""

import argparse
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
import json
from logging import getLogger
from pathlib import Path
from statistics import mean
from time import monotonic, sleep, time
from typing import Annotated, Literal, NotRequired
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BeforeValidator, Field, TypeAdapter, ValidationError

from fixture.mcp_report_content import complete_benchmark
from fixture.mcp_report_drafts import (
    MAX_REVISION_ERRORS, Draft, FieldError, authoring_options, checked_snapshot, timestamp, validate_draft,
)
from fixture.mcp_reads import (
    ELIGIBLE_SESSIONS, METRICS, Metric, Object, Ratio, ReadProblem, ReadTool, WireUuid, call_tool, validated_metrics,
)
from fixture.mcp_recovery import recovery_state, transaction


AUTHOR = "reports:author"
DAY = 86400
REPORT_RETENTION = 30 * DAY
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
    state: Literal["queued", "processing", "ready", "revisionRequired", "blocked", "failed"]


class Template(Object):
    version: Annotated[str, Field(min_length=1, max_length=64)]
    kind: Literal["session", "personalTrend"]
    sectionIds: Annotated[list[Identifier], Field(min_length=1)]


class Evidence(Object):
    evidenceId: Identifier
    sessionId: WireUuid | None
    figure: Metric
    denominatorMs: NotRequired[Annotated[int, Field(gt=0)]]


class EvidenceResult(Object):
    evidence: list[Evidence]
    limitations: list[Limitation]


class Inputs(JobId, EvidenceResult):
    template: Template
    scopeSessionIds: list[WireUuid]


class ClaimOption(Object):
    evidenceId: Identifier
    sectionId: Identifier
    claim: str


class AuthorInputs(Inputs):
    inputVersion: str
    draftVersion: str
    sectionVersions: dict[str, str]
    allowedTitles: list[str]
    claimOptions: list[ClaimOption]


class Accepted(Object):
    job: Status
    outcome: Literal["accepted"]


class RevisionRequired(Object):
    job: Status
    outcome: Literal["revisionRequired"]
    errors: Annotated[list[FieldError], Field(min_length=1, max_length=MAX_REVISION_ERRORS)]


REPORT_TOOLS = {
    "start_report": ReadTool("Start a report for a selected session or personal trend.",
                             TypeAdapter(SessionStart | TrendStart), TypeAdapter(Status)),
    "get_report_status": ReadTool("Check the state of an authorized report job.",
                                  TypeAdapter(JobId), TypeAdapter(Status)),
    "get_report_inputs": ReadTool("Read the approved evidence for an authorized report job.",
                                  TypeAdapter(JobId), TypeAdapter(AuthorInputs)),
    "submit_report_draft": ReadTool("Submit approved claims with their cited evidence. Join claims in evidence order.",
                                    TypeAdapter(Draft), TypeAdapter(Accepted | RevisionRequired)),
}
WRITE_TOOLS = {"start_report", "submit_report_draft"}
FROZEN_INPUTS = TypeAdapter(Inputs)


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
    if "created_at" not in {column["name"] for column in db.execute("PRAGMA table_info(report_jobs)")}:
        db.execute("ALTER TABLE report_jobs ADD COLUMN created_at REAL")
        db.execute("ALTER TABLE report_jobs ADD COLUMN updated_at REAL")
        db.execute("UPDATE report_jobs SET created_at=expires-?, updated_at=expires-?",
                   (REPORT_RETENTION, REPORT_RETENTION))
    if "terminal_reason" not in {column["name"] for column in db.execute("PRAGMA table_info(report_jobs)")}:
        db.execute("ALTER TABLE report_jobs ADD COLUMN terminal_reason TEXT")
    db.execute("CREATE INDEX IF NOT EXISTS report_owner_order ON report_jobs (driver, created_at DESC, id DESC)")
    db.execute("""CREATE TABLE IF NOT EXISTS report_submissions (
        job_id TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, errors TEXT, draft TEXT,
        PRIMARY KEY (job_id, id)
    )""")
    db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS accepted_report_draft ON report_submissions (job_id)
                  WHERE draft IS NOT NULL""")
    db.execute("""CREATE TABLE IF NOT EXISTS report_snapshots (
        job_id TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, expires REAL NOT NULL,
        snapshot TEXT NOT NULL, fingerprint TEXT NOT NULL
    )""")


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


def active_driver(db, driver):
    return db.execute("SELECT 1 FROM report_accounts WHERE driver=? AND active=1", (driver,)).fetchone() is not None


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
    plan["displayScope"] = display_scope(selected, request)
    if kind == "personalTrend":
        ids = [source["id"] for source in sources]
        if request["scope"]["behaviors"] not in ([], ["drowsiness"]):
            raise ReadProblem("notReady")
        plan["trend"] = trend_fixture(ids)
        benchmark = Path(__file__).with_name("mcp_synthetic_benchmark.json")
        try:
            plan["benchmark"] = json.loads(benchmark.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ReadProblem("notReady") from None
        if not complete_benchmark(plan["benchmark"]):
            raise ReadProblem("notReady")
    else:
        plan["trend"] = None
    plan["analysisRevision"] = revision([plan["trend"], *(source["analysis"] for source in sources)])
    return plan


def display_scope(rows, request):
    zone_name = request["scope"]["timeZone"] if request["kind"] == "personalTrend" else "UTC"
    zone = UTC if zone_name == "UTC" else ZoneInfo(zone_name)
    dates = [datetime.fromisoformat(row["started_at"]).astimezone(zone).date().isoformat() for row in rows]
    return {"from": min(dates), "through": max(dates), "timeZone": zone_name}


def trend_fixture(ids):
    # The fixture covers the observed and lost sessions, with or without the paused one.
    path = Path(__file__).with_name("mcp_trend_results.json")
    for result in json.loads(path.read_text(encoding="utf-8")):
        if result["scopeSessionIds"] == ids:
            return result
    raise ReadProblem("notReady")


def eligible_job(db, job, authority, now, rows=None):
    if not job or job["terminal_reason"] or job["expires"] <= now or not has_authority(db, authority):
        return False
    if rows is None:
        rows = eligible_sources(db, authority[0], now)
    return eligible_plan(json.loads(job["plan"]), rows)


def eligible_plan(plan, rows):
    eligible_ids = {row["id"] for row in rows}
    return all(source["id"] in eligible_ids for source in plan["sources"])


def report_deadline(job, report_expiry):
    return min(job["expires"], report_expiry) if report_expiry is not None else job["expires"]


def report_loss(db, job, sources, now, report_expiry=None):
    if report_deadline(job, report_expiry) <= now:
        return "expired", "expired"
    if job["terminal_reason"]:
        return job["state"], job["terminal_reason"]
    if not eligible_plan(json.loads(job["plan"]), sources):
        return ("withdrawn" if report_expiry is not None else "blocked"), "sourceUnavailable"
    if report_expiry is None and not has_authority(db, (job["driver"], job["client"], job["grant_id"])):
        return "blocked", "revoked"
    return None


def invalidate_report(db, job, loss, now):
    state, reason = loss
    job_id = job["id"]
    kind = json.loads(job["plan"])["template"]["kind"]
    db.execute("""UPDATE report_jobs SET state=?, terminal_reason=?, lease_until=NULL, result=NULL,
                  plan=?, request_body='', updated_at=? WHERE id=? AND terminal_reason IS NULL""",
               (state, reason, canonical({"template": {"kind": kind}}), now, job_id))
    db.execute("DELETE FROM report_submissions WHERE job_id=?", (job_id,))
    # Keep the opaque report identifier so only its eligible owner can resolve the terminal state.
    db.execute("UPDATE report_snapshots SET snapshot='', fingerprint='' WHERE job_id=?", (job_id,))


def revoke_report_jobs(db, driver, grant_id, now):
    jobs = db.execute("""SELECT j.* FROM report_jobs j WHERE j.driver=? AND j.grant_id=?
                          AND j.terminal_reason IS NULL
                          AND NOT EXISTS (SELECT 1 FROM report_snapshots s WHERE s.job_id=j.id)""",
                      (driver, grant_id)).fetchall()
    sources = eligible_sources(db, driver, now)
    for job in jobs:
        invalidate_report(db, job, report_loss(db, job, sources, now), now)


def cleanup_reports(db, now):
    jobs = db.execute("""SELECT j.*, s.expires AS report_expiry FROM report_jobs j
                         LEFT JOIN report_snapshots s ON s.job_id=j.id
                         WHERE j.terminal_reason IS NULL ORDER BY j.driver""").fetchall()
    driver = None
    for job in jobs:
        if job["driver"] != driver:
            driver = job["driver"]
            sources = eligible_sources(db, driver, now)
        loss = report_loss(db, job, sources, now, job["report_expiry"])
        if loss:
            invalidate_report(db, job, loss, now)
    expired = db.execute("""SELECT j.id FROM report_jobs j LEFT JOIN report_snapshots s ON s.job_id=j.id
                            WHERE j.terminal_reason IS NOT NULL
                            AND MIN(j.expires, COALESCE(s.expires, j.expires), j.updated_at)<=?""",
                         (now - REPORT_RETENTION,)).fetchall()
    # Delete the private status receipt along with its opaque snapshot reference.
    db.executemany("DELETE FROM report_snapshots WHERE job_id=?", expired)
    db.executemany("DELETE FROM report_jobs WHERE id=?", expired)


def job_status(job):
    state = {"publicationQueued": "processing", "publishing": "processing"}.get(job["state"], job["state"])
    return {"jobId": job["id"], "state": state}


def report_operation(db, clock, authority, name, args):
    now = clock()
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
            frozen = canonical(plan)
            now = clock()
            if not eligible_plan(plan, eligible_sources(db, authority[0], now)):
                raise ReadProblem("resourceUnavailable")
            job_id = uuid4().hex
            db.execute("""INSERT INTO report_jobs
                          (id, driver, client, grant_id, request_id, request_body, plan, expires, state,
                           created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)""",
                       (job_id, *authority, request_id, body, frozen, now + REPORT_RETENTION, now, now))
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
        if job["result"] is None or job["state"] in {"blocked", "failed"}:
            raise ReadProblem("notReady")
        inputs = json.loads(job["result"])
        result = inputs | authoring_options(inputs)
        if not eligible_job(db, job, authority, clock()):
            raise ReadProblem("resourceUnavailable")
        return result
    if name == "submit_report_draft":
        return submit_draft(db, job, authority, clock, args)
    return job_status(job)


def submit_draft(db, job, authority, clock, args):
    job_id = job["id"]
    status = job_status(job)
    try:
        submission_id = str(DRAFT_ID.validate_python(args.get("submissionId")))
        fingerprint = revision(args | {"submissionId": submission_id})
    except (ValidationError, ValueError):
        raise ReadProblem("invalidInput") from None
    earlier = db.execute("SELECT * FROM report_submissions WHERE job_id=? AND id=?",
                         (job_id, submission_id)).fetchone()
    if earlier:
        if not eligible_job(db, job, authority, clock()):
            raise ReadProblem("resourceUnavailable")
        if earlier["fingerprint"] != fingerprint:
            raise ReadProblem("conflict")
        if earlier["errors"]:
            return {"job": status, "outcome": "revisionRequired", "errors": json.loads(earlier["errors"])}
        return {"job": status, "outcome": "accepted"}
    if job["result"] is None or job["state"] in {"blocked", "failed"}:
        raise ReadProblem("notReady")
    if db.execute("SELECT 1 FROM report_submissions WHERE job_id=? AND draft IS NOT NULL", (job_id,)).fetchone():
        raise ReadProblem("conflict")
    draft, errors = validate_draft(args, json.loads(job["result"]))
    now = clock()
    if not eligible_job(db, job, authority, now):
        raise ReadProblem("resourceUnavailable")
    state = "revisionRequired" if errors else "publicationQueued"
    db.execute("INSERT INTO report_submissions VALUES (?, ?, ?, ?, ?)",
               (job_id, submission_id, fingerprint, canonical(errors) if errors else None,
                canonical(draft) if draft else None))
    db.execute("UPDATE report_jobs SET state=?, generation=0, updated_at=? WHERE id=?", (state, now, job_id))
    status["state"] = "revisionRequired" if errors else "processing"
    if errors:
        return {"job": status, "outcome": "revisionRequired", "errors": errors}
    return {"job": status, "outcome": "accepted"}


DRAFT_ID = TypeAdapter(WireUuid)
DRAFT_ARGUMENTS = TypeAdapter(dict[str, object])


def call_report(db, clock, authority, name, arguments):
    tool = REPORT_TOOLS[name]
    if name == "submit_report_draft":
        # Locate the owned job before returning bounded draft-field feedback.
        tool = ReadTool(tool.description, DRAFT_ARGUMENTS, tool.output)
        if not isinstance(arguments, dict) or not isinstance(arguments.get("jobId"), str):
            return call_tool(tool, None, lambda _: None)
    return call_tool(tool, arguments,
                     lambda args: report_operation(db, clock, authority, name, args))


class TrendResult(EvidenceResult):
    scopeSessionIds: list[WireUuid]
    sourceCoverage: list[Ratio | None]
    analysisVersion: Literal["synthetic-trend-1"]


TREND_RESULT = TypeAdapter(TrendResult)


@dataclass(frozen=True)
class ReportLease:
    job_id: str
    generation: int
    epoch: int
    plan: str
    draft: str | None = None
    inputs: str | None = None


def claim_report(database: Path, clock: Callable[[], float] = time):
    with transaction(database, write=True, worker=True) as db:
        if db is None:
            return None
        epoch = recovery_state(db)["epoch"]
        now = clock()
        while job := db.execute("""SELECT report_jobs.*, report_submissions.draft FROM report_jobs
                                   LEFT JOIN report_submissions ON job_id=report_jobs.id AND draft IS NOT NULL
                                   WHERE state IN ('queued', 'publicationQueued')
                                      OR (state IN ('processing', 'publishing') AND lease_until<=?)
                                   ORDER BY report_jobs.rowid LIMIT 1""", (now,)).fetchone():
            sources = eligible_sources(db, job["driver"], now)
            loss = report_loss(db, job, sources, now)
            if loss:
                invalidate_report(db, job, loss, now)
            elif job["generation"] >= MAX_ATTEMPTS:
                db.execute("UPDATE report_jobs SET state='failed', lease_until=NULL, updated_at=? WHERE id=?",
                           (now, job["id"]))
            else:
                generation = job["generation"] + 1
                publishing = job["state"] in {"publicationQueued", "publishing"}
                state = "publishing" if publishing else "processing"
                db.execute("""UPDATE report_jobs SET state=?, generation=?, lease_until=?, updated_at=? WHERE id=?""",
                           (state, generation, now + LEASE_SECONDS, now, job["id"]))
                return ReportLease(job["id"], generation, epoch, job["plan"],
                                   job["draft"] if publishing else None, job["result"] if publishing else None)
    return None


def build_inputs(lease: ReportLease):
    plan = json.loads(lease.plan)
    sources = plan["sources"]
    ids = [source["id"] for source in sources]
    trend = plan["trend"]
    if plan["analysisRevision"] != revision([trend, *(source["analysis"] for source in sources)]):
        raise ValueError("Analysis revision mismatch")
    if trend is None:
        analysis = sources[0]["analysis"]
        metrics = validated_metrics(analysis, ids[0])
        evidence = [{"sessionId": ids[0], "figure": figure} for figure in metrics]
        for item in evidence:
            if item["figure"]["metricCode"] == "usableCoverage" and "coverageDenominatorMs" in analysis:
                item["denominatorMs"] = int(analysis["coverageDenominatorMs"])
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
    adapter = FROZEN_INPUTS
    return canonical(adapter.dump_python(adapter.validate_python(output), mode="json"))


def complete_report(database: Path, lease: ReportLease, clock: Callable[[], float] = time):
    publishing = lease.inputs is not None
    snapshot = None
    try:
        result = build_inputs(lease)
        if publishing:
            if result != lease.inputs:
                raise ValueError("Prepared inputs differ from the checked evidence")
            snapshot = checked_snapshot(json.loads(lease.draft), json.loads(result), json.loads(lease.plan))
    except (KeyError, TypeError, ValueError):
        result = None
    with transaction(database, write=True, worker=True) as db:
        if db is None or recovery_state(db)["epoch"] != lease.epoch:
            return False
        now = clock()
        expected_state = "publishing" if publishing else "processing"
        job = db.execute("""SELECT * FROM report_jobs WHERE id=? AND state=?
                            AND generation=? AND lease_until>?""",
                         (lease.job_id, expected_state, lease.generation, now)).fetchone()
        if not job or lease.plan != job["plan"]:
            return False
        rows = eligible_sources(db, job["driver"], now)
        loss = report_loss(db, job, rows, now)
        if loss:
            invalidate_report(db, job, loss, now)
            return False
        state = "ready" if result is not None else "failed"
        if snapshot is not None and state == "ready":
            accepted = db.execute("SELECT draft FROM report_submissions WHERE job_id=? AND draft IS NOT NULL",
                                  (job["id"],)).fetchone()
            if not accepted or accepted["draft"] != lease.draft or job["result"] != lease.inputs:
                return False
            report_id = str(uuid4())
            source_ids = [source["sessionId"] for source in snapshot["sources"]]
            if snapshot["scope"] is None:
                # Older plans froze source revisions without a display period.
                source_rows = [row for row in rows if row["id"] in source_ids]
                revisions = {source["sessionId"]: source["inputRevision"] for source in snapshot["sources"]}
                if all(revision(dict(row)) == revisions[row["id"]] for row in source_rows):
                    snapshot["scope"] = display_scope(source_rows, json.loads(job["request_body"]))
            placeholders = ",".join("?" for _ in source_ids)
            source_expiry = db.execute(f"SELECT MIN(expires) FROM driving_sessions WHERE id IN ({placeholders})",
                                       source_ids).fetchone()[0]
            report_expiry = report_deadline(job, source_expiry)
            now = clock()
            if now >= job["lease_until"]:
                return False
            if now >= report_expiry:
                loss = report_loss(db, job, eligible_sources(db, job["driver"], now), now)
                invalidate_report(db, job, loss, now)
                return False
            snapshot |= {"reportId": report_id, "createdAt": timestamp(job["created_at"]),
                         "expiresAt": timestamp(report_expiry)}
            db.execute("INSERT INTO report_snapshots VALUES (?, ?, ?, ?, ?)",
                       (job["id"], report_id, report_expiry, canonical(snapshot), revision(snapshot)))
        db.execute("UPDATE report_jobs SET state=?, result=?, lease_until=NULL, updated_at=? WHERE id=?",
                   (state, result, now, lease.job_id))
        return state == "ready"


def main():
    from fixture.mcp_recovery_operator import purge
    from fixture.mcp_report_exports import process_export

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--once", action="store_true", help="Process at most one available job and exit")
    args = parser.parse_args()
    if not args.database.is_file():
        parser.error("Start the loopback MCP service with this database first")
    next_cleanup = monotonic()
    while True:
        if monotonic() >= next_cleanup:
            try:
                purge(args.database)
            except OSError as error:
                getLogger(__name__).warning("Backup purge will retry (%s)", type(error).__name__)
            next_cleanup = monotonic() + 30
        lease = claim_report(args.database)
        if lease:
            complete_report(args.database, lease)
        exported = process_export(args.database) if not (args.once and lease) else False
        if args.once:
            return
        if not lease and not exported:
            sleep(0.25)


if __name__ == "__main__":
    main()
