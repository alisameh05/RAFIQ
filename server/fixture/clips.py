"""DAT-01 consented clip registration, transfer and quota lifecycle."""

from datetime import datetime, timedelta, timezone
import hashlib
import json
from math import isfinite
from struct import unpack
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.data_lifecycle import record_denial, session_eligibility, terminal_receipt
from fixture.recording_consent import admits_recording_revision, revision_token
from fixture.storage import StorageDenied, StorageUnavailable, SupabaseClipStorage

MAX_CLIP_BYTES = 20_000_000
MAX_CLIP_MS = 30_000
INITIAL_QUOTA_BYTES = 250_000_000

# JSON request bodies carry UUID and timestamp values as strings. Keep the rest
# of each model strict while allowing the documented wire representation.
Uuid = Annotated[UUID, Field(strict=False)]
Moment = Annotated[datetime, Field(strict=False)]


class IncidentAdmission(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    incidentId: Uuid
    behaviors: list[str] = Field(default_factory=list, max_length=30)


class ClipProblem(Exception):
    def __init__(self, status: int, code: str, title: str, *, committed_outcome: bool = False,
                 headers: dict[str, str] | None = None):
        self.committed_outcome = committed_outcome
        self.headers = headers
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
    row = connection.execute(text(f"""
        SELECT id FROM rafiq_fixture.sessions
        WHERE driver_id = :owner AND {session_eligibility()}
        ORDER BY started_at DESC, id DESC
        LIMIT 1
    """), {"owner": owner}).mappings().one_or_none()
    if row is None:
        raise ClipProblem(404, "resource_unavailable", "Session unavailable")
    return row["id"]


def register_incident(connection: Connection, owner: UUID, session_id: UUID, incident_id: UUID,
                      behaviors: list[str] | None = None, start_ms: int | None = None) -> None:
    session = connection.execute(text(f"""
        SELECT id FROM rafiq_fixture.sessions WHERE id = :session_id AND driver_id = :owner
          AND {session_eligibility()}
    """), {"session_id": session_id, "owner": owner}).mappings().one_or_none()
    if session is None:
        raise ClipProblem(404, "resource_unavailable", "Session unavailable")
    connection.execute(text("""
        INSERT INTO rafiq_fixture.session_incidents (id, driver_id, session_id, behaviors)
        VALUES (:incident_id, :owner, :session_id, CAST(:behaviors AS jsonb))
        ON CONFLICT (id) DO UPDATE SET behaviors = (
            SELECT coalesce(jsonb_agg(DISTINCT behavior ORDER BY behavior), '[]'::jsonb)
            FROM jsonb_array_elements_text(session_incidents.behaviors || EXCLUDED.behaviors) AS behavior
        )
        WHERE session_incidents.driver_id = :owner
          AND session_incidents.session_id = :session_id
    """), {"incident_id": incident_id, "owner": owner, "session_id": session_id,
          "behaviors": json.dumps(behaviors or [])})
    if start_ms is not None:
        connection.execute(text("""
            UPDATE rafiq_fixture.session_incidents AS i
            SET started_ms = :start_ms
            FROM rafiq_fixture.session_items AS item
            WHERE (i.id, i.driver_id, i.session_id) = (:incident_id, :owner, :session_id)
              AND (item.item_id, item.driver_id, item.session_id) = (i.id, i.driver_id, i.session_id)
              AND i.started_ms IS NULL AND item.kind = 'incident' AND :start_ms < item.end_ms
        """), {"incident_id": incident_id, "owner": owner, "session_id": session_id, "start_ms": start_ms})


def terminalize_expiry(connection: Connection, row):
    """Persist the terminal expiry outcome before callers block access."""
    if row["deleted_at"] is not None or row["expires_at"] > datetime.now(timezone.utc):
        return row
    if row["state"] == "unavailable" and row["unavailable_reason"] == "expired":
        return row
    expired = connection.execute(text("""
        UPDATE rafiq_fixture.clips SET
            state = 'unavailable', unavailable_reason = 'expired', content = NULL, content_sha256 = NULL
        WHERE id = :id AND deleted_at IS NULL AND expires_at <= statement_timestamp()
        RETURNING *
    """), {"id": row["id"]}).mappings().one_or_none()
    if expired is not None:
        return expired
    return connection.execute(text("SELECT * FROM rafiq_fixture.clips WHERE id = :id"),
                              {"id": row["id"]}).mappings().one()


def terminalize_clip(connection: Connection, clip_id: UUID, reason: str):
    return connection.execute(text("""
        UPDATE rafiq_fixture.clips SET
            state = 'unavailable', unavailable_reason = :reason,
            content = NULL, content_sha256 = NULL
        WHERE id = :id
        RETURNING *
    """), {"id": clip_id, "reason": reason}).mappings().one()


def replay_registration(connection: Connection, existing, owner: UUID, fingerprint: dict):
    if existing["driver_id"] != owner or existing["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    require_clip_session(connection, owner, existing["session_id"])
    if existing["registration"] != fingerprint:
        raise ClipProblem(409, "clip_conflict", "Clip ID was used with different metadata")
    # An identical retry converges on the current state, including terminal expiry.
    current = terminalize_expiry(connection, existing)
    if current["state"] == "pending":
        try:
            require_capture_source(connection, owner, current["incident_id"],
                                   current["registration"]["consentRevision"], current["captured_at"])
        except ClipProblem as error:
            if error.code == "incident_pending":
                raise
            current = terminalize_clip(connection, current["id"],
                                       "revoked" if error.code == "recording_consent_changed" else "ineligible")
    return clip_response(current), False


def require_capture_source(connection: Connection, owner: UUID, incident_id: UUID, capture_revision: str,
                           captured: datetime):
    source = connection.execute(text(f"""
        SELECT s.id, s.state, s.readiness, s.consent_revision, i.behaviors,
               EXISTS (SELECT 1 FROM rafiq_fixture.session_items AS item
                       WHERE item.item_id = i.id AND item.driver_id = i.driver_id
                         AND item.session_id = i.session_id AND item.kind = 'incident') AS durable_incident
        FROM rafiq_fixture.session_incidents AS i
        JOIN rafiq_fixture.sessions AS s ON s.id = i.session_id AND s.driver_id = i.driver_id
        WHERE i.id = :incident_id AND i.driver_id = :owner
          AND {session_eligibility('s')}
          AND s.started_at <= :captured AND (s.ended_at IS NULL OR :captured <= s.ended_at)
        FOR SHARE OF i, s
    """), {"incident_id": incident_id, "owner": owner, "captured": captured}).mappings().one_or_none()
    if source is None:
        raise ClipProblem(404, "resource_unavailable", "Incident unavailable")
    if not source["durable_incident"]:
        if source["state"] == "ended":
            raise ClipProblem(404, "resource_unavailable", "Incident unavailable")
        raise ClipProblem(409, "incident_pending", "The incident has not synchronized")
    if (source["readiness"]["recordingDecision"] != "granted" or source["consent_revision"] != capture_revision
            or not admits_recording_revision(connection, owner, capture_revision)):
        raise ClipProblem(409, "recording_consent_changed", "Recording consent changed")
    consent = connection.execute(text("""
        SELECT recording_revision, recording_settings FROM rafiq_fixture.driver_accounts WHERE id = :owner
    """), {"owner": owner}).mappings().one()
    current = consent["recording_settings"]["behaviors"]
    captured_behaviors = source["readiness"].get("recordingBehaviors")
    if captured_behaviors is None:
        captured_behaviors = current if revision_token(consent["recording_revision"]) == capture_revision else []
    if not set(source["behaviors"]).intersection(captured_behaviors, current):
        raise ClipProblem(409, "recording_category_changed", "The incident does not match eligible recording categories")
    return source["id"]


def require_clip_session(connection: Connection, owner: UUID, session_id: UUID):
    if not connection.execute(text(f"""
        SELECT 1 FROM rafiq_fixture.sessions WHERE id = :id AND driver_id = :owner AND {session_eligibility()}
    """), {"id": session_id, "owner": owner}).scalar_one_or_none():
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")


def register_clip(connection: Connection, owner: UUID, clip_id: UUID, body: ClipRegister) -> tuple[dict, bool]:
    captured = body.capturedAt.astimezone(timezone.utc)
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

    denial = terminal_receipt(connection, "clip", clip_id)
    if denial == "deleted":
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    now = connection.execute(text("SELECT clock_timestamp()")).scalar_one()
    expires = captured + timedelta(hours=24)
    if denial or not captured <= now < expires:
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")

    session_id = require_capture_source(connection, owner, body.incidentId, body.consentRevision, captured)
    if published_bytes(connection, owner) + body.byteLength > INITIAL_QUOTA_BYTES:
        raise ClipProblem(413, "public_clip_quota_exceeded", "The hosted clip quota is unavailable")
    if connection.execute(text("""
        SELECT 1 FROM rafiq_fixture.clips WHERE driver_id = :owner AND incident_id = :incident_id
        UNION ALL
        SELECT 1 FROM rafiq_fixture.lifecycle_events
        WHERE kind = 'clip' AND owner_id = :owner AND source_id = :incident_id
        LIMIT 1
    """), {"owner": owner, "incident_id": body.incidentId}).first():
        raise ClipProblem(409, "clip_conflict", "This incident already has a stable clip ID")

    inserted = connection.execute(text("""
        INSERT INTO rafiq_fixture.clips (
            id, driver_id, session_id, incident_id, captured_at, expires_at,
            duration_ms, byte_length, truncated, registration, state, unavailable_reason
        ) SELECT
            :id, :owner, :session_id, :incident_id, :captured_at, :expires_at,
            :duration_ms, :byte_length, :truncated, CAST(:registration AS jsonb),
            'pending', NULL
        WHERE :expires_at > clock_timestamp()
        ON CONFLICT (id) DO NOTHING
        RETURNING *
    """), {
        "id": clip_id, "owner": owner, "session_id": session_id, "incident_id": body.incidentId,
        "captured_at": captured, "expires_at": expires,
        "duration_ms": body.durationMs, "byte_length": body.byteLength,
        "truncated": body.truncated,
        "registration": json.dumps(fingerprint, sort_keys=True, separators=(",", ":")),
    }).mappings().one_or_none()
    if inserted is None:
        if expires <= connection.execute(text("SELECT clock_timestamp()")).scalar_one():
            raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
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


def read_vint(data: memoryview, offset: int, *, element_id: bool = False) -> tuple[int, int, bool]:
    if offset >= len(data) or not data[offset]:
        raise ValueError("Malformed EBML integer")
    width = 9 - data[offset].bit_length()
    end = offset + width
    if end > len(data) or (element_id and width > 4):
        raise ValueError("Truncated EBML integer")
    value = int.from_bytes(data[offset:end])
    if element_id:
        return value, end, False
    value &= (1 << (7 * width)) - 1
    return value, end, value == (1 << (7 * width)) - 1


def elements(data: memoryview, *, permit_streaming_segment: bool = False):
    offset = 0
    while offset < len(data):
        tag, offset, _ = read_vint(data, offset, element_id=True)
        size, offset, unknown = read_vint(data, offset)
        if unknown and not (permit_streaming_segment and tag == 0x18538067):
            raise ValueError("Unknown EBML element size")
        end = len(data) if unknown else offset + size
        if end > len(data):
            raise ValueError("Incomplete EBML element")
        yield tag, data[offset:end]
        offset = end


def fields(data: memoryview) -> dict[int, memoryview]:
    result = {}
    for tag, value in elements(data):
        if tag in (0xEC, 0xBF):  # Void and CRC-32
            continue
        if tag in result:
            raise ValueError("Duplicate EBML field")
        result[tag] = value
    return result


def media_duration(data: bytes) -> float:
    outer = elements(memoryview(data), permit_streaming_segment=True)
    header, segment = next(outer, (0, None)), next(outer, (0, None))
    if header[0] != 0x1A45DFA3 or segment[0] != 0x18538067 or next(outer, None) is not None:
        raise ValueError("Invalid WebM document")
    if fields(header[1]).get(0x4282) != b"webm":
        raise ValueError("Invalid WebM document type")

    timecode_scale = 0
    duration = 0.0
    track_number = 0
    first_frame = True
    for tag, value in elements(segment[1]):
        if tag == 0x1549A966:
            if timecode_scale:
                raise ValueError("Duplicate WebM segment information")
            info = fields(value)
            timecode_scale = int.from_bytes(info.get(0x2AD7B1, b"\x0f\x42\x40"))
            duration_bytes = info[0x4489]
            duration = unpack({4: ">f", 8: ">d"}[len(duration_bytes)], duration_bytes)[0]
            duration *= timecode_scale / 1_000_000
            if not isfinite(duration) or timecode_scale <= 0 or not 0 < duration <= MAX_CLIP_MS:
                raise ValueError("Invalid WebM duration")
        elif tag == 0x1654AE6B:
            if not timecode_scale or track_number:
                raise ValueError("Unexpected WebM track list")
            entry = fields(fields(value)[0xAE])
            if entry.get(0x86) != b"V_VP8" or int.from_bytes(entry[0x83]) != 1:
                raise ValueError("Expected exactly one VP8 video track")
            track_number = int.from_bytes(entry[0xD7])
            if not track_number:
                raise ValueError("Missing WebM track number")
        elif tag == 0x1F43B675:
            if not track_number:
                raise ValueError("Missing WebM tracks")
            timestamp = None
            for child, payload in elements(value):
                if child == 0xE7 and timestamp is None:
                    timestamp = int.from_bytes(payload)
                elif child == 0xA3 and timestamp is not None:
                    track, offset, unknown = read_vint(payload, 0)
                    if unknown or track != track_number or len(payload) < offset + 4 or payload[offset + 2] & 0x06:
                        raise ValueError("Unexpected WebM block")
                    offset_ms = int.from_bytes(payload[offset:offset + 2], signed=True)
                    time_ms = (timestamp + offset_ms) * timecode_scale / 1_000_000
                    if not 0 <= time_ms <= duration:
                        raise ValueError("WebM block outside clip window")
                    if first_frame:
                        if not payload[offset + 2] & 0x80 or payload[offset + 6:offset + 9] != b"\x9d\x01\x2a":
                            raise ValueError("Expected an initial VP8 keyframe")
                        first_frame = False
                elif child not in (0xEC, 0xBF):
                    raise ValueError("Unexpected WebM cluster element")
        elif tag not in (0xEC, 0xBF, 0x114D9B74, 0x1C53BB6B, 0x1254C367):
            raise ValueError("Unexpected WebM segment element")
    if first_frame:
        raise ValueError("Missing WebM frames")
    return duration


def validate_webm(data: bytes, declared_duration_ms: int | None = None) -> bool:
    try:
        duration = media_duration(data)
    except (KeyError, ValueError, OverflowError):
        return False
    return declared_duration_ms is None or abs(duration - declared_duration_ms) <= 1


def published_bytes(connection: Connection, owner: UUID) -> int:
    return connection.execute(text(f"""
        SELECT coalesce(sum(byte_length), 0)
        FROM rafiq_fixture.clips
        WHERE driver_id = :owner AND deleted_at IS NULL AND state = 'available'
          AND expires_at > statement_timestamp()
          AND session_id IN (SELECT id FROM rafiq_fixture.sessions WHERE {session_eligibility()})
    """), {"owner": owner}).scalar_one()


def upload_clip(connection: Connection, owner: UUID, clip_id: UUID, content_type: str, data: bytes,
                *, storage: SupabaseClipStorage | None = None) -> dict:
    row = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips WHERE id = :id
    """), {"id": clip_id}).mappings().one_or_none()
    if row is None or row["driver_id"] != owner:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    require_clip_session(connection, owner, row["session_id"])
    if row["state"] == "unavailable" and row["unavailable_reason"] == "expired":
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    if row["state"] == "unavailable":
        return clip_response(row)
    failure = None
    if content_type.split(";", 1)[0].strip().lower() != "video/webm":
        failure = (415, "unsupported_media", "A video-only WebM clip is required")
    elif len(data) > MAX_CLIP_BYTES:
        failure = (413, "clip_too_large", "The clip exceeds 20 MB")
    elif len(data) != row["byte_length"]:
        failure = (422, "media_length_mismatch", "Declared and actual clip lengths differ")
    elif not validate_webm(data, row["duration_ms"]):
        failure = (422, "invalid_media", "The clip must contain WebM/VP8 with no audio")
    digest = hashlib.sha256(data).digest()

    # Match registration's owner lock order and serialize the owner's quota only.
    connection.execute(text("SELECT id FROM rafiq_fixture.driver_accounts WHERE id = :owner FOR UPDATE"),
                       {"owner": owner})
    current = connection.execute(text("""
        SELECT * FROM rafiq_fixture.clips WHERE id = :id FOR UPDATE
    """), {"id": clip_id}).mappings().one_or_none()
    if current is None or current["driver_id"] != owner:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if current["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    require_clip_session(connection, owner, current["session_id"])
    if current["state"] == "unavailable" and current["unavailable_reason"] == "expired":
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired")
    if current["expires_at"] <= datetime.now(timezone.utc):
        terminalize_expiry(connection, current)
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired", committed_outcome=True)
    if current["state"] == "unavailable":
        return clip_response(current)
    if current["published_at"] is None:
        try:
            require_capture_source(connection, owner, current["incident_id"],
                                   current["registration"]["consentRevision"], current["captured_at"])
        except ClipProblem as error:
            terminalize_clip(connection, clip_id, "revoked" if error.code == "recording_consent_changed" else "ineligible")
            raise ClipProblem(error.status, error.code, error.title, committed_outcome=True) from None
    if current["published_at"] is not None:
        if bytes(current["content_sha256"] or b"") != digest:
            raise ClipProblem(409, "clip_conflict", "The stable clip ID was used with different bytes")
        return clip_response(current)

    if failure:
        terminalize_clip(connection, clip_id, "ineligible")
        raise ClipProblem(*failure, committed_outcome=True)
    if published_bytes(connection, owner) + len(data) > INITIAL_QUOTA_BYTES:
        terminalize_clip(connection, clip_id, "storageLimit")
        raise ClipProblem(413, "public_clip_quota_exceeded", "The hosted clip quota is unavailable",
                          committed_outcome=True)

    if storage is not None:
        try:
            storage.put_clip(owner, current["session_id"], clip_id, data)
        except (StorageDenied, StorageUnavailable):
            raise ClipProblem(503, "clip_storage_unavailable", "Clip storage is unavailable") from None

    updated = connection.execute(text(f"""
        UPDATE rafiq_fixture.clips SET
            content = :content,
            content_sha256 = :digest,
            published_at = now(),
            expires_at = captured_at + interval '168 hours',
            state = 'available',
            unavailable_reason = NULL
        WHERE id = :id AND driver_id = :owner
          AND deleted_at IS NULL AND expires_at > statement_timestamp() AND published_at IS NULL
          AND EXISTS (SELECT 1 FROM rafiq_fixture.sessions AS s WHERE s.id = clips.session_id
              AND {session_eligibility('s')})
        RETURNING *
    """), {"content": None if storage is not None else data, "digest": digest, "id": clip_id, "owner": owner}).mappings().one_or_none()
    if updated is None:
        if storage is not None:
            try:
                storage.delete_clip(owner, current["session_id"], clip_id)
            except (StorageDenied, StorageUnavailable):
                pass
        require_clip_session(connection, owner, current["session_id"])
        expired = terminalize_expiry(connection, current)
        if expired["unavailable_reason"] == "expired":
            raise ClipProblem(410, "capture_expired", "The eligible capture window has expired", committed_outcome=True)
        raise ClipProblem(409, "clip_conflict", "The clip state changed")
    return clip_response(updated)


def get_clip(connection: Connection, owner: UUID, clip_id: UUID) -> dict:
    row = connection.execute(text(f"""
        SELECT c.id, c.session_id, c.incident_id, c.captured_at, c.expires_at, c.duration_ms,
               c.byte_length, c.truncated, c.state, c.unavailable_reason, c.deleted_at
        FROM rafiq_fixture.clips AS c
        JOIN rafiq_fixture.sessions AS s ON (s.id, s.driver_id) = (c.session_id, c.driver_id)
        JOIN rafiq_fixture.session_incidents AS i
          ON (i.id, i.session_id, i.driver_id) = (c.incident_id, c.session_id, c.driver_id)
        WHERE c.id = :id AND c.driver_id = :owner AND c.deleted_at IS NULL
          AND {session_eligibility('s')}
    """), {"id": clip_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    row = terminalize_expiry(connection, row)
    if row["deleted_at"] is not None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    if row["unavailable_reason"] == "expired":
        raise ClipProblem(410, "capture_expired", "The eligible capture window has expired", committed_outcome=True)
    return clip_response(row)


def delete_clip(connection: Connection, owner: UUID, clip_id: UUID) -> UUID | None:
    if terminal_receipt(connection, "clip", clip_id) == "deleted":
        return None
    row = connection.execute(text(f"""
        UPDATE rafiq_fixture.clips AS c SET deleted_at = clock_timestamp(),
            content = NULL, content_sha256 = NULL, state = 'unavailable', unavailable_reason = 'deleted'
        FROM rafiq_fixture.sessions AS s
        WHERE c.id = :id AND c.driver_id = :owner AND c.deleted_at IS NULL AND c.expires_at > statement_timestamp()
          AND (s.id, s.driver_id) = (c.session_id, c.driver_id) AND {session_eligibility('s')}
        RETURNING c.incident_id, c.session_id
    """), {"id": clip_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise ClipProblem(404, "resource_unavailable", "Clip unavailable")
    record_denial(connection, "clip", clip_id, owner, source=row["incident_id"])
    return row["session_id"]
