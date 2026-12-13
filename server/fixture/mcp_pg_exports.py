"""PostgreSQL-backed private PDF/Word report exports and range-capable downloads."""

from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from uuid import UUID, uuid4

from fastapi import HTTPException, Response
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.clip_playback import byte_bounds
from fixture.mcp_pg_reports import owner_snapshot
from fixture.mcp_reports import revision

LINK_SECONDS = 300
MAX_EXPORT_BYTES = 8 * 1024 * 1024
FORMATS = {
    "pdf": ("application/pdf", b"%PDF-"),
    "docx": ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", b"PK\x03\x04"),
}

_SELECT_RECEIPT = """
    SELECT e.id, e.report_id, e.format, e.state, e.updated_at, e.fingerprint,
           r.download_id, r.expires_at AS link_expires
    FROM rafiq_fixture.mcp_report_export_requests AS r
    JOIN rafiq_fixture.mcp_report_exports AS e ON e.id = r.export_id
    WHERE r.driver_id = :owner AND r.clerk_session_id = :session
"""


def _iso_utc(value: datetime) -> str:
    return value.astimezone(UTC).isoformat()


def _export_path(report_id: UUID, export_id: UUID) -> str:
    return f"/api/v1/reports/{report_id}/exports/{export_id}"


def _download_deadline(report_expiry: datetime, now: datetime) -> datetime:
    return min(now + timedelta(seconds=LINK_SECONDS), report_expiry)


def _approved_snapshot(connection: Connection, owner: UUID, report_id: UUID,
                       *, local_fixture: bool, registry_path: str | None) -> tuple[dict, datetime]:
    status, snapshot, _, expires = owner_snapshot(
        connection, owner, report_id, local_fixture=local_fixture, registry_path=registry_path,
    )
    if status != 200 or snapshot is None or expires is None:
        raise HTTPException(status)
    return snapshot, expires


def _export_status(row, now: datetime, report_expiry: datetime) -> dict:
    state = row["state"]
    download = None
    if state == "ready" and row["download_id"] and row["link_expires"] and row["link_expires"] > now:
        path = _export_path(row["report_id"], row["id"])
        download = {
            "path": f"{path}/downloads/{row['download_id']}",
            "expiresAt": _iso_utc(min(row["link_expires"], report_expiry)),
        }
    job = {
        "jobId": str(row["id"]),
        "state": state,
        "updatedAt": _iso_utc(row["updated_at"]),
        "reasonCode": "dependencyUnavailable" if state == "failed" else None,
    }
    return {
        "exportId": str(row["id"]),
        "format": row["format"],
        "job": job,
        "download": download,
    }


def request_export(connection: Connection, owner: UUID, clerk_session_id: str,
                   report_id: UUID, format_name: str, request_key: UUID,
                   *, local_fixture: bool, registry_path: str | None) -> tuple[int, dict]:
    now = datetime.now(UTC)
    snapshot, report_expiry = _approved_snapshot(
        connection, owner, report_id, local_fixture=local_fixture, registry_path=registry_path,
    )
    fingerprint = revision(snapshot)
    params = {"owner": owner, "session": clerk_session_id, "key": request_key}
    row = connection.execute(text(_SELECT_RECEIPT + " AND r.request_key = :key"), params).mappings().one_or_none()
    if row and (row["report_id"] != report_id or row["format"] != format_name):
        raise HTTPException(409)
    if row and row["fingerprint"] != fingerprint:
        raise HTTPException(404)
    if row is None:
        existing = connection.execute(text("""
            SELECT id, state FROM rafiq_fixture.mcp_report_exports
            WHERE driver_id = :owner AND report_id = :report AND format = :fmt
              AND fingerprint = :fp AND state <> 'failed'
            ORDER BY updated_at DESC LIMIT 1
        """), {"owner": owner, "report": report_id, "fmt": format_name, "fp": fingerprint}).mappings().one_or_none()
        export_id = existing["id"] if existing else uuid4()
        if existing is None:
            connection.execute(text("""
                INSERT INTO rafiq_fixture.mcp_report_exports (
                    id, report_id, driver_id, format, fingerprint, state
                ) VALUES (
                    :id, :report, :owner, :fmt, :fp, 'queued'
                )
            """), {
                "id": export_id, "report": report_id, "owner": owner,
                "fmt": format_name, "fp": fingerprint,
            })
        expires = _download_deadline(report_expiry, now) if existing and existing["state"] == "ready" else None
        connection.execute(text("""
            INSERT INTO rafiq_fixture.mcp_report_export_requests (
                driver_id, clerk_session_id, request_key, export_id, download_id, expires_at
            ) VALUES (
                :owner, :session, :key, :export_id, :download_id, :expires
            )
        """), {
            "owner": owner, "session": clerk_session_id, "key": request_key,
            "export_id": export_id, "download_id": token_urlsafe(32), "expires": expires,
        })
        row = connection.execute(text(_SELECT_RECEIPT + " AND r.request_key = :key"), params).mappings().one()

    result = _export_status(row, now, report_expiry)
    if row["state"] in {"queued", "processing"}:
        return 202, {
            "job": result["job"],
            "statusPath": f"{_export_path(report_id, row['id'])}?requestKey={request_key}",
        }
    return 200, result


