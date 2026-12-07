"""Synthetic paired-study catalog, immutable requests and owner-scoped run reads."""

from hashlib import sha256
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import text

from fixture.analytics_jobs import authority_revision, canonical
from fixture.sessions import SessionProblem

METHOD = "pairedPermutation"
METHOD_VERSION = "paired-exact-sign-flip-v1"
ANALYSIS_VERSION = "paired-study-result-v1"
OBSERVATION_UNIT = "completeParticipantPair"
COMPARISON_ORDER = "secondMinusFirst"
BOOTSTRAP_DRAWS = 10_000
BOOTSTRAP_SEED = 20261120
MIN_GROUP_SIZE = 10
MAX_PAIRS = 16
VERSION = "fixture-1"
UNIT = "incidents/hour"
LIMITATIONS = ["Synthetic controlled evidence. This comparison is exploratory and does not establish a safety effect."]
CONDITIONS = {"baseline": "Baseline", "comparison": "Comparison"}
FIELDS = "id, accepted, input_revision, state, reason, result, attempts, retry_count, created_at, updated_at"

Handle = Annotated[str, StringConstraints(min_length=1, max_length=128)]


class StudyCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    datasetId: Handle
    version: Annotated[str, StringConstraints(min_length=1, max_length=64)]
    method: Literal["pairedPermutation"]
    conditionIds: tuple[Handle, Handle]


# Publish only safe metadata and the verified source digest to the API process.
FIXTURES = {
    "synthetic-paired": (
        "Synthetic paired comparison",
        "a507ac06671f101589365f2bc59247bf7a561738c4cbc0687ff79636ec9f1ba2",
    ),
    "synthetic-paired-partial": (
        "Synthetic partial pairing",
        "c52bebe020db6a3860c5e16e1cc75926d8ff2d06cf983958e2a8220eeabc543f",
    ),
    "synthetic-paired-small-group": (
        "Synthetic limited observation",
        "a1438f566e7e53d74d5e8fcd9af99a139a6739d54b01e570cf8bdeed6fc7cc66",
    ),
}


def dataset_metadata(dataset_id, name):
    return {
        "datasetId": dataset_id, "version": VERSION, "name": name, "design": "paired",
        "conditionIds": list(CONDITIONS), "methods": [METHOD], "synthetic": True,
        "conditions": [{"conditionId": key, "label": value} for key, value in CONDITIONS.items()],
        "observationUnit": OBSERVATION_UNIT, "comparisonOrder": COMPARISON_ORDER,
    }


def catalog(limit, cursor):
    identifiers = list(FIXTURES)
    if cursor is not None and cursor not in FIXTURES:
        raise SessionProblem(422, "invalid_study_cursor", "Restart the study dataset list")
    offset = 0 if cursor is None else identifiers.index(cursor) + 1
    identifiers = identifiers[offset:offset + limit + 1]
    return {
        "items": [dataset_metadata(dataset_id, FIXTURES[dataset_id][0]) for dataset_id in identifiers[:limit]],
        "nextCursor": identifiers[limit - 1] if len(identifiers) > limit else None,
    }


def unavailable():
    return SessionProblem(404, "resource_unavailable", "Study unavailable")


def study_reference(value):
    try:
        return UUID(value)
    except ValueError:
        raise unavailable() from None


def fixture_inputs(request):
    selected = FIXTURES.get(request["datasetId"])
    if selected is None or request["version"] != VERSION:
        raise unavailable()
    if (request["method"] != METHOD or len(request["conditionIds"]) != 2
            or set(request["conditionIds"]) != set(CONDITIONS)):
        raise SessionProblem(422, "invalid_study_conditions", "Choose two distinct supported conditions")
    name, digest = selected
    dataset = dataset_metadata(request["datasetId"], name)
    accepted = {
        **request, "datasetName": dataset["name"], "design": dataset["design"], "synthetic": True,
        "conditions": [{"conditionId": key, "label": CONDITIONS[key]} for key in request["conditionIds"]],
        "observationUnit": OBSERVATION_UNIT, "comparisonOrder": COMPARISON_ORDER,
        "methodVersion": METHOD_VERSION, "analysisVersion": ANALYSIS_VERSION,
    }
    revision = sha256(canonical({"accepted": accepted, "sourceDigest": digest}).encode()).hexdigest()
    return accepted, revision, digest


