"""Durable requests and authorized reads for the local session summary."""

from hashlib import sha256
import json
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, StrictInt, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.analytics import analytics_status, parse_validated_analytics
from fixture.database import DATASET_ROWS_SCHEMA_REVISIONS, schema_revision
from fixture.sessions import SessionProblem, owned_session

FORMAT_VERSION = 1
METHOD_VERSION = "session-summary-v1"
RESULT_VERSION = "session-summary-result-v1"
BEHAVIOR_ANALYSIS_VERSION = 1
FIXTURE_VERSIONS = {"catalog": "fixture-catalog-1", "model": "fixture-model-1", "policy": "fixture-policy-1"}
BEHAVIORS = ["drowsiness", "distraction", "phoneUse", "eating", "drinking"]
MAX_START_BYTES = 4096
MAX_R_BYTES = 1024 * 1024

JOB_FIELDS = "id, session_id, input_revision, authority_revision, source_finalization, state, reason, result, updated_at"


class AnalyticsStart(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schemaVersion: StrictInt

    @field_validator("schemaVersion")
    @classmethod
    def supported_version(cls, value):
        if value != FORMAT_VERSION:
            raise ValueError("Unsupported analytics request version")
        return value


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def is_supported_versions(versions: object) -> bool:
    return (
        isinstance(versions, dict)
        and set(versions) == {"catalog", "model", "policy"}
        and all(isinstance(versions[key], str) and 1 <= len(versions[key]) <= 64 for key in versions)
    )


def revision_for(encoded: str) -> str:
    return "sha256:" + sha256(encoded.encode()).hexdigest()


def authority_revision(connection):
    return connection.execute(text("""
        SELECT restriction_revision FROM rafiq_fixture.driver_identity_lifecycle
        WHERE clerk_subject = current_setting('rafiq.driver_subject', true)
    """)).scalar_one_or_none() or 0


def session_snapshot(connection, owner, session_id, source):
    session = connection.execute(text("""
        SELECT s.elapsed_ms, k.id AS key_id, k.wrapped_key
        FROM rafiq_fixture.sessions s
        JOIN rafiq_fixture.device_keys k ON k.device_id = s.device_id AND k.driver_id = s.driver_id
        WHERE s.id = :session AND s.driver_id = :owner
    """), {"session": session_id, "owner": owner}).mappings().one_or_none()
    if session is None or session.elapsed_ms is None:
        raise SessionProblem(409, "analytics_input_unavailable", "The fixture session evidence is incomplete")
    items = connection.execute(text("""
        SELECT i.item_id, i.kind, i.payload, i.end_ms
        FROM rafiq_fixture.session_items i
        JOIN rafiq_fixture.sync_receipts r USING (item_id, session_id, driver_id)
        WHERE i.session_id = :session AND i.driver_id = :owner AND r.status = 'committed'
          AND i.kind IN ('observationInterval','detection','incident','warning','warningAcknowledgment')
        ORDER BY i.item_id LIMIT 1025
    """), {"session": session_id, "owner": owner}).mappings().all()
    if not any(item.kind == "observationInterval" for item in items):
        raise SessionProblem(409, "analytics_input_unavailable", "The fixture session evidence is incomplete")
    snapshot = {
        "fixtureVersion": "session-fixture-v1", "sessionId": str(session_id), "ownerId": str(owner),
        "deviceId": str(source["device_id"]), "keyId": str(session.key_id), "wrappedKey": session.wrapped_key,
        "startedAt": source["started_at"].isoformat(), "endedAt": source["ended_at"].isoformat(),
        "elapsedMs": session.elapsed_ms, "versions": source["versions"],
        "finalization": source["finalization_fingerprint"],
        "items": [{"id": str(item.item_id), "kind": item.kind, "payload": item.payload, "endMs": item.end_ms}
                  for item in items],
    }
    legacy_revision = revision_for(canonical(snapshot))
    snapshot["behaviorAnalysisVersion"] = BEHAVIOR_ANALYSIS_VERSION
    if schema_revision(connection, "api") in DATASET_ROWS_SCHEMA_REVISIONS:
        dataset_rows = connection.execute(text("""
            SELECT at_ms, behavior, confidence
            FROM rafiq_fixture.session_dataset_rows
            WHERE session_id = :session AND driver_id = :owner
            ORDER BY at_ms, recorded_at, item_id
            LIMIT 10001
        """), {"session": session_id, "owner": owner}).mappings().all()
        if len(dataset_rows) > 10000:
            raise SessionProblem(413, "analytics_input_too_large", "The fixture session exceeds the analytics input limit")
        if dataset_rows:
            snapshot["datasetRows"] = [
                {"atMs": int(row["at_ms"]), "behavior": row["behavior"], "confidence": float(row["confidence"])}
                for row in dataset_rows
            ]
    encoded = canonical(snapshot)
    if len(items) > 1024 or len(encoded.encode()) > MAX_R_BYTES:
        raise SessionProblem(413, "analytics_input_too_large", "The fixture session exceeds the analytics input limit")
    return encoded, revision_for(encoded), legacy_revision


def find_analysis_jobs(connection, owner, source, authority, *, revisions: tuple[str, ...] = ()):
    revision_filter = " AND input_revision = ANY(:revisions)" if revisions else ""
    return connection.execute(text(f"""
        SELECT {JOB_FIELDS} FROM rafiq_fixture.session_analysis_jobs
        WHERE session_id = :session AND driver_id = :owner AND authority_revision = :authority
          AND source_finalization = :finalization {revision_filter}
        ORDER BY updated_at DESC, id DESC LIMIT 2
    """), {"session": source["id"], "owner": owner, "authority": authority,
           "finalization": source["finalization_fingerprint"], "revisions": list(revisions)}).mappings().all()


def start_analysis(connection: Connection, owner: UUID, session_id: UUID, key: UUID):
    # The route holds the exclusive account authority lock. Sync, finalization
    # and deletion share the session lock before changing the source.
    source = owned_session(connection, owner, session_id, for_write=True)
    if (source["state"] != "ended" or not is_supported_versions(source["versions"])
            or not source["finalization_fingerprint"]):
        raise SessionProblem(409, "analytics_input_unavailable", "An eligible finalized fixture session is required")
    authority = authority_revision(connection)
    prior = connection.execute(text(f"""
        SELECT {JOB_FIELDS} FROM rafiq_fixture.session_analysis_jobs
        WHERE id = (SELECT job_id FROM rafiq_fixture.session_analysis_requests
                    WHERE driver_id = :owner AND request_key = :key) AND driver_id = :owner
    """), {"owner": owner, "key": key}).mappings().one_or_none()
    if prior and prior.session_id != session_id:
        raise SessionProblem(409, "idempotency_conflict", "The request identity belongs to different analytics inputs")
    snapshot, revision, legacy_revision = session_snapshot(connection, owner, session_id, source)
    if prior:
        if prior.authority_revision != authority:
            raise SessionProblem(404, "resource_unavailable", "Analytics job unavailable")
        if prior.input_revision not in (revision, legacy_revision):
            raise SessionProblem(409, "idempotency_conflict", "The request identity belongs to different analytics inputs")
        if prior.input_revision == legacy_revision or prior.state == "ready":
            return scoped_response(prior, source)
        legacy = find_analysis_jobs(connection, owner, source, authority, revisions=(legacy_revision,))
        return scoped_response(prior, source, legacy[0] if legacy else None)
    params = {
        "id": uuid4(), "session": session_id, "owner": owner, "input": revision, "authority": authority,
        "finalization": source["finalization_fingerprint"], "method": METHOD_VERSION,
        "scope": canonical({"behaviors": BEHAVIORS}), "snapshot": snapshot, "key": key,
    }
    job = connection.execute(text(f"""
        SELECT {JOB_FIELDS} FROM rafiq_fixture.session_analysis_jobs
        WHERE session_id = :session AND driver_id = :owner AND input_revision = :input
          AND authority_revision = :authority
    """), params).mappings().one_or_none()
    if job is None:
        job = connection.execute(text(f"""
            INSERT INTO rafiq_fixture.session_analysis_jobs
                (id, session_id, driver_id, input_revision, authority_revision, source_finalization,
                 method_version, scope, snapshot)
            VALUES (:id, :session, :owner, :input, :authority, :finalization,
                    :method, CAST(:scope AS jsonb), CAST(:snapshot AS jsonb))
            RETURNING {JOB_FIELDS}
        """), params).mappings().one()
    connection.execute(text("""
        INSERT INTO rafiq_fixture.session_analysis_requests (driver_id, request_key, job_id)
        VALUES (:owner, :key, :job)
    """), {**params, "job": job.id})
    legacy = [] if job.state == "ready" else find_analysis_jobs(
        connection, owner, source, authority, revisions=(legacy_revision,),
    )
    return scoped_response(job, source, legacy[0] if legacy else None)


def job_response(job):
    result = None
    pending = job.state in ("queued", "processing")
    reason = "The calculation is queued." if job.state == "queued" else "The calculation is processing."
    if job.state == "ready":
        result = parse_validated_analytics(job.result).model_dump(mode="json")
        if result["provenance"]["analysisVersion"] == RESULT_VERSION:
            add_full_session_units(result["metrics"])
        reason = None
    if job.state == "failed":
        reason = "The fixture calculation is unavailable."
    return {
        "state": "pending" if pending else "ready" if result else "unavailable",
        "reason": reason, "result": result,
        "job": {"jobId": str(job.id), "state": job.state, "reasonCode": job.reason,
                "updatedAt": job.updated_at.isoformat()},
        "statusPath": f"/api/v1/sessions/{job.session_id}/analytics",
    }


def add_full_session_units(metrics: list[dict]) -> None:
    """Project alternate units from validated v1 R values, including stored v1 jobs."""
    by_code = {metric["code"]: metric for metric in metrics}
    monitored = by_code.get("monitoredMs", {}).get("value")
    if monitored is None:
        return

    def add(code, value, unit, denominator=None):
        if code not in by_code:
            metrics.append({"code": code, "value": value, "unit": unit, "denominator": denominator})

    if monitored == 0:
        add("usableMs", 0, "ms")
        return
    coverage = by_code.get("coverage")
    if coverage and coverage["denominator"] == monitored:
        usable = round(coverage["value"] * monitored)
        if 0 <= usable <= monitored and abs(usable / monitored - coverage["value"]) <= 1e-12:
            add("usableMs", usable, "ms")
    if incidents := by_code.get("incidents"):
        hours = monitored / 3_600_000
        add("incidentsPerHour", incidents["value"] / hours, "incidents/hour", hours)
    if behavior := by_code.get("behaviorDurationMs"):
        add("behaviorTimeShare", behavior["value"] / monitored, "ratio", monitored)


def scoped_response(job, session, legacy=None):
    try:
        response = job_response(job)
    except ValueError:
        return {"state": "unavailable", "reason": "Stored analytics failed validation.", "result": None}
    result = response["result"]
    if result and (result["sessionId"] != str(session["id"]) or result["versions"] != session["versions"]
                   or result["provenance"]["inputRevision"] != job.input_revision):
        return {"state": "unavailable", "reason": "Stored analytics do not match this session.", "result": None}
    if not result and legacy is not None and legacy.state == "ready":
        previous = scoped_response(legacy, session)["result"]
        if previous:
            response["previousResult"] = previous
    return response


def read_analysis(connection: Connection, owner: UUID, session_id: UUID):
    session = owned_session(connection, owner, session_id)
    authority = authority_revision(connection)
    jobs = find_analysis_jobs(connection, owner, session, authority)
    if not jobs:
        return analytics_status(connection, owner, session_id)
    if len(jobs) == 1:
        return scoped_response(jobs[0], session)
    # Use the current authoritative inputs to match the upgraded job to its
    # predecessor and to keep an older lease from superseding the upgrade.
    try:
        _, revision, legacy_revision = session_snapshot(connection, owner, session_id, session)
    except SessionProblem as error:
        if error.status not in (409, 413):
            raise
        return {"state": "unavailable", "reason": "The fixture session evidence is unavailable.", "result": None}
    by_revision = {job.input_revision: job for job in find_analysis_jobs(
        connection, owner, session, authority, revisions=(revision, legacy_revision),
    )}
    legacy = by_revision.get(legacy_revision)
    current = by_revision.get(revision)
    if current:
        return scoped_response(current, session, legacy)
    if legacy:
        return scoped_response(legacy, session)
    return {"state": "unavailable", "reason": "Stored analytics do not match this session.", "result": None}
