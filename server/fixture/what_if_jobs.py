"""Persist accepted replay inputs and expose owner-scoped run history."""

import os
from uuid import UUID, uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import text

from fixture.analytics_jobs import authority_revision, canonical, revision_for
from fixture.data_lifecycle import session_eligibility
from fixture.sessions import SessionProblem, timestamp
from fixture.sync import FIXTURE_WRAP_KEY, encode_token
from fixture.what_if_sources import (
    LOCAL_LIVE_SERIES_VERSION, RECORDED_SCORE_POLICIES, page_cursor, parse_cursor, read_evidence, source_unavailable,
    validate_thresholds,
)

METHOD_VERSION = "fixture-score-replay-v1"
LOCAL_LIVE_METHOD_VERSION = "local-live-score-replay-v1"
SUPPORTED_METHOD_VERSIONS = frozenset((METHOD_VERSION, LOCAL_LIVE_METHOD_VERSION))
RESULT_VERSION = "what-if-result-v1"
PATH = "/api/v1/analysis/what-if/runs"
RUN_FIELDS = "j.id, j.session_id, j.source_finalization, j.input_revision, j.input, j.state, j.created_at, j.updated_at"


def run_unavailable():
    return SessionProblem(404, "resource_unavailable", "What-If comparison unavailable")


def run_reference(value):
    try:
        return UUID(value)
    except ValueError:
        raise run_unavailable() from None


def replay_revision(accepted, inputs):
    return revision_for(canonical({"accepted": accepted, "inputs": inputs}))


def eligible(connection, owner, job):
    return connection.execute(text(f"""
        SELECT s.id FROM rafiq_fixture.sessions s
        WHERE s.id = :session AND s.driver_id = :owner AND s.state = 'ended'
            AND s.finalization_fingerprint = :finalization AND {session_eligibility('s')}
        FOR SHARE OF s
    """), {"session": job.session_id, "owner": owner,
           "finalization": job.source_finalization}).scalar_one_or_none() is not None


def response(job, *, available=True, result=None):
    state = job.state if available else "unavailable"
    return {
        "job": {"jobId": str(job.id), "state": state, "updatedAt": timestamp(job.updated_at)},
        "statusPath": f"{PATH}/{job.id}", "createdAt": timestamp(job.created_at),
        "input": {**job.input, "inputRevision": job.input_revision} if state != "unavailable" else None,
        "result": result if state == "ready" else None,
    }


def read_run(connection, owner, reference, *, retry=False):
    params = {"id": reference, "owner": owner, "authority": authority_revision(connection)}
    job = connection.execute(text(f"""
        SELECT {RUN_FIELDS} FROM rafiq_fixture.what_if_runs j
        WHERE j.id = :id AND j.driver_id = :owner AND j.authority_revision = :authority
    """), params).one_or_none()
    if job is None:
        raise run_unavailable()
    available = eligible(connection, owner, job)
    if retry:
        if not available or job.state == "unavailable":
            raise run_unavailable()
        if job.state == "invalid":
            raise SessionProblem(409, "invalid_replay", "Choose eligible inputs for a new simulation")
        if job.state == "retryable":
            source, _, _, _ = read_evidence(connection, owner, str(job.session_id), lock=True)
            if source["sourceRevision"] != job.input["source"]["sourceRevision"]:
                raise run_unavailable()
            connection.execute(text("""
                UPDATE rafiq_fixture.what_if_runs SET state = 'queued', crashes = 0,
                    updated_at = clock_timestamp()
                WHERE id = :id AND driver_id = :owner AND state = 'retryable'
            """), params)
        return read_run(connection, owner, reference)
    result = None
    if available and job.state == "ready":
        result = connection.execute(text("""
            SELECT result FROM rafiq_fixture.what_if_runs WHERE id = :id AND driver_id = :owner
        """), params).scalar_one()
        if not isinstance(result, dict) or result.get("inputRevision") != job.input_revision:
            raise run_unavailable()
    return response(job, available=available, result=result)


