"""MON-01 synthetic session admission, normal end and owner-scoped status."""

from datetime import datetime, timezone
import json
import re
from base64 import urlsafe_b64decode, urlsafe_b64encode
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.adoption import record_adoption_session_completion, scrub_adoption_session
from fixture.database import ADOPTION_SCHEMA_REVISIONS, schema_revision
from fixture.data_lifecycle import record_denial, session_eligibility, terminal_receipt
from fixture.recording_consent import admits_recording_revision, revision_token

Token = Annotated[str, Field(min_length=1, max_length=64)]
Label = Annotated[str, Field(min_length=1, max_length=64)]
# JSON request bodies carry UUID and timestamp values as strings. Keep the rest
# of each model strict while allowing the documented wire representation.
Uuid = Annotated[UUID, Field(strict=False)]
Moment = Annotated[datetime, Field(strict=False)]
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

    deviceId: Uuid
    startedAt: Moment
    versions: Versions
    readiness: Readiness
    consentRevision: Token
    monitoringTabId: Uuid

    @field_validator("startedAt")
    @classmethod
    def require_timezone(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("startedAt requires a UTC offset")
        return value


class Finalization(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    kind: Literal["normal", "interrupted"]
    endedAt: Moment | None = None
    elapsedMs: Annotated[int, Field(ge=0)] | None = None
    requiredItemIds: list[Uuid] = Field(min_length=1, max_length=10_000)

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
    operatingMode: Literal["stationary", "supervised"]
    syntheticDispatch: Literal[True] | None = None
    emergencyDispatch: Literal[True] | None = None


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
        "finalizationKind": row["finalization_kind"],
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


def owned_session(connection: Connection, owner: UUID, session_id: UUID, *, for_write: bool = False):
    # Sync and finalization take the same lock before reading or writing records.
    lock = "FOR NO KEY UPDATE" if for_write else ""
    row = connection.execute(text(f"""
        SELECT id, driver_id, device_id, started_at, ended_at, state, analytics_state,
               last_durable_observation_ms, versions, admission_fingerprint, finalization_kind,
               finalization_fingerprint, readiness, monitoring_tab_id
        FROM rafiq_fixture.sessions WHERE id = :id AND driver_id = :owner AND {session_eligibility()} {lock}
    """), {"id": session_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise SessionProblem(404, "resource_unavailable", "Session unavailable")
    return row


def admit_session(connection: Connection, owner: UUID, session_id: UUID, start: StartSession) -> tuple[dict, bool]:
    if terminal_receipt(connection, "session", session_id):
        raise SessionProblem(404, "resource_unavailable", "Session unavailable")
    validate_readiness(connection, owner, start)
    fingerprint = admission_fingerprint(session_id, owner, start)
    readiness_snapshot = start.readiness.model_dump()
    if start.readiness.recordingDecision == "granted":
        consent = connection.execute(text("""
            SELECT recording_revision, recording_settings FROM rafiq_fixture.driver_accounts WHERE id = :owner
        """), {"owner": owner}).mappings().one()
        readiness_snapshot["recordingBehaviors"] = (
            consent["recording_settings"]["behaviors"]
            if revision_token(consent["recording_revision"]) == start.consentRevision else []
        )
    inserted = connection.execute(text("""
        INSERT INTO rafiq_fixture.sessions (
            id, driver_id, device_id, started_at, versions, readiness, consent_revision,
            monitoring_tab_id, admission_fingerprint
        ) VALUES (
            :id, :owner, :device_id, :started_at, CAST(:versions AS jsonb), CAST(:readiness AS jsonb),
            :consent_revision, :monitoring_tab_id, :fingerprint
        ) ON CONFLICT (id) DO NOTHING
        RETURNING id, driver_id, started_at, ended_at, state, analytics_state,
                  last_durable_observation_ms, versions, admission_fingerprint, finalization_kind
    """), {
        "id": session_id, "owner": owner, "device_id": start.deviceId,
        "started_at": start.startedAt, "versions": start.versions.model_dump_json(),
        "readiness": canonical(readiness_snapshot), "consent_revision": start.consentRevision,
        "monitoring_tab_id": start.monitoringTabId, "fingerprint": fingerprint,
    }).mappings().one_or_none()
    if inserted:
        return session_response(inserted), True

    existing = owned_session(connection, owner, session_id)
    if existing["state"] == "ended":
        raise SessionProblem(409, "session_ended", "This session has ended")
    if existing["admission_fingerprint"] != fingerprint:
        raise SessionProblem(409, "session_conflict", "Session ID was used with different inputs")
    return session_response(existing), False


def delete_session(connection: Connection, owner: UUID, session_id: UUID) -> None:
    if terminal_receipt(connection, "session", session_id) == "deleted":
        return
    updated = connection.execute(text(f"""
        UPDATE rafiq_fixture.sessions SET deleted_at = clock_timestamp()
        WHERE id = :id AND driver_id = :owner AND {session_eligibility()}
        RETURNING id
    """), {"id": session_id, "owner": owner}).scalar_one_or_none()
    if updated is None:
        raise SessionProblem(404, "resource_unavailable", "Session unavailable")
    record_denial(connection, "session", session_id, owner)
    if schema_revision(connection, "api") in ADOPTION_SCHEMA_REVISIONS:
        scrub_adoption_session(connection, session_id)


def replay_finalization(row, fingerprint: str) -> dict | None:
    stored = row["finalization_fingerprint"]
    if stored is not None:
        if stored != fingerprint:
            raise SessionProblem(409, "session_conflict", "Finalization ID was reused with different inputs")
        return session_response(row)
    if row["state"] == "ended":
        raise SessionProblem(409, "session_ended", "This session has ended")
    return None


def finalize_session(connection: Connection, owner: UUID, session_id: UUID, end: Finalization) -> dict:
    existing = owned_session(connection, owner, session_id, for_write=True)
    fingerprint = finalization_fingerprint(end)
    replay = replay_finalization(existing, fingerprint)
    if replay is not None:
        return replay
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
        WHERE id = :id AND driver_id = :owner AND state <> 'ended' AND finalization_fingerprint IS NULL
        RETURNING id, driver_id, started_at, ended_at, state, analytics_state,
                  last_durable_observation_ms, versions, finalization_kind
    """), {
        "id": session_id, "owner": owner, "ended_at": ended_at, "elapsed_ms": last_durable if end.kind == "interrupted" else end.elapsedMs,
        "fingerprint": fingerprint, "kind": end.kind, "last_durable": last_durable,
    }).mappings().one_or_none()
    if updated is None:
        current = owned_session(connection, owner, session_id)
        replay = replay_finalization(current, fingerprint)
        if replay is not None:
            return replay
        raise SessionProblem(409, "session_conflict", "Finalization could not be committed")
    if schema_revision(connection, "api") in ADOPTION_SCHEMA_REVISIONS:
        record_adoption_session_completion(connection, owner, session_id, ended_at)
    return session_response(updated)


def list_sessions(connection: Connection, owner: UUID, limit: int = 25,
                  cursor: str | None = None,
                  *, analytics_states=None) -> tuple[list[dict], str | None]:
    """Newest-first owner page. The cursor is the last (started_at, id) pair."""
    bounds = {"owner": owner, "limit": limit + 1}
    before = ""
    if cursor:
        try:
            decoded = json.loads(urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
            before_at = datetime.fromisoformat(decoded["startedAt"])
            before_id = UUID(decoded["sessionId"])
        except (ValueError, KeyError, TypeError):
            raise SessionProblem(404, "resource_unavailable", "Session page unavailable") from None
        if before_at.tzinfo is None:
            raise SessionProblem(404, "resource_unavailable", "Session page unavailable")
        bounds.update({"before_at": before_at, "before_id": before_id})
        before = "AND (started_at, id) < (:before_at, :before_id)"
    rows = connection.execute(text(f"""
        SELECT id, started_at, ended_at, state, analytics_state, last_durable_observation_ms,
               versions, finalization_kind, finalization_fingerprint
        FROM rafiq_fixture.sessions WHERE driver_id = :owner AND {session_eligibility()} {before}
        ORDER BY started_at DESC, id DESC LIMIT :limit
    """), bounds).mappings().all()
    page = rows[:limit]
    next_cursor = None
    if len(rows) > limit:
        last = page[-1]
        next_cursor = urlsafe_b64encode(json.dumps({
            # Keep the exact database boundary even though the display uses milliseconds.
            "startedAt": last["started_at"].isoformat(), "sessionId": str(last["id"]),
        }, separators=(",", ":")).encode()).decode().rstrip("=")
    items = [session_response(row) for row in page]
    if analytics_states is not None:
        for item, state in zip(items, analytics_states(connection, owner, page), strict=True):
            item["analyticsState"] = state
    return items, next_cursor


def session_context(connection: Connection, owner: UUID, accepted_version: str, session_id: UUID,
                    destination: Literal["session", "summary"]) -> SessionContext:
    row = owned_session(connection, owner, session_id)
    return SessionContext(
        destination=destination, accountId=owner, acceptedVersion=accepted_version,
        sessionId=session_id, deviceId=row["device_id"], state=row["state"],
        operatingMode=row["readiness"].get("operatingMode", "stationary"),
    )