def selection(accepted):
    return {field: accepted[field] for field in ("datasetId", "version", "method", "conditionIds")}


def start_study(connection, owner, key, request):
    accepted, revision, _ = fixture_inputs(request)
    params = {
        "id": uuid4(), "owner": owner, "key": key, "authority": authority_revision(connection),
        "accepted": canonical(accepted), "revision": revision,
    }
    existing = connection.execute(text(f"""
        SELECT {FIELDS}, authority_revision FROM rafiq_fixture.paired_study_jobs
        WHERE driver_id = :owner AND request_key = :key
    """), params).mappings().one_or_none()
    if existing is not None:
        if existing.authority_revision != params["authority"]:
            raise unavailable()
        if existing.input_revision != revision:
            raise SessionProblem(409, "idempotency_conflict", "The request identity belongs to different study inputs")
        return existing
    return connection.execute(text(f"""
        INSERT INTO rafiq_fixture.paired_study_jobs
            (id, driver_id, request_key, authority_revision, accepted, input_revision)
        VALUES (:id, :owner, :key, :authority, CAST(:accepted AS jsonb), :revision)
        RETURNING {FIELDS}
    """), params).mappings().one()


def response(job):
    # Withdraw old fixture evidence if its approved local revision is unavailable.
    try:
        accepted, revision, _ = fixture_inputs(selection(job.accepted))
    except SessionProblem:
        raise unavailable() from None
    if accepted != job.accepted or revision != job.input_revision:
        raise unavailable()
    retryable = job.state == "failed" and job.retry_count == 0 and job.reason in ("runtime_error", "lease_expired")
    return {
        "job": {"jobId": str(job.id), "state": job.state, "reasonCode": job.reason,
                "updatedAt": job.updated_at.isoformat()},
        "createdAt": job.created_at.isoformat(), "acceptedInputs": job.accepted, "retryable": retryable,
        "statusPath": f"/api/v1/analysis/studio/runs/{job.id}", "result": job.result,
    }


def owner_query(connection, owner):
    return {"owner": owner, "authority": authority_revision(connection)}


OWNER_SCOPE = "driver_id = :owner AND authority_revision = :authority"


def read_study(connection, owner, reference):
    row = connection.execute(text(f"""
        SELECT {FIELDS} FROM rafiq_fixture.paired_study_jobs WHERE {OWNER_SCOPE} AND id = :id
    """), {**owner_query(connection, owner), "id": reference}).mappings().one_or_none()
    if row is None:
        raise unavailable()
    return row


def list_studies(connection, owner, limit, cursor):
    revisions = [
        fixture_inputs({"datasetId": dataset, "version": VERSION, "method": METHOD, "conditionIds": order})[1]
        for dataset in FIXTURES for order in (list(CONDITIONS), list(reversed(CONDITIONS)))
    ]
    params = {**owner_query(connection, owner), "limit": limit + 1, "revisions": revisions}
    before = ""
    if cursor is not None:
        try:
            anchor = read_study(connection, owner, study_reference(cursor))
        except SessionProblem:
            raise SessionProblem(422, "invalid_study_cursor", "Restart the saved study list") from None
        before = "AND (created_at, id) < (:created, :id)"
        params.update({"created": anchor.created_at, "id": anchor.id})
    rows = connection.execute(text(f"""
        SELECT {FIELDS} FROM rafiq_fixture.paired_study_jobs
        WHERE {OWNER_SCOPE} AND input_revision = ANY(:revisions) {before}
        ORDER BY created_at DESC, id DESC LIMIT :limit
    """), params).mappings().all()
    next_cursor = str(rows[limit - 1].id) if len(rows) > limit else None
    return {"items": [response(row) for row in rows[:limit]], "nextCursor": next_cursor}


def retry_study(connection, owner, reference):
    current = response(read_study(connection, owner, reference))
    if current["job"]["state"] in ("queued", "processing", "ready") and not current["retryable"]:
        return current
    if not current["retryable"]:
        raise SessionProblem(409, "study_retry_unavailable", "The study cannot be retried")
    retried = connection.execute(text("SELECT rafiq_fixture.retry_paired_study(:id, :authority)"),
                                 {"id": reference, "authority": authority_revision(connection)}).scalar_one()
    if not retried:
        raise unavailable()
    return response(read_study(connection, owner, reference))
