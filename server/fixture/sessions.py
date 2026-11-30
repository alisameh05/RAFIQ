"""MON-01 synthetic session admission, normal end and owner-scoped status."""

from datetime import datetime, timezone
import json
import re
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.recording_consent import admits_recording_revision, revision_token

Token = Annotated[str, Field(min_length=1, max_length=64)]
Label = Annotated[str, Field(min_length=1, max_length=64)]
REVISION = re.compile(r"consent-(0|[1-9][0-9]{0,18})")


class SessionProblem(Exception):
    def __init__(self, status: int, code: str, title: str, *, field_errors: list[dict[str, str]] | None = None):
        self.status = status
        self.code = code
        self.title = title
        self.field_errors = field_errors


class Versions(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    catalog: Label
    model: Label
    policy: Label


class Readiness(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    cameraReady: StrictBool
    assetsReady: StrictBool
    stationary: StrictBool
    recordingDecision: Literal["granted", "declined"]
    operatingMode: Literal["stationary", "supervised"]
    supervisorDelegated: StrictBool


class StartSession(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    deviceId: UUID
    startedAt: datetime
    versions: Versions
    readiness: Readiness
    consentRevision: Token
    monitoringTabId: UUID

    @field_validator("startedAt")
    @classmethod
    def require_timezone(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("startedAt requires a UTC offset")
        return value


class Finalization(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    kind: Literal["normal", "interrupted"]
    endedAt: datetime | None = None
    elapsedMs: Annotated[int, Field(ge=0)] | None = None
    requiredItemIds: list[UUID] = Field(min_length=1, max_length=200)

    @field_validator("requiredItemIds")
    @classmethod
    def require_unique_required_items(cls, value: list[UUID]) -> list[UUID]:
        if len(set(value)) != len(value):
            raise ValueError("requiredItemIds must be unique")
        return value

    @field_validator("endedAt")
    @classmethod
    def require_timezone(cls, value: datetime | None) -> datetime | None:
        if value is not None and (value.tzinfo is None or value.utcoffset() is None):
            raise ValueError("endedAt requires a UTC offset")
        return value

    @field_validator("elapsedMs")
    @classmethod
    def require_elapsed(cls, value: int | None, info) -> int | None:
        if info.data.get("kind") == "normal" and value is None:
            raise ValueError("A normal end requires elapsedMs")
        return value


class SessionContext(BaseModel):
    destination: Literal["session", "summary"]
    accountId: UUID
    acceptedVersion: str
    sessionId: UUID
    deviceId: UUID
    state: Literal["active", "syncing", "ended"]


def canonical(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def admission_fingerprint(session_id: UUID, owner: UUID, start: StartSession) -> str:
    return canonical({
        "sessionId": str(session_id),
        "driverId": str(owner),
        **start.model_dump(mode="json"),
    })


def finalization_fingerprint(value: Finalization) -> str:
    return canonical(value.model_dump(mode="json"))


def valid_revision_token(value: str) -> bool:
    return bool(REVISION.fullmatch(value)) and value == revision_token(int(value.removeprefix("consent-")))


def timestamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def session_response(row) -> dict:
    return {
        "sessionId": str(row["id"]),
        "startedAt": timestamp(row["started_at"]),
        "endedAt": timestamp(row["ended_at"]) if row["ended_at"] else None,
        "state": row["state"],
        "analyticsState": row["analytics_state"],
        "lastDurableObservationMs": row["last_durable_observation_ms"],
        "versions": dict(row["versions"]),
    }


def validate_readiness(connection: Connection, owner: UUID, start: StartSession) -> None:
    readiness = start.readiness
    invalid = [
        field for field in ("cameraReady", "assetsReady", "stationary") if not getattr(readiness, field)
    ]
    if readiness.operatingMode == "supervised" and not readiness.supervisorDelegated:
        invalid.append("supervisorDelegated")
    if invalid:
        raise SessionProblem(422, "validation_failed", "Check the session readiness",
                             field_errors=[{"pointer": "/readiness/" + field, "code": "required"} for field in invalid])
    if not valid_revision_token(start.consentRevision):
        raise SessionProblem(409, "recording_consent_changed", "Recording consent changed")
    if readiness.recordingDecision == "granted" and not admits_recording_revision(
        connection, owner, start.consentRevision
    ):
        raise SessionProblem(409, "recording_consent_changed", "Recording consent changed")


def owned_session(connection: Connection, owner: UUID, session_id: UUID):
    row = connection.execute(text("""
        SELECT id, driver_id, device_id, started_at, ended_at, state, analytics_state,
               last_durable_observation_ms, versions, admission_fingerprint
        FROM rafiq_fixture.sessions WHERE id = :id AND driver_id = :owner
    """), {"id": session_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise SessionProblem(404, "resource_unavailable", "Session unavailable")
    return row


def admit_session(connection: Connection, owner: UUID, session_id: UUID, start: StartSession) -> tuple[dict, bool]:
    validate_readiness(connection, owner, start)
    fingerprint = admission_fingerprint(session_id, owner, start)
    inserted = connection.execute(text("""
        INSERT INTO rafiq_fixture.sessions (
            id, driver_id, device_id, started_at, versions, readiness, consent_revision,
            monitoring_tab_id, admission_fingerprint
        ) VALUES (
            :id, :owner, :device_id, :started_at, CAST(:versions AS jsonb), CAST(:readiness AS jsonb),
            :consent_revision, :monitoring_tab_id, :fingerprint
        ) ON CONFLICT (id) DO NOTHING
        RETURNING id, driver_id, started_at, ended_at, state, analytics_state,
                  last_durable_observation_ms, versions, admission_fingerprint
    """), {
        "id": session_id, "owner": owner, "device_id": start.deviceId,
        "started_at": start.startedAt, "versions": start.versions.model_dump_json(),
        "readiness": start.readiness.model_dump_json(), "consent_revision": start.consentRevision,
        "monitoring_tab_id": start.monitoringTabId, "fingerprint": fingerprint,
    }).mappings().one_or_none()
    if inserted:
        return session_response(inserted), True

    existing = owned_session(connection, owner, session_id)
    if existing["admission_fingerprint"] != fingerprint:
        raise SessionProblem(409, "session_conflict", "Session ID was used with different inputs")
    if existing["state"] == "ended":
        raise SessionProblem(409, "session_ended", "This session has ended")
    return session_response(existing), False


def finalize_session(connection: Connection, owner: UUID, session_id: UUID, end: Finalization) -> dict:
    existing = owned_session(connection, owner, session_id)
    fingerprint = finalization_fingerprint(end)
    stored = connection.execute(text("""
        SELECT finalization_fingerprint FROM rafiq_fixture.sessions
        WHERE id = :id AND driver_id = :owner
    """), {"id": session_id, "owner": owner}).scalar_one_or_none()
    if stored is not None:
        if stored != fingerprint:
            raise SessionProblem(409, "session_conflict", "Finalization ID was reused with different inputs")
        return session_response(existing)

    if existing["state"] == "ended":
        raise SessionProblem(409, "session_ended", "This session has ended")
    from fixture.sync import required_items_committed

    complete, last_durable = required_items_committed(connection, owner, session_id, end.requiredItemIds)
    if not complete:
        raise SessionProblem(409, "sync_incomplete", "Required session records are missing")
    if end.kind == "normal" and (end.endedAt is None or end.elapsedMs is None):
        raise SessionProblem(422, "validation_failed", "A normal end requires endedAt and elapsedMs")
    ended_at = end.endedAt or datetime.now(timezone.utc)
    updated = connection.execute(text("""
        UPDATE rafiq_fixture.sessions
        SET state = 'ended', ended_at = :ended_at, elapsed_ms = :elapsed_ms,
            finalization_fingerprint = :fingerprint, finalization_kind = :kind,
            last_durable_observation_ms = :last_durable
        WHERE id = :id AND driver_id = :owner AND finalization_fingerprint IS NULL
        RETURNING id, driver_id, started_at, ended_at, state, analytics_state,
                  last_durable_observation_ms, versions
    """), {
        "id": session_id, "owner": owner, "ended_at": ended_at, "elapsed_ms": end.elapsedMs,
        "fingerprint": fingerprint, "kind": end.kind, "last_durable": last_durable,
    }).mappings().one_or_none()
    if updated is None:
        current = owned_session(connection, owner, session_id)
        return session_response(current)
    return session_response(updated)


def list_sessions(connection: Connection, owner: UUID, limit: int = 20) -> list[dict]:
    rows = connection.execute(text("""
        SELECT id, started_at, ended_at, state, analytics_state, last_durable_observation_ms, versions
        FROM rafiq_fixture.sessions WHERE driver_id = :owner
        ORDER BY started_at DESC, id DESC LIMIT :limit
    """), {"owner": owner, "limit": limit}).mappings().all()
    return [session_response(row) for row in rows]


def session_context(connection: Connection, owner: UUID, accepted_version: str, session_id: UUID,
                    destination: Literal["session", "summary"]) -> SessionContext:
    row = owned_session(connection, owner, session_id)
    return SessionContext(
        destination=destination, accountId=owner, acceptedVersion=accepted_version,
        sessionId=session_id, deviceId=row["device_id"], state=row["state"],
    )
