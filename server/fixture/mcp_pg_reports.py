"""PostgreSQL-backed REP-02/REP-04 report jobs, drafts, and owner-only D17/D18 projections."""

from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
import json
from statistics import mean
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.benchmark_publication import report_benchmark
from fixture.data_lifecycle import session_eligibility
from fixture.mcp_pg_reads import (
    CANONICAL_BEHAVIORS, METRICS, ReadProblem, ReadTool, call_tool, extract_session_metrics, page, _validated_result,
)
from fixture.mcp_report_content import complete_benchmark
from fixture.mcp_report_drafts import authoring_options, checked_snapshot, validate_draft
from fixture.mcp_reports import (
    DRAFT_ARGUMENTS, DRAFT_ID, FROZEN_INPUTS, REPORT_RETENTION, REPORT_TOOLS, TEMPLATES, TREND_RESULT,
    AUTHOR, canonical, canonical_request, revision,
)


def _iso_utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat()


def _has_authority(connection: Connection, authority: tuple[UUID, str, UUID]) -> bool:
    owner, client_id, grant_id = authority
    return bool(connection.execute(text("""
        SELECT EXISTS (
            SELECT 1 FROM rafiq_fixture.mcp_grants AS g
            WHERE g.driver_id = :owner
              AND g.client_id = :client_id
              AND g.id = :grant_id
              AND g.scope = :scope
              AND rafiq_fixture.mcp_driver_eligible(:owner)
        )
    """), {"owner": owner, "client_id": client_id, "grant_id": grant_id, "scope": AUTHOR}).scalar_one())


def _eligible_sources(connection: Connection, owner: UUID) -> list:
    return connection.execute(text(f"""
        SELECT id, started_at, ended_at, elapsed_ms, versions, finalization_fingerprint
        FROM rafiq_fixture.sessions
        WHERE driver_id = :owner
          AND state = 'ended'
          AND ended_at IS NOT NULL
          AND {session_eligibility("sessions")}
        ORDER BY started_at, id
    """), {"owner": owner}).mappings().all()


def _sources_status(connection: Connection, owner: UUID, session_ids: list[UUID]) -> tuple[bool, datetime | None]:
    row = connection.execute(text("""
        SELECT eligible, min_source_expiry
        FROM rafiq_fixture.mcp_sources_eligible(:owner, :ids)
    """), {"owner": owner, "ids": session_ids}).mappings().one()
    return bool(row["eligible"]), row["min_source_expiry"]


def _trend_sources(rows: list, scope: dict, now: datetime) -> list:
    try:
        zone = UTC if scope["timeZone"] == "UTC" else ZoneInfo(scope["timeZone"])
    except (ValueError, ZoneInfoNotFoundError):
        raise ReadProblem("invalidInput") from None
    end = now.astimezone(zone).date()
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
    scoped = [
        row for row in rows
        if (not selected or str(row["id"]) in selected)
        and start <= row["started_at"].astimezone(zone).date() <= end
    ]
    if len(scoped) < 2 or (selected and selected != {str(row["id"]) for row in scoped}):
        raise ReadProblem("resourceUnavailable")
    return scoped


def _display_scope(rows: list, request: dict) -> dict:
    zone_name = request["scope"]["timeZone"] if request["kind"] == "personalTrend" else "UTC"
    zone = UTC if zone_name == "UTC" else ZoneInfo(zone_name)
    dates = [row["started_at"].astimezone(zone).date().isoformat() for row in rows]
    return {"from": min(dates), "through": max(dates), "timeZone": zone_name}


