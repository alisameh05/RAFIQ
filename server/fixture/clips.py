"""DAT-01 consented clip registration, transfer and quota lifecycle."""

from datetime import datetime, timedelta, timezone
import hashlib
import json
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.recording_consent import admits_recording_revision

MAX_CLIP_BYTES = 20_000_000
MAX_CLIP_MS = 30_000
LOCAL_CLIP_LIMIT = 20
LOCAL_QUOTA_BYTES = 100_000_000
PUBLIC_QUOTA_BYTES = 500_000_000
# Serializes publication so concurrent transfers cannot both observe the same
# free capacity.
CLIP_PUBLICATION_LOCK = 760_013

# JSON request bodies carry UUID and timestamp values as strings. Keep the rest
# of each model strict while allowing the documented wire representation.
Uuid = Annotated[UUID, Field(strict=False)]
Moment = Annotated[datetime, Field(strict=False)]


class IncidentAdmission(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    incidentId: Uuid
    behaviors: list[str] = Field(default_factory=list, max_length=30)


class ClipProblem(Exception):
    def __init__(self, status: int, code: str, title: str):
        self.status = status
        self.code = code
        self.title = title


class ClipRegister(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    incidentId: Uuid
    consentRevision: str = Field(min_length=1, max_length=64)
    capturedAt: Moment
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


def register_incident(connection: Connection, owner: UUID, session_id: UUID, incident_id: UUID,
                      behaviors: list[str] | None = None) -> None:
    session = connection.execute(text("""
        SELECT id FROM rafiq_fixture.sessions WHERE id = :session_id AND driver_id = :owner
    """), {"session_id": session_id, "owner": owner}).mappings().one_or_none()
    if session is None:
        raise ClipProblem(404, "resource_unavailable", "Session unavailable")
    connection.execute(text("""
        INSERT INTO rafiq_fixture.session_incidents (id, driver_id, session_id, behaviors)
        VALUES (:incident_id, :owner, :session_id, CAST(:behaviors AS jsonb))
        ON CONFLICT (id) DO UPDATE SET behaviors = EXCLUDED.behaviors
        WHERE session_incidents.driver_id = :owner
          AND session_incidents.session_id = :session_id
    """), {"incident_id": incident_id, "owner": owner, "session_id": session_id,
          "behaviors": __import__("json").dumps(behaviors or [])})


def terminalize_expiry(connection: Connection, row):
    """Persist the terminal expiry outcome before callers block access."""
    if row["deleted_at"] is not None or row["expires_at"] > datetime.now(timezone.utc):
        return row
    if row["state"] == "unavailable" and row["unavailable_reason"] == "expired":
        return row
    return connection.execute(text("""
        UPDATE rafiq_fixture.clips SET
            state = 'unavailable', unavailable_reason = 'expired',
            content = NULL, content_sha256 = NULL
        WHERE id = :id
        RETURNING *
    """), {"id": row["id"]}).mappings().one()


def replay_registration(connection: Connection, existing, owner: UUID, fingerprint: dict):
    if existing["driver_id"] != owner:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if existing["registration"] != fingerprint:
        raise ClipProblem(409, "clip_conflict", "Clip ID was used with different metadata")
    # An identical retry converges on the current state, including terminal expiry.
    return clip_response(terminalize_expiry(connection, existing)), False


def register_clip(connection: Connection, owner: UUID, clip_id: UUID, body: ClipRegister) -> tuple[dict, bool]:
    captured = body.capturedAt.astimezone(timezone.utc)
    now = datetime.now(timezone.utc)
    fingerprint = {
        "incidentId": str(body.incidentId), "consentRevision": body.consentRevision,
        "capturedAt": utc(captured), "durationMs": body.durationMs,
        "byteLength": body.byteLength, "truncated": body.truncated,
    }

    # Serialize registrations and quota accounting for one driver. The existing
    # lookup comes first so identical retries still converge after capture expiry.
    connection.execute(text("SELECT id FROM rafiq_fixture.driver_accounts WHERE id = :owner FOR UPDATE"),
                       {"owner": owner})
    existing = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips WHERE id = :id
    """), {"id": clip_id}).mappings().one_or_none()
    if existing:
        return replay_registration(connection, existing, owner, fingerprint)

    if captured > now or now - captured > timedelta(hours=24):
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")

    owned_incident = connection.execute(text("""
        SELECT session_id, behaviors FROM rafiq_fixture.session_incidents
        WHERE id = :incident_id AND driver_id = :owner
    """), {"incident_id": body.incidentId, "owner": owner}).mappings().one_or_none()
    if owned_incident is None:
        raise ClipProblem(404, "resource_unavailable", "Incident unavailable")
    session_id = owned_incident["session_id"]
    owned_session = connection.execute(text("""
        SELECT id FROM rafiq_fixture.sessions
        WHERE id = :session_id AND driver_id = :owner
    """), {"session_id": session_id, "owner": owner}).mappings().one_or_none()
    if owned_session is None:
        raise ClipProblem(404, "resource_unavailable", "Session unavailable")
    if not admits_recording_revision(connection, owner, body.consentRevision):
        raise ClipProblem(409, "recording_consent_changed", "Recording consent changed")

    consent = connection.execute(text("""
        SELECT recording_settings FROM rafiq_fixture.driver_accounts WHERE id = :owner
    """), {"owner": owner}).mappings().one_or_none()
    if consent is None:
        raise ClipProblem(409, "recording_consent_changed", "Recording consent changed")
    selected = set(consent["recording_settings"]["behaviors"])
    incident_behaviors = set(owned_incident["behaviors"] or [])
    if not incident_behaviors or incident_behaviors.isdisjoint(selected):
        raise ClipProblem(409, "recording_category_changed", "The incident does not match eligible recording categories")

    counts = connection.execute(text("""
        SELECT count(*) AS clip_count, coalesce(sum(byte_length), 0) AS byte_count
        FROM rafiq_fixture.clips
        WHERE driver_id = :owner AND deleted_at IS NULL AND expires_at > now()
          AND state <> 'unavailable'
    """), {"owner": owner}).mappings().one()
    unavailable = counts["clip_count"] >= LOCAL_CLIP_LIMIT or counts["byte_count"] + body.byteLength > LOCAL_QUOTA_BYTES

    inserted = connection.execute(text("""
        INSERT INTO rafiq_fixture.clips (
            id, driver_id, session_id, incident_id, captured_at, expires_at,
            duration_ms, byte_length, truncated, registration, state, unavailable_reason
        ) VALUES (
            :id, :owner, :session_id, :incident_id, :captured_at, :expires_at,
            :duration_ms, :byte_length, :truncated, CAST(:registration AS jsonb),
            :state, :unavailable_reason
        )
        ON CONFLICT (id) DO NOTHING
        RETURNING *
    """), {
        "id": clip_id, "owner": owner, "session_id": session_id, "incident_id": body.incidentId,
        "captured_at": captured, "expires_at": captured + timedelta(hours=24),
        "duration_ms": body.durationMs, "byte_length": body.byteLength,
        "truncated": body.truncated,
        "registration": json.dumps(fingerprint, sort_keys=True, separators=(",", ":")),
        "state": "unavailable" if unavailable else "pending",
        "unavailable_reason": "storageLimit" if unavailable else None,
    }).mappings().one_or_none()
    if inserted is None:
        # Another driver inserted the same stable ID first. Resolve it as a
        # replay for this owner or as a hidden cross-owner resource.
        existing = connection.execute(text("""
            SELECT * FROM rafiq_fixture.clips WHERE id = :id
        """), {"id": clip_id}).mappings().one_or_none()
        if existing is None:
            # The stable ID is taken by a row outside this owner's RLS scope.
            raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
        return replay_registration(connection, existing, owner, fingerprint)
    return clip_response(inserted), True


def read_vint(data: bytes, offset: int) -> tuple[int, int] | None:
    if offset >= len(data):
        return None
    first = data[offset]
    width = 0
    for candidate in range(1, 9):
        if first & (0x80 >> (candidate - 1)):
            width = candidate
            break
    if width == 0:
        return None
    if offset + width > len(data):
        return None
    mask = (1 << (8 - width)) - 1
    value = first & mask
    for byte in data[offset + 1:offset + width]:
        value = (value << 8) | byte
    return value, offset + width


def find_element(data: bytes, element_id: bytes, start: int = 0) -> bytes | None:
    offset = start
    while offset < len(data):
        if data[offset:offset + len(element_id)] == element_id:
            size_info = read_vint(data, offset + len(element_id))
            if size_info is None:
                return None
            size, payload_offset = size_info
            if payload_offset + size > len(data):
                return None
            return data[payload_offset:payload_offset + size]
        offset += 1
    return None


def parse_webm_duration_ms(data: bytes) -> int | None:
    if not data.startswith(b"\x1a\x45\xdf\xa3"):
        return None
    duration_payload = find_element(data, b"\x44\x89")
    if duration_payload is None or len(duration_payload) not in (4, 8):
        return None
    import struct
    if len(duration_payload) == 4:
        duration_ms = struct.unpack(">f", duration_payload)[0]
    else:
        duration_ms = struct.unpack(">d", duration_payload)[0]
    if duration_ms < 0:
        return None
    return round(duration_ms)


def validate_webm(data: bytes, declared_duration_ms: int | None = None) -> bool:
    if len(data) < 16 or not data.startswith(b"\x1a\x45\xdf\xa3"):
        return False
    if b"\x18\x53\x80\x67" not in data:
        return False
    tracks = find_element(data, b"\x16\x54\xae\x6b")
    if tracks is None:
        tracks = data
    track_count = tracks.count(b"\xD7\x81")
    if track_count == 0:
        return False
    if b"\x83\x81\x02" in tracks or b"A_VORBIS" in tracks or b"A_OPUS" in tracks:
        return False
    if b"V_VP8" not in tracks:
        return False
    duration_ms = parse_webm_duration_ms(data)
    if duration_ms is None:
        return False
    # The 30-second cap is immutable: declared length trimming cannot admit a
    # longer container just because it falls inside the mismatch tolerance.
    if duration_ms > MAX_CLIP_MS:
        return False
    if declared_duration_ms is not None:
        tolerance_ms = 250
        if abs(duration_ms - declared_duration_ms) > tolerance_ms:
            return False
    return True


def upload_clip(connection: Connection, owner: UUID, clip_id: UUID, content_type: str, data: bytes) -> dict:
    row = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips WHERE id = :id
    """), {"id": clip_id}).mappings().one_or_none()
    if row is None or row["driver_id"] != owner:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["state"] == "unavailable" and row["unavailable_reason"] == "expired":
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    if row["expires_at"] <= datetime.now(timezone.utc):
        terminalize_expiry(connection, row)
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
    if not validate_webm(data, row["duration_ms"]):
        raise ClipProblem(422, "invalid_media", "The clip must contain WebM/VP8 with no audio")

    digest = hashlib.sha256(data).digest()
    if row["published_at"] is not None:
        if bytes(row["content_sha256"] or b"") != digest:
            raise ClipProblem(409, "clip_conflict", "The stable clip ID was used with different bytes")
        return clip_response(row)

    # One publication lock plus a fresh row read makes quota and lifecycle
    # decisions atomic across concurrent transfers and same-ID races.
    connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": CLIP_PUBLICATION_LOCK})
    current = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips WHERE id = :id FOR UPDATE
    """), {"id": clip_id}).mappings().one_or_none()
    if current is None or current["driver_id"] != owner:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if current["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if current["state"] == "unavailable" and current["unavailable_reason"] == "expired":
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    if current["expires_at"] <= datetime.now(timezone.utc):
        terminalize_expiry(connection, current)
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    if not admits_recording_revision(connection, owner, current["registration"]["consentRevision"]):
        raise ClipProblem(409, "recording_consent_changed", "Recording consent changed")
    if current["state"] == "unavailable":
        return clip_response(current)
    if current["published_at"] is not None:
        if bytes(current["content_sha256"] or b"") != digest:
            raise ClipProblem(409, "clip_conflict", "The stable clip ID was used with different bytes")
        return clip_response(current)

    # Hosted storage is bounded per driver, so keep the aggregate owner-scoped.
    public_count = connection.execute(text("""
        SELECT coalesce(sum(byte_length), 0) AS byte_count
        FROM rafiq_fixture.clips
        WHERE driver_id = :owner AND deleted_at IS NULL AND state = 'available'
    """), {"owner": owner}).mappings().one()
    if public_count["byte_count"] + len(data) > PUBLIC_QUOTA_BYTES:
        raise ClipProblem(413, "public_clip_quota_exceeded", "The hosted clip quota is unavailable")

    updated = connection.execute(text("""
        UPDATE rafiq_fixture.clips SET
            content = :content,
            content_sha256 = :digest,
            published_at = now(),
            expires_at = now() + interval '7 days',
            state = 'available',
            unavailable_reason = NULL
        WHERE id = :id AND driver_id = :owner
          AND deleted_at IS NULL AND expires_at > now() AND published_at IS NULL
        RETURNING *
    """), {"content": data, "digest": digest, "id": clip_id, "owner": owner}).mappings().one_or_none()
    if updated is None:
        raise ClipProblem(409, "clip_conflict", "The clip state changed")
    return clip_response(updated)


def get_clip(connection: Connection, owner: UUID, clip_id: UUID) -> dict:
    row = connection.execute(text("SELECT * FROM rafiq_fixture.clips WHERE id = :id"), {"id": clip_id}).mappings().one_or_none()
    if row is None or row["driver_id"] != owner or row["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["expires_at"] <= datetime.now(timezone.utc):
        terminalize_expiry(connection, row)
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    return clip_response(row)


def delete_clip(connection: Connection, owner: UUID, clip_id: UUID) -> None:
    connection.execute(text("""
        UPDATE rafiq_fixture.clips SET deleted_at = now(), content = NULL, content_sha256 = NULL,
            state = 'unavailable', unavailable_reason = 'deleted'
        WHERE id = :id AND driver_id = :owner
    """), {"id": clip_id, "owner": owner})
