"""DAT-02 owner-scoped clip metadata and private PostgreSQL media reads."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.clips import MAX_CLIP_BYTES, ClipProblem, clip_response, utc
from fixture.data_lifecycle import SESSION_RETENTION, session_eligibility
from fixture.storage import StorageDenied, StorageUnavailable, SupabaseClipStorage

CLIP_SOURCE = f"""
    FROM rafiq_fixture.clips AS c
    JOIN rafiq_fixture.sessions AS s ON (s.id, s.driver_id) = (c.session_id, c.driver_id)
    JOIN rafiq_fixture.session_incidents AS i
      ON (i.id, i.session_id, i.driver_id) = (c.incident_id, c.session_id, c.driver_id)
    JOIN rafiq_fixture.session_items AS item
      ON (item.item_id, item.session_id, item.driver_id) = (i.id, i.session_id, i.driver_id)
      AND item.kind = 'incident'
    WHERE c.driver_id = :owner AND c.deleted_at IS NULL
      AND {session_eligibility('s')}
"""

METADATA = f"""
    c.id, c.session_id, c.incident_id, c.captured_at,
    LEAST(c.expires_at, s.ended_at + {SESSION_RETENTION}) AS expires_at, c.duration_ms, c.byte_length,
    c.truncated, c.state, c.unavailable_reason, i.behaviors, s.started_at AS session_started_at,
    s.started_at + i.started_ms * interval '1 millisecond' AS incident_started_at,
    s.started_at + item.end_ms * interval '1 millisecond' AS incident_ended_at