def _freeze_plan(connection: Connection, owner: UUID, rows: list, request: dict, now: datetime,
                 *, local_fixture: bool, registry_path: str | None) -> dict:
    kind = request["kind"]
    if kind == "session":
        selected = [row for row in rows if str(row["id"]) == str(request["sessionId"])]
        if not selected:
            raise ReadProblem("resourceUnavailable")
    else:
        selected = _trend_sources(rows, request["scope"], now)

    sources = []
    for row in selected:
        sid = row["id"]
        result = _validated_result(connection, owner, sid)
        if result is None:
            raise ReadProblem("notReady")
        metrics, meta = extract_session_metrics(result)
        if not metrics:
            raise ReadProblem("notReady")
        source_revision = revision({
            "id": str(sid),
            "startedAt": _iso_utc(row["started_at"]),
            "endedAt": _iso_utc(row["ended_at"]),
            "finalization": row["finalization_fingerprint"],
            "inputRevision": result["provenance"]["inputRevision"],
        })
        sources.append({
            "id": str(sid),
            "revision": source_revision,
            "analysis": {
                "methodVersion": meta["methodVersion"],
                "metrics": metrics,
                "coverage": meta["coverage"],
                "denominatorMs": meta["denominatorMs"],
            },
        })

    plan: dict = {
        "template": TEMPLATES[kind],
        "sources": sources,
        "displayScope": _display_scope(selected, request),
    }
    if kind == "personalTrend":
        req_behaviors = set(request["scope"]["behaviors"])
        if not req_behaviors <= CANONICAL_BEHAVIORS:
            raise ReadProblem("notReady")
        benchmark = report_benchmark(local_fixture=local_fixture, registry_path=registry_path)
        if benchmark is None:
            raise ReadProblem("notReady")
        source_coverage = [source["analysis"]["coverage"] for source in sources]
        measurable = [value for value in source_coverage if value is not None]
        if len(measurable) < 2:
            raise ReadProblem("notReady")
        trend = {
            "scopeSessionIds": [source["id"] for source in sources],
            "sourceCoverage": source_coverage,
            "analysisVersion": "synthetic-trend-1",
            "evidence": [{
                "evidenceId": "pending",
                "sessionId": None,
                "figure": {
                    "metricCode": "usableCoverage",
                    "value": mean(measurable),
                    "unit": "ratio",
                    "method": "meanSessionCoverage",
                },
            }],
            "limitations": [
                "This report summarizes eligible completed sessions in the selected period.",
            ],
        }
        if len(measurable) < len(sources):
            trend["limitations"].append("Sessions without usable coverage do not contribute to the mean.")
        plan["trend"] = trend
        plan["benchmark"] = benchmark
    else:
        plan["trend"] = None
    plan["analysisRevision"] = revision([plan["trend"], *(source["analysis"] for source in sources)])
    return plan


def _job_status(job) -> dict:
    state = {"publicationQueued": "processing", "publishing": "processing"}.get(job["state"], job["state"])
    return {"jobId": str(job["id"]), "state": state}


def _eligible_job(connection: Connection, job, authority: tuple[UUID, str, UUID], now: datetime) -> bool:
    if not job or job["terminal_reason"] or job["expires_at"] <= now:
        return False
    if not _has_authority(connection, authority):
        return False
    src_ok, min_exp = _sources_status(connection, authority[0], list(job["source_session_ids"]))
    return src_ok and (min_exp is None or min_exp > now)


