"""DAT-01 consented clip registration, transfer and quota lifecycle."""

from datetime import datetime, timedelta, timezone
import hashlib
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.recording_consent import admits_recording_revision

MAX_CLIP_BYTES = 20 * 1024 * 1024
MAX_CLIP_MS = 30_000
LOCAL_CLIP_LIMIT = 20
LOCAL_QUOTA_BYTES = 100 * 1024 * 1024
PUBLIC_QUOTA_BYTES = 500 * 1024 * 1024


class ClipProblem(Exception):
    def __init__(self, status: int, code: str, title: str):
        self.status = status
        self.code = code
        self.title = title


class ClipRegister(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    incidentId: UUID
    consentRevision: str = Field(min_length=1, max_length=64)
    capturedAt: datetime
    durationMs: int = Field(ge=1, le=MAX_CLIP_MS)
    byteLength: int = Field(ge=1, le=MAX_CLIP_BYTES)
    truncated: StrictBool

    @field_validator("capturedAt")
    @classmethod
    def require_timezone(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("capturedAt requires a UTC offset")
        return value


def utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def clip_response(row) -> dict:
    return {
        "clipId": str(row["id"]),
        "sessionId": str(row["session_id"]),
        "incidentId": str(row["incident_id"]),
        "capturedAt": utc(row["captured_at"]),
        "expiresAt": utc(row["expires_at"]),
        "durationMs": row["duration_ms"],
        "byteLength": row["byte_length"],
        "truncated": row["truncated"],
        "state": row["state"],
        "unavailableReason": row["unavailable_reason"],
    }


def current_owned_session(connection: Connection, owner: UUID):
    row = connection.execute(text("""
        SELECT id FROM rafiq_fixture.sessions
        WHERE driver_id = :owner
        ORDER BY started_at DESC, id DESC
        LIMIT 1
    """), {"owner": owner}).mappings().one_or_none()
    if row is None:
        raise ClipProblem(404, "resource_unavailable", "Session unavailable")
    return row["id"]


def register_clip(connection: Connection, owner: UUID, clip_id: UUID, body: ClipRegister) -> tuple[dict, bool]:
    captured = body.capturedAt.astimezone(timezone.utc)
    now = datetime.now(timezone.utc)
    if captured > now or now - captured > timedelta(hours=24):
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")

    session_id = current_owned_session(connection, owner)
    connection.execute(text("SELECT id FROM rafiq_fixture.driver_accounts WHERE id = :owner FOR UPDATE"), {"owner": owner})
    if not admits_recording_revision(connection, owner, body.consentRevision):
        raise ClipProblem(409, "recording_consent_changed", "Recording consent changed")

    fingerprint = {
        "incidentId": str(body.incidentId), "consentRevision": body.consentRevision,
        "capturedAt": utc(captured), "durationMs": body.durationMs,
        "byteLength": body.byteLength, "truncated": body.truncated,
    }

    existing = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips
        WHERE id = :id
    """), {"id": clip_id}).mappings().one_or_none()
    if existing:
        if existing["driver_id"] != owner:
            raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
        import json
        if existing["registration"] != fingerprint:
            raise ClipProblem(409, "clip_conflict", "Clip ID was used with different metadata")
        return clip_response(existing), False

    counts = connection.execute(text("""
        SELECT count(*) AS clip_count, coalesce(sum(byte_length), 0) AS byte_count
        FROM rafiq_fixture.clips
        WHERE driver_id = :owner AND deleted_at IS NULL AND expires_at > now()
    """), {"owner": owner}).mappings().one()
    unavailable = counts["clip_count"] >= LOCAL_CLIP_LIMIT or counts["byte_count"] + body.byteLength > LOCAL_QUOTA_BYTES

    row = connection.execute(text("""
        INSERT INTO rafiq_fixture.clips (
            id, driver_id, session_id, incident_id, captured_at, expires_at,
            duration_ms, byte_length, truncated, registration, state, unavailable_reason
        ) VALUES (
            :id, :owner, :session_id, :incident_id, :captured_at, :expires_at,
            :duration_ms, :byte_length, :truncated, CAST(:registration AS jsonb),
            :state, :unavailable_reason
        ) RETURNING *
    """), {
        "id": clip_id, "owner": owner, "session_id": session_id, "incident_id": body.incidentId,
        "captured_at": captured, "expires_at": captured + timedelta(hours=24),
        "duration_ms": body.durationMs, "byte_length": body.byteLength,
        "truncated": body.truncated,
        "registration": __import__("json").dumps(fingerprint, sort_keys=True, separators=(",", ":")),
        "state": "unavailable" if unavailable else "pending",
        "unavailable_reason": "quota" if unavailable else None,
    }).mappings().one()
    return clip_response(row), True


def validate_webm(data: bytes) -> bool:
    if len(data) < 16:
        return False
    if not data.startswith(b"\x1a\x45\xdf\xa3"):
        return False
    if b"V_VP8" not in data and b"VP8" not in data:
        return False
    if any(marker in data for marker in (b"A_VORBIS", b"A_OPUS", b"A_MPEG", b"A_PCM")):
        return False
    return True


def upload_clip(connection: Connection, owner: UUID, clip_id: UUID, content_type: str, data: bytes) -> dict:
    row = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips WHERE id = :id
    """), {"id": clip_id}).mappings().one_or_none()
    if row is None or row["driver_id"] != owner:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["expires_at"] <= datetime.now(timezone.utc) or row["deleted_at"] is not None:
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    capture_revision = row["registration"]["consentRevision"]
    if not admits_recording_revision(connection, owner, capture_revision):
        raise ClipProblem(409, "recording_consent_changed", "Recording consent changed")
    if row["state"] == "unavailable":
        return clip_response(row)
    if content_type.split(";", 1)[0].strip().lower() != "video/webm":
        raise ClipProblem(415, "unsupported_media", "A video-only WebM clip is required")
    if len(data) > MAX_CLIP_BYTES:
        raise ClipProblem(413, "clip_too_large", "The clip exceeds 20 MB")
    if len(data) != row["byte_length"]:
        raise ClipProblem(422, "media_length_mismatch", "Declared and actual clip lengths differ")
    if not validate_webm(data):
        raise ClipProblem(422, "invalid_media", "The clip must contain WebM/VP8 with no audio")

    digest = hashlib.sha256(data).digest()
    if row["published_at"] is not None:
        if bytes(row["content_sha256"] or b"") != digest:
            raise ClipProblem(409, "clip_conflict", "The stable clip ID was used with different bytes")
        return clip_response(row)

    if row["state"] == "pending":
        updated = connection.execute(text("""
            UPDATE rafiq_fixture.clips SET
                content = :content,
                content_sha256 = :digest,
                published_at = now(),
                expires_at = now() + interval '7 days',
                state = 'available',
                unavailable_reason = NULL
            WHERE id = :id AND driver_id = :owner
            RETURNING *
        """), {"content": data, "digest": digest, "id": clip_id, "owner": owner}).mappings().one()
        return clip_response(updated)
    raise ClipProblem(409, "clip_conflict", "The clip state changed")


def get_clip(connection: Connection, owner: UUID, clip_id: UUID) -> dict:
    row = connection.execute(text("SELECT * FROM rafiq_fixture.clips WHERE id = :id"), {"id": clip_id}).mappings().one_or_none()
    if row is None or row["driver_id"] != owner or row["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["expires_at"] <= datetime.now(timezone.utc):
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    return clip_response(row)


def delete_clip(connection: Connection, owner: UUID, clip_id: UUID) -> None:
    connection.execute(text("""
        UPDATE rafiq_fixture.clips SET deleted_at = now(), content = NULL, state = 'unavailable',
            unavailable_reason = 'deleted'
        WHERE id = :id AND driver_id = :owner
    """), {"id": clip_id, "owner": owner})