"""

SINGLE_RANGE = re.compile(r"bytes=([0-9]*)-([0-9]*)", re.ASCII | re.IGNORECASE)
BEHAVIORS = ("drowsiness", "distraction", "phoneUse", "eating", "drinking", "reaching")


def unavailable():
    return ClipProblem(404, "resource_unavailable", "Clip unavailable")


def playback_metadata(row):
    return {
        **clip_response(row),
        "behaviors": [behavior for behavior in row["behaviors"] if behavior in BEHAVIORS],
        "sessionStartedAt": utc(row["session_started_at"]),
        "incidentStartedAt": utc(row["incident_started_at"]) if row["incident_started_at"] else None,
        "incidentEndedAt": utc(row["incident_ended_at"]) if row["incident_ended_at"] else None,
    }


def get_playback_metadata(connection: Connection, owner: UUID, *, clip_id: UUID | None = None,
                          session_id: UUID | None = None, incident_id: UUID | None = None) -> dict:
    reference = "c.id = :clip_id" if clip_id is not None else "c.session_id = :session_id AND c.incident_id = :incident_id"
    row = connection.execute(text(f"""
        SELECT {METADATA} {CLIP_SOURCE}
          AND {reference} AND c.expires_at > statement_timestamp()
        ORDER BY (c.state = 'available') DESC, c.captured_at DESC, c.id DESC LIMIT 1
    """), {"owner": owner, "clip_id": clip_id, "session_id": session_id, "incident_id": incident_id}).mappings().one_or_none()
    if row is None:
        raise unavailable()
    return playback_metadata(row)


def list_clips(connection: Connection, owner: UUID, limit: int, cursor: str | None, *,
               behavior: str | None, session_id: UUID | None, start: datetime | None,
               before: datetime | None) -> dict:
    if (behavior is not None and behavior not in BEHAVIORS
            or any(value is not None and value.utcoffset() is None for value in (start, before))
            or (start is not None and before is not None and start >= before)):
        raise ClipProblem(422, "invalid_clip_filters", "Check the clip filters")
    start = start.astimezone(timezone.utc) if start is not None else None
    before = before.astimezone(timezone.utc) if before is not None else None
    scope = sha256(repr((str(owner), behavior, str(session_id), start, before)).encode()).hexdigest()
    params = {"owner": owner, "behavior": json.dumps([behavior]), "session_id": session_id,
              "from": start, "before": before, "limit": limit + 1}
    filters = []
    if session_id is not None:
        filters.append("c.session_id = :session_id")
    if behavior is not None:
        filters.append("i.behaviors @> CAST(:behavior AS jsonb)")
    if start is not None:
        filters.append("c.captured_at >= :from")
    if before is not None:
        filters.append("c.captured_at < :before")
    if cursor:
        try:
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", cursor):
                raise ValueError()
            key = json.loads(urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
            timestamp = datetime.fromisoformat(key["at"])
            if key["scope"] != scope or timestamp.utcoffset() is None:
                raise ValueError()
            params.update({"cursor_at": timestamp, "cursor_id": UUID(key["id"])})
        except (ValueError, KeyError, TypeError, OverflowError):
            raise ClipProblem(422, "invalid_clip_cursor", "Restart the clip search") from None
        filters.append("(c.captured_at, c.id) < (:cursor_at, :cursor_id)")
    criteria = "".join(" AND " + clause for clause in filters)
    rows = connection.execute(text(f"""
        SELECT {METADATA} {CLIP_SOURCE}
          AND c.expires_at > statement_timestamp() {criteria}
        ORDER BY c.captured_at DESC, c.id DESC LIMIT :limit
    """), params).mappings().all()
    next_cursor = None
    if len(rows) > limit:
        last = rows[limit - 1]
        key = {"scope": scope, "at": last["captured_at"].isoformat(), "id": str(last["id"])}
        next_cursor = urlsafe_b64encode(json.dumps(key, separators=(",", ":")).encode()).decode().rstrip("=")
    # A tombstone confirms prior use without disclosing a deleted row or its metadata.
    prior_use = bool(rows) or connection.execute(text("""
        SELECT EXISTS (SELECT 1 FROM rafiq_fixture.clips WHERE driver_id = :owner)
            OR EXISTS (SELECT 1 FROM rafiq_fixture.lifecycle_events WHERE kind = 'clip' AND owner_id = :owner)
    """), {"owner": owner}).scalar_one()
    return {"items": [playback_metadata(row) for row in rows[:limit]], "nextCursor": next_cursor,
            "hasClipHistory": prior_use}


def byte_bounds(header: str, length: int):
    match = SINGLE_RANGE.fullmatch(header.strip()) if len(header) <= 256 else None
    if match:
        first, last = match.groups()
        if first:
            start = int(first)
            end = min(int(last), length - 1) if last else length - 1
            if start <= end:
                return start, end
        elif last and int(last):
            return max(0, length - int(last)), length - 1
    return None


def read_clip_content(connection: Connection, owner: UUID, clip_id: UUID, header: str | None,
                      *, storage: SupabaseClipStorage | None = None):
    params = {"owner": owner, "clip_id": clip_id}
    row = connection.execute(text(f"""
        SELECT c.state, c.session_id,
               CASE WHEN c.content IS NOT NULL THEN octet_length(c.content) ELSE c.byte_length END AS length,
               c.content IS NOT NULL AS has_inline_content,
               LEAST(c.expires_at, s.ended_at + {SESSION_RETENTION}) AS expires_at {CLIP_SOURCE}
          AND c.id = :clip_id AND c.expires_at > statement_timestamp()
        FOR SHARE OF c, s, i
    """), params).mappings().one_or_none()
    if row is None:
        raise unavailable()
    if row["state"] == "pending":
        raise ClipProblem(409, "clip_pending", "Clip pending")
    if row["state"] != "available" or not (0 < (row["length"] or 0) <= MAX_CLIP_BYTES):
        raise unavailable()

    length = row["length"]
    bounds = byte_bounds(header, length) if header is not None else (0, length - 1)
    headers = {"Accept-Ranges": "bytes"}
    if bounds is None:
        if not connection.execute(text("SELECT :expiry > clock_timestamp()"),
                                  {"expiry": row["expires_at"]}).scalar_one():
            raise unavailable()
        raise ClipProblem(416, "range_not_satisfiable", "Range not satisfiable",
                          headers={**headers, "Content-Range": f"bytes */{length}"})
    start, end = bounds
    if row["has_inline_content"]:
        params.update({"start": start + 1, "count": end - start + 1})
        content = connection.execute(text(f"""
            SELECT substring(c.content FROM :start FOR :count) {CLIP_SOURCE}
              AND c.id = :clip_id AND c.expires_at > statement_timestamp()
        """), params).scalar_one_or_none()
        if content is None:
            raise unavailable()
    else:
        if storage is None:
            raise unavailable()
        try:
            content = storage.get_clip_range(
                owner, row["session_id"], clip_id, start=start, end=end, max_bytes=MAX_CLIP_BYTES,
            )
        except StorageDenied:
            raise unavailable() from None
        except StorageUnavailable:
            raise ClipProblem(503, "clip_storage_unavailable", "Clip storage is unavailable") from None
    if not connection.execute(text("SELECT :expiry > clock_timestamp()"),
                              {"expiry": row["expires_at"]}).scalar_one():
        raise unavailable()
    headers["Content-Length"] = str(len(content))
    if header is not None:
        headers["Content-Range"] = f"bytes {start}-{end}/{length}"
    return bytes(content), headers, 206 if header is not None else 200