def report_operation(connection: Connection, authority: tuple[UUID, str, UUID], name: str, args: dict,
                     *, local_fixture: bool, registry_path: str | None) -> dict:
    owner, client_id, grant_id = authority
    now = datetime.now(UTC)
    if not _has_authority(connection, authority):
        raise ReadProblem("resourceUnavailable")

    if name == "start_report":
        body = canonical_request(args)
        request_id = UUID(str(args["requestId"]))
        job = connection.execute(text("""
            SELECT * FROM rafiq_fixture.mcp_report_jobs
            WHERE driver_id = :owner AND client_id = :client AND grant_id = :grant AND request_id = :req
        """), {"owner": owner, "client": client_id, "grant": grant_id, "req": request_id}).mappings().one_or_none()
        if job is None:
            rows = _eligible_sources(connection, owner)
            plan = _freeze_plan(
                connection, owner, rows, args, now,
                local_fixture=local_fixture, registry_path=registry_path,
            )
            source_ids = [UUID(source["id"]) for source in plan["sources"]]
            src_ok, min_exp = _sources_status(connection, owner, source_ids)
            if not src_ok or (min_exp is not None and min_exp <= now):
                raise ReadProblem("resourceUnavailable")
            job_id = uuid4()
            expires_at = now + timedelta(seconds=REPORT_RETENTION)
            connection.execute(text("""
                INSERT INTO rafiq_fixture.mcp_report_jobs (
                    id, driver_id, client_id, grant_id, request_id, request_body,
                    kind, source_session_ids, plan, expires_at, state
                ) VALUES (
                    :id, :owner, :client, :grant, :req, :body,
                    :kind, :sources, CAST(:plan AS jsonb), :expires, 'queued'
                )
            """), {
                "id": job_id, "owner": owner, "client": client_id, "grant": grant_id,
                "req": request_id, "body": body, "kind": args["kind"],
                "sources": source_ids, "plan": canonical(plan), "expires": expires_at,
            })
            return {"jobId": str(job_id), "state": "queued"}
        if not _eligible_job(connection, job, authority, now):
            raise ReadProblem("resourceUnavailable")
        if job["request_body"] != body:
            raise ReadProblem("conflict")
    else:
        try:
            job_uuid = UUID(str(args["jobId"]))
        except ValueError:
            raise ReadProblem("resourceUnavailable") from None
        job = connection.execute(text("""
            SELECT * FROM rafiq_fixture.mcp_report_jobs
            WHERE driver_id = :owner AND client_id = :client AND grant_id = :grant AND id = :id
        """), {"owner": owner, "client": client_id, "grant": grant_id, "id": job_uuid}).mappings().one_or_none()
        if not _eligible_job(connection, job, authority, now):
            raise ReadProblem("resourceUnavailable")

    if name == "get_report_inputs":
        if job["result"] is None or job["state"] in {"blocked", "failed"}:
            raise ReadProblem("notReady")
        inputs = dict(job["result"])
        result = inputs | authoring_options(inputs)
        if not _eligible_job(connection, job, authority, datetime.now(UTC)):
            raise ReadProblem("resourceUnavailable")
        return result

    if name == "submit_report_draft":
        return _submit_draft(connection, job, authority, args)

    return _job_status(job)


def _submit_draft(connection: Connection, job, authority: tuple[UUID, str, UUID], args: dict) -> dict:
    job_id = job["id"]
    status = _job_status(job)
    try:
        submission_id = UUID(str(DRAFT_ID.validate_python(args.get("submissionId"))))
        fingerprint = revision(args | {"submissionId": str(submission_id)})
    except (ValidationError, ValueError):
        raise ReadProblem("invalidInput") from None

    earlier = connection.execute(text("""
        SELECT * FROM rafiq_fixture.mcp_report_submissions
        WHERE job_id = :job AND submission_id = :sub
    """), {"job": job_id, "sub": submission_id}).mappings().one_or_none()
    if earlier:
        if not _eligible_job(connection, job, authority, datetime.now(UTC)):
            raise ReadProblem("resourceUnavailable")
        if earlier["fingerprint"] != fingerprint:
            raise ReadProblem("conflict")
        if earlier["errors"]:
            return {"job": status, "outcome": "revisionRequired", "errors": list(earlier["errors"])}
        return {"job": status, "outcome": "accepted"}

    if job["result"] is None or job["state"] in {"blocked", "failed"}:
        raise ReadProblem("notReady")
    if connection.execute(text("""
        SELECT 1 FROM rafiq_fixture.mcp_report_submissions
        WHERE job_id = :job AND draft IS NOT NULL
    """), {"job": job_id}).scalar_one_or_none():
        raise ReadProblem("conflict")

    draft, errors = validate_draft(args, dict(job["result"]))
    now = datetime.now(UTC)
    if not _eligible_job(connection, job, authority, now):
        raise ReadProblem("resourceUnavailable")

    next_state = "revisionRequired" if errors else "publicationQueued"
    connection.execute(text("""
        INSERT INTO rafiq_fixture.mcp_report_submissions (
            job_id, submission_id, driver_id, fingerprint, errors, draft
        ) VALUES (
            :job, :sub, :owner, :fp, CAST(:errors AS jsonb), CAST(:draft AS jsonb)
        )
    """), {
        "job": job_id,
        "sub": submission_id,
        "owner": authority[0],
        "fp": fingerprint,
        "errors": canonical(errors) if errors else None,
        "draft": canonical(draft) if draft else None,
    })
    connection.execute(text("""
        UPDATE rafiq_fixture.mcp_report_jobs
        SET state = :state, generation = 0, updated_at = clock_timestamp()
        WHERE id = :job
    """), {"state": next_state, "job": job_id})
    status["state"] = "revisionRequired" if errors else "processing"
    if errors:
        return {"job": status, "outcome": "revisionRequired", "errors": errors}
    return {"job": status, "outcome": "accepted"}