def list_runs(connection, owner, secret, limit, cursor):
    params = {"owner": owner, "authority": authority_revision(connection), "limit": limit + 1}
    before = ""
    if cursor is not None:
        params["before_at"], params["before_id"] = parse_cursor(cursor, secret, owner)
        before = "AND (j.created_at, j.id) < (:before_at, :before_id)"
    jobs = connection.execute(text(f"""
        SELECT {RUN_FIELDS}, j.created_at AS started_at FROM rafiq_fixture.what_if_runs j
        WHERE j.driver_id = :owner AND j.authority_revision = :authority {before}
        ORDER BY j.created_at DESC, j.id DESC LIMIT :limit
    """), params).all()
    visible = jobs[:limit]
    # Lock session rows in a stable order before projecting results across several sessions.
    availability = {}
    for job in sorted(visible, key=lambda row: row.session_id):
        revision = job.session_id, job.source_finalization
        if revision not in availability:
            availability[revision] = eligible(connection, owner, job)
    return {
        "items": [response(job, available=availability[job.session_id, job.source_finalization]) for job in visible],
        "nextCursor": page_cursor(secret, owner, visible[-1]) if len(jobs) > limit else None,
    }


def start_run(connection, owner, body, key):
    if type(body) is not dict or set(body) != {"sessionId", "sourceRevision", "thresholds"}:
        raise SessionProblem(422, "validation_failed", "Choose a source and supported simulation thresholds")
    if type(body["sessionId"]) is not str:
        raise source_unavailable()
    # Serialize request-key binding per owner. Session deletion locks the source row
    # in the same direction as retry and worker publication (session, then run).
    connection.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:owner, 129))"),
                       {"owner": str(owner)})
    source, evidence, finalization, cadence_ms = read_evidence(connection, owner, body["sessionId"], lock=True)
    validate_thresholds(source, {key: body[key] for key in ("sourceRevision", "thresholds")})
    proposed = {item["behavior"]: float(item["score"]) or 0.0 for item in body["thresholds"]}
    scope = []
    recorded = RECORDED_SCORE_POLICIES[source["versions"]["policy"]]
    for bounds in source["thresholds"]:
        behavior = bounds["behavior"]
        if behavior in proposed:
            scope.append({"behavior": behavior, "baseline": float(recorded[behavior]), "proposed": proposed[behavior],
                          **evidence[behavior]})
    source["hasReferenceLabels"] = any(sample["label"] is not None for row in scope for sample in row["samples"])
    method_version = (
        LOCAL_LIVE_METHOD_VERSION if source["seriesVersion"] == LOCAL_LIVE_SERIES_VERSION else METHOD_VERSION
    )
    accepted = {
        "source": source, "methodVersion": method_version, "analysisVersion": RESULT_VERSION,
        "baseline": [{"behavior": row["behavior"], "score": row["baseline"]} for row in scope],
        "thresholds": [{"behavior": row["behavior"], "score": row["proposed"]} for row in scope],
        "scope": [{"behavior": row["behavior"], "sampleSize": len(row["samples"]),
                   "observableMs": row["observableMs"]} for row in scope],
        "cadenceMs": cadence_ms,
    }
    inputs = {"cadenceMs": cadence_ms, "scope": scope}
    revision = replay_revision(accepted, inputs)
    params = {"owner": owner, "session": UUID(source["sessionId"]), "authority": authority_revision(connection),
              "revision": revision, "key": key, "finalization": finalization}

    existing = connection.execute(text("""
        SELECT j.id, j.input_revision, j.authority_revision FROM rafiq_fixture.what_if_requests r
        JOIN rafiq_fixture.what_if_runs j ON j.id = r.run_id AND j.driver_id = r.driver_id
        WHERE r.driver_id = :owner AND r.request_key = :key
    """), params).one_or_none()
    if existing is not None:
        if existing.input_revision != revision or existing.authority_revision != params["authority"]:
            raise SessionProblem(409, "idempotency_conflict", "This request belongs to different simulation inputs")
        return read_run(connection, owner, existing.id)

    job = connection.execute(text("""
        SELECT id FROM rafiq_fixture.what_if_runs
        WHERE driver_id = :owner AND authority_revision = :authority AND input_revision = :revision
    """), params).scalar_one_or_none()
    if job is None:
        nonce = os.urandom(12)
        snapshot = nonce + AESGCM(FIXTURE_WRAP_KEY).encrypt(
            nonce, canonical(inputs).encode(), f"rafiq/what-if:{revision}".encode(),
        )
        job = uuid4()
        connection.execute(text("""
            INSERT INTO rafiq_fixture.what_if_runs (id, driver_id, session_id, source_finalization,
                authority_revision, input_revision, input, snapshot)
            VALUES (:id, :owner, :session, :finalization, :authority, :revision, CAST(:input AS jsonb), :snapshot)
        """), {**params, "id": job, "input": canonical(accepted), "snapshot": encode_token(snapshot)})
    connection.execute(text("""
        INSERT INTO rafiq_fixture.what_if_requests (driver_id, request_key, run_id) VALUES (:owner, :key, :id)
    """), {**params, "id": job})
    return read_run(connection, owner, job)
