"""Owner-scoped CSV export for structured detection and observation datasets."""

from csv import writer
from datetime import timedelta
from io import StringIO
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.database import DATASET_ROWS_SCHEMA_REVISIONS, schema_revision
from fixture.sessions import SessionProblem, owned_session, timestamp
from fixture.sync import decrypt_item_payload, unwrap_aes_gcm

CSV_HEADERS = ("Session_ID", "Timestamp", "Behavior", "EAR", "Head_Pose", "Confidence", "Alert")
BEHAVIOR_LABELS = {
    "drowsiness": "Drowsy",
    "distraction": "Distracted",
    "phoneUse": "Using Phone",
    "eating": "Eating",
    "drinking": "Drinking",
}


def _format_decimal(value: float | int | None) -> str:
    if value is None:
        return ""
    formatted = format(float(value), ".6f").rstrip("0").rstrip(".")
    return formatted or "0"


def _legacy_rows(connection: Connection, owner: UUID, session: dict) -> list[tuple[str, ...]]:
    session_id = session["id"]
    key_row = connection.execute(text("""
        SELECT id, wrapped_key
        FROM rafiq_fixture.device_keys
        WHERE driver_id = :owner AND device_id = :device
    """), {"owner": owner, "device": session["device_id"]}).mappings().one_or_none()
    if key_row is None:
        return []
    aes_key = unwrap_aes_gcm(key_row["wrapped_key"])
    if aes_key is None:
        return []

    rows = connection.execute(text("""
        SELECT i.item_id, i.kind, i.payload
        FROM rafiq_fixture.session_items AS i
        JOIN rafiq_fixture.sync_receipts AS r USING (item_id, session_id, driver_id)
        WHERE i.session_id = :session
          AND i.driver_id = :owner
          AND r.status = 'committed'
          AND i.kind IN ('detection', 'warning')
        ORDER BY i.end_ms NULLS LAST, i.item_id
    """), {"session": session_id, "owner": owner}).mappings().all()

    detections: list[dict] = []
    warned_detection_ids: set[str] = set()
    for row in rows:
        item = decrypt_item_payload(
            aes_key, owner, session_id, session["device_id"], key_row["id"], row["item_id"], row["payload"],
        )
        if item is None:
            continue
        if row["kind"] == "detection":
            detections.append(item)
        elif row["kind"] == "warning":
            for det_id in item.get("detectionIds") or ():
                if isinstance(det_id, str):
                    warned_detection_ids.add(det_id)

    detections.sort(key=lambda item: (item.get("startMs", 0), item.get("itemId", "")))
    started_at = session["started_at"]
    result: list[tuple[str, ...]] = []
    for det in detections:
        behavior = BEHAVIOR_LABELS.get(det.get("behavior"))
        confidence = det.get("confidence")
        start_ms = det.get("startMs")
        if behavior is None or type(confidence) not in (int, float) or type(start_ms) is not int:
            continue
        recorded_at = started_at + timedelta(milliseconds=start_ms)
        alert = "ON" if det.get("itemId") in warned_detection_ids else "OFF"
        result.append((
            str(session_id),
            timestamp(recorded_at),
            behavior,
            "",
            "",
            _format_decimal(confidence),
            alert,
        ))
    return result


def export_session_csv(connection: Connection, owner: UUID, session_id: UUID) -> tuple[str, bytes]:
    session = owned_session(connection, owner, session_id)
    if session["state"] != "ended":
        raise SessionProblem(409, "session_not_ended", "Session dataset export is available after the session ends")

    stored = []
    if schema_revision(connection, "api") in DATASET_ROWS_SCHEMA_REVISIONS:
        stored = connection.execute(text("""
            SELECT recorded_at, behavior, ear, head_pose, confidence, alert
            FROM rafiq_fixture.session_dataset_rows
            WHERE session_id = :session AND driver_id = :owner
            ORDER BY at_ms ASC, recorded_at ASC, item_id ASC
        """), {"session": session_id, "owner": owner}).mappings().all()

    csv_rows: list[tuple[str, ...]]
    if stored:
        csv_rows = [
            (
                str(session_id),
                timestamp(row["recorded_at"]),
                row["behavior"],
                _format_decimal(row["ear"]),
                row["head_pose"] or "",
                _format_decimal(row["confidence"]),
                row["alert"],
            )
            for row in stored
        ]
    else:
        csv_rows = _legacy_rows(connection, owner, session)

    buffer = StringIO()
    csv_writer = writer(buffer, lineterminator="\n")
    csv_writer.writerow(CSV_HEADERS)
    csv_writer.writerows(csv_rows)
    return f"rafiq-session-{session_id}.csv", buffer.getvalue().encode("utf-8")