def call_report(connection: Connection, authority: tuple[UUID, str, UUID], name: str, arguments,
                *, local_fixture: bool, registry_path: str | None) -> dict:
    tool = REPORT_TOOLS[name]
    if name == "submit_report_draft":
        tool = ReadTool(tool.description, DRAFT_ARGUMENTS, tool.output)
        if not isinstance(arguments, dict) or not isinstance(arguments.get("jobId"), str):
            return call_tool(tool, None, lambda _: None)
    return call_tool(
        tool,
        arguments,
        lambda args: report_operation(
            connection, authority, name, args,
            local_fixture=local_fixture, registry_path=registry_path,
        ),
    )


def build_inputs(job_id: UUID, plan: dict) -> str:
    sources = plan["sources"]
    ids = [source["id"] for source in sources]
    trend = plan["trend"]
    if plan["analysisRevision"] != revision([trend, *(source["analysis"] for source in sources)]):
        raise ValueError("Analysis revision mismatch")

    if trend is None:
        analysis = sources[0]["analysis"]
        metrics = analysis["metrics"]
        evidence = [{"sessionId": ids[0], "figure": figure} for figure in metrics]
        for item in evidence:
            if item["figure"]["metricCode"] == "usableCoverage" and analysis.get("denominatorMs"):
                item["denominatorMs"] = int(analysis["denominatorMs"])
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
            raise ValueError("Trend requires one aggregate")
        coverage = [value for value in validated["sourceCoverage"] if value is not None]
        if len(coverage) < 2 or evidence[0]["sessionId"] is not None or evidence[0]["figure"] != {
            "metricCode": "usableCoverage", "unit": "ratio", "method": "meanSessionCoverage",
            "value": mean(coverage),
        }:
            raise ValueError("Trend metric does not match the approved aggregate")

    for item in evidence:
        item["evidenceId"] = revision([str(job_id), item["sessionId"], item["figure"]["metricCode"]])
    output = {
        "jobId": str(job_id),
        "template": plan["template"],
        "scopeSessionIds": ids,
        "evidence": evidence,
        "limitations": limitations,
    }
    return canonical(FROZEN_INPUTS.dump_python(FROZEN_INPUTS.validate_python(output), mode="json"))


def build_snapshot(draft: dict, inputs: dict, plan: dict, *, report_id: UUID,
                   created_at: datetime, report_expires: datetime,
                   local_fixture: bool, registry_path: str | None) -> tuple[dict, str]:
    snapshot = checked_snapshot(draft, inputs, plan)
    if snapshot["kind"] == "personalTrend" and not complete_benchmark(
        snapshot.get("benchmark"), local_fixture=local_fixture, registry_path=registry_path,
    ):
        raise ValueError("Approved benchmark is unavailable")
    snapshot |= {
        "reportId": str(report_id),
        "createdAt": _iso_utc(created_at),
        "expiresAt": _iso_utc(report_expires),
    }
    return snapshot, revision(snapshot)


# Owner-only D17 and D18 projections

_OWNER_JOBS_SQL = """
    SELECT j.*, s.id AS report_id, s.expires_at AS report_expiry, s.snapshot, s.fingerprint
    FROM rafiq_fixture.mcp_report_jobs AS j
    LEFT JOIN rafiq_fixture.mcp_report_snapshots AS s ON s.job_id = j.id
    WHERE j.driver_id = :owner
"""


def _intact_snapshot(row, *, local_fixture: bool, registry_path: str | None) -> bool:
    snapshot = row["snapshot"]
    fingerprint = row["fingerprint"]
    if not isinstance(snapshot, dict) or not isinstance(fingerprint, str):
        return False
    if sha256(canonical(snapshot).encode()).hexdigest() != fingerprint:
        return False
    benchmark = snapshot.get("benchmark")
    if snapshot.get("kind") == "personalTrend" and not complete_benchmark(
        benchmark, local_fixture=local_fixture, registry_path=registry_path,
    ):
        return False
    return benchmark == (row["plan"] or {}).get("benchmark")