def read_export(connection: Connection, owner: UUID, clerk_session_id: str,
                report_id: UUID, export_id: UUID, request_key: UUID | None,
                *, local_fixture: bool, registry_path: str | None) -> dict:
    now = datetime.now(UTC)
    snapshot, report_expiry = _approved_snapshot(
        connection, owner, report_id, local_fixture=local_fixture, registry_path=registry_path,
    )
    fingerprint = revision(snapshot)
    row = connection.execute(text(_SELECT_RECEIPT + """
        AND e.report_id = :report AND e.id = :export_id AND e.fingerprint = :fp
        AND (CAST(:key AS uuid) IS NULL OR r.request_key = CAST(:key AS uuid))
        ORDER BY r.created_at DESC LIMIT 1
    """), {
        "owner": owner, "session": clerk_session_id, "report": report_id,
        "export_id": export_id, "fp": fingerprint, "key": request_key,
    }).mappings().one_or_none()
    if row is None:
        raise HTTPException(404)
    return _export_status(row, now, report_expiry)


def download_export(connection: Connection, owner: UUID, clerk_session_id: str,
                    report_id: UUID, export_id: UUID, download_id: str, ranges: list[str],
                    *, local_fixture: bool, registry_path: str | None) -> Response:
    snapshot, report_expiry = _approved_snapshot(
        connection, owner, report_id, local_fixture=local_fixture, registry_path=registry_path,
    )
    fingerprint = revision(snapshot)
    row = connection.execute(text("""
        SELECT octet_length(e.content) AS length, e.format, r.expires_at AS link_expires
        FROM rafiq_fixture.mcp_report_exports AS e
        JOIN rafiq_fixture.mcp_report_export_requests AS r ON r.export_id = e.id
        WHERE e.id = :export_id AND e.report_id = :report AND e.driver_id = :owner
          AND e.fingerprint = :fp AND e.state = 'ready'
          AND r.driver_id = :owner AND r.clerk_session_id = :session AND r.download_id = :download_id
    """), {
        "export_id": export_id, "report": report_id, "owner": owner,
        "fp": fingerprint, "session": clerk_session_id, "download_id": download_id,
    }).mappings().one_or_none()
    if row is None or not row["link_expires"] or not (0 < (row["length"] or 0) <= MAX_EXPORT_BYTES):
        return Response(status_code=404)

    length = int(row["length"])
    deadline = min(row["link_expires"], report_expiry)
    if datetime.now(UTC) >= deadline:
        return Response(status_code=404)

    bounds = (0, length - 1) if not ranges else byte_bounds(",".join(ranges), length)
    headers = {"Accept-Ranges": "bytes"}
    if bounds is None:
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{length}"})

    start, end = bounds
    slice_row = connection.execute(text("""
        SELECT substring(e.content FROM :start FOR :count) AS chunk
        FROM rafiq_fixture.mcp_report_exports AS e
        WHERE e.id = :export_id AND e.driver_id = :owner AND e.state = 'ready'
    """), {
        "export_id": export_id, "owner": owner, "start": start + 1, "count": end - start + 1,
    }).mappings().one_or_none()
    if slice_row is None or slice_row["chunk"] is None:
        return Response(status_code=404)
    payload = bytes(slice_row["chunk"])
    if datetime.now(UTC) >= deadline:
        return Response(status_code=404)
    _approved_snapshot(
        connection, owner, report_id, local_fixture=local_fixture, registry_path=registry_path,
    )
    media_type, _ = FORMATS[row["format"]]
    headers["Content-Disposition"] = f'attachment; filename="rafiq-report.{row["format"]}"'
    headers["Content-Length"] = str(len(payload))
    if ranges:
        headers["Content-Range"] = f"bytes {start}-{end}/{length}"
    return Response(payload, 206 if ranges else 200, headers=headers, media_type=media_type)