def _report_deadline(row) -> datetime:
    return min(row["expires_at"], row["report_expiry"]) if row["report_expiry"] is not None else row["expires_at"]


def _report_loss(connection: Connection, row, now: datetime) -> tuple[str, str] | None:
    if _report_deadline(row) <= now:
        return "expired", "expired"
    if row["terminal_reason"]:
        return row["state"], row["terminal_reason"]
    src_ok, min_exp = _sources_status(connection, row["driver_id"], list(row["source_session_ids"]))
    if min_exp is not None and min_exp <= now:
        return "expired", "expired"
    if not src_ok:
        return ("withdrawn" if row["report_expiry"] is not None else "blocked"), "sourceUnavailable"
    if row["report_expiry"] is None and not _has_authority(connection, (row["driver_id"], row["client_id"], row["grant_id"])):
        return "blocked", "revoked"
    return None


def _visible_history(row, now: datetime) -> bool:
    deadline = _report_deadline(row)
    if row["terminal_reason"]:
        deadline = min(deadline, row["updated_at"])
    return now < deadline + timedelta(seconds=REPORT_RETENTION)


def _owner_summary(connection: Connection, row, now: datetime, *, local_fixture: bool, registry_path: str | None) -> dict:
    status = _job_status(row)
    reason = None
    report_id = None
    expiry = None
    loss = _report_loss(connection, row, now)
    if loss:
        status["state"], reason = loss
    elif row["report_id"]:
        if _intact_snapshot(row, local_fixture=local_fixture, registry_path=registry_path) and row["state"] == "ready":
            report_id = str(row["report_id"])
            expiry = _iso_utc(_report_deadline(row))
        else:
            status["state"] = "failed"
            reason = "incomplete"
    elif status["state"] == "ready":
        if (row["result"] or {}).get("evidence"):
            status["state"] = "processing"
        else:
            status["state"] = "blocked"
            reason = "incomplete"
    status.update({"reasonCode": reason, "updatedAt": _iso_utc(row["updated_at"])})
    return {
        "job": status,
        "reportId": report_id,
        "kind": row["kind"],
        "createdAt": _iso_utc(row["created_at"]),
        "expiresAt": expiry,
    }


def owner_reports(connection: Connection, owner: UUID, cursor_key: bytes, args: dict,
                  *, local_fixture: bool, registry_path: str | None) -> dict:
    now = datetime.now(UTC)
    rows = connection.execute(text(_OWNER_JOBS_SQL + " ORDER BY j.created_at DESC, j.id DESC"),
                              {"owner": owner}).mappings().all()
    visible = [row for row in rows if _visible_history(row, now)]
    paged = page(visible, "id", args, cursor_key, ("ownerReports", str(owner)))
    paged["items"] = [
        _owner_summary(connection, row, now, local_fixture=local_fixture, registry_path=registry_path)
        for row in paged["items"]
    ]
    return paged


def owner_job(connection: Connection, owner: UUID, job_id: UUID,
              *, local_fixture: bool, registry_path: str | None) -> dict | None:
    now = datetime.now(UTC)
    row = connection.execute(text(_OWNER_JOBS_SQL + " AND j.id = :job"),
                             {"owner": owner, "job": job_id}).mappings().one_or_none()
    if row and _visible_history(row, now):
        return _owner_summary(connection, row, now, local_fixture=local_fixture, registry_path=registry_path)
    return None


def owner_snapshot(connection: Connection, owner: UUID, report_id: UUID,
                   *, local_fixture: bool, registry_path: str | None) -> tuple[int, dict | None, str | None, datetime | None]:
    now = datetime.now(UTC)
    row = connection.execute(text(_OWNER_JOBS_SQL + " AND s.id = :report"),
                             {"owner": owner, "report": report_id}).mappings().one_or_none()
    if not row or not _visible_history(row, now):
        return 404, None, None, None
    loss = _report_loss(connection, row, now)
    if loss:
        return 404, None, loss[0], None
    if row["state"] != "ready" or not _intact_snapshot(row, local_fixture=local_fixture, registry_path=registry_path):
        return 503, None, None, None
    return 200, dict(row["snapshot"]), None, _report_deadline(row)
