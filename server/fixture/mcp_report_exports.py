"""Private report artifacts, durable request receipts and delivery for the loopback fixture."""

from logging import getLogger
from secrets import token_urlsafe
from time import time
from uuid import uuid4

from fastapi import HTTPException, Response

from fixture.clip_playback import byte_bounds
from fixture.mcp_report_drafts import timestamp
from fixture.mcp_report_review import owner_snapshot
from fixture.mcp_recovery import recovery_state, transaction
from fixture.mcp_reports import MAX_ATTEMPTS, active_driver, cleanup_reports, revision


LINK_SECONDS = 300
RENDER_LEASE_SECONDS = 60
MAX_EXPORT_BYTES = 8 * 1024 * 1024
FORMATS = {
    "pdf": ("application/pdf", b"%PDF-"),
    "docx": ("application/vnd.openxmlformats-officedocument.wordprocessingml.document", b"PK\x03\x04"),
}
LOGGER = getLogger(__name__)

SELECT_RECEIPT = """
    SELECT e.id, e.report_id, e.format, e.state, e.updated_at, e.fingerprint, r.download_id, r.expires
    FROM report_export_requests r JOIN report_exports e ON e.id=r.export_id
    WHERE r.session_id=?
"""


def seed_exports(db):
    db.execute("""CREATE TABLE IF NOT EXISTS report_exports (
        id TEXT PRIMARY KEY, report_id TEXT NOT NULL, driver TEXT NOT NULL,
        format TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, updated_at REAL NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0, lease_until REAL, content BLOB
    )""")
    db.execute("""CREATE INDEX IF NOT EXISTS report_export_lookup
                  ON report_exports (driver, report_id, format, fingerprint, updated_at DESC)""")
    db.execute("""CREATE TABLE IF NOT EXISTS report_export_requests (
        session_id TEXT NOT NULL, request_key TEXT NOT NULL, export_id TEXT NOT NULL,
        download_id TEXT UNIQUE, expires REAL, PRIMARY KEY (session_id, request_key)
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS report_export_receipts ON report_export_requests (export_id)")


def export_path(report_id, export_id):
    return f"/api/v1/reports/{report_id}/exports/{export_id}"


def export_status(row, now, report_expiry):
    state = row["state"]
    download = None
    if state == "ready" and row["download_id"] and row["expires"] > now:
        path = export_path(row["report_id"], row["id"])
        download = {"path": f"{path}/downloads/{row['download_id']}",
                    "expiresAt": timestamp(min(row["expires"], report_expiry))}
    job = {"jobId": row["id"], "state": state, "updatedAt": timestamp(row["updated_at"]),
           "reasonCode": "dependencyUnavailable" if state == "failed" else None}
    return {"exportId": row["id"], "format": row["format"], "job": job, "download": download}


def approved_snapshot(db, driver, now, report_id):
    status, snapshot, _, expires = owner_snapshot(db, driver, now, report_id)
    if status != 200:
        raise HTTPException(status)
    return snapshot, expires


def download_deadline(report_expiry, now):
    return min(now + LINK_SECONDS, report_expiry)


def request_export(db, active, report_id, format_name, key, now):
    snapshot, report_expiry = approved_snapshot(db, active["driver"], now, report_id)
    select = SELECT_RECEIPT + " AND r.request_key=?"
    request = (active["id"], key)
    row = db.execute(select, request).fetchone()
    if row and (row["report_id"], row["format"]) != (report_id, format_name):
        raise HTTPException(409)
    if row and row["fingerprint"] != revision(snapshot):
        raise HTTPException(404)
    if row is None:
        fingerprint = revision(snapshot)
        existing = db.execute("""SELECT id, state FROM report_exports
                                 WHERE driver=? AND report_id=? AND format=? AND fingerprint=? AND state<>'failed'
                                 ORDER BY updated_at DESC LIMIT 1""",
                              (active["driver"], report_id, format_name, fingerprint)).fetchone()
        export_id = existing["id"] if existing else str(uuid4())
        if existing is None:
            db.execute("""INSERT INTO report_exports
                          (id, report_id, driver, format, fingerprint, state, updated_at)
                          VALUES (?, ?, ?, ?, ?, 'queued', ?)""",
                       (export_id, report_id, active["driver"], format_name, fingerprint, now))
        expires = download_deadline(report_expiry, now) if existing and existing["state"] == "ready" else None
        db.execute("INSERT INTO report_export_requests VALUES (?, ?, ?, ?, ?)",
                   (*request, export_id, token_urlsafe(32), expires))
        row = db.execute(select, request).fetchone()
    result = export_status(row, now, report_expiry)
    if row["state"] in {"queued", "processing"}:
        return 202, {"job": result["job"],
                     "statusPath": f"{export_path(report_id, row['id'])}?requestKey={key}"}
    return 200, result


def read_export(db, active, report_id, export_id, now, key=None):
    snapshot, report_expiry = approved_snapshot(db, active["driver"], now, report_id)
    row = db.execute(SELECT_RECEIPT + """
        AND e.driver=? AND e.report_id=? AND e.id=? AND e.fingerprint=?
        AND (? IS NULL OR r.request_key=?)
        ORDER BY r.rowid DESC LIMIT 1
    """, (active["id"], active["driver"], report_id, export_id, revision(snapshot), key, key)).fetchone()
    if row is None:
        raise HTTPException(404)
    return export_status(row, now, report_expiry)


def download_export(db, active, report_id, export_id, download_id, ranges, clock):
    snapshot, report_expiry = approved_snapshot(db, active["driver"], clock(), report_id)
    row = db.execute("""SELECT length(e.content) AS length, e.format, r.expires
                        FROM report_exports e JOIN report_export_requests r ON r.export_id=e.id
                        WHERE e.id=? AND e.report_id=? AND e.driver=? AND e.fingerprint=?
                          AND e.state='ready'
                          AND r.session_id=? AND r.download_id=?""",
                     (export_id, report_id, active["driver"], revision(snapshot), active["id"], download_id)).fetchone()
    if row is None or not (0 < (row["length"] or 0) <= MAX_EXPORT_BYTES):
        return Response(status_code=404)
    length = row["length"]
    deadline = min(row["expires"], active["expires"], report_expiry)
    bounds = (0, length - 1) if not ranges else byte_bounds(",".join(ranges), length)
    if clock() >= deadline:
        return Response(status_code=404)
    headers = {"Accept-Ranges": "bytes"}
    if bounds is None:
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{length}"})
    start, end = bounds
    content = db.execute("SELECT substr(content, ?, ?) FROM report_exports WHERE id=?",
                         (start + 1, end - start + 1, export_id)).fetchone()[0]
    released_at = clock()
    if released_at >= deadline:
        return Response(status_code=404)
    media_type, _ = FORMATS[row["format"]]
    approved_snapshot(db, active["driver"], released_at, report_id)
    headers["Content-Disposition"] = f'attachment; filename="rafiq-report.{row["format"]}"'
    if ranges:
        headers["Content-Range"] = f"bytes {start}-{end}/{length}"
    return Response(content, 206 if ranges else 200, headers=headers, media_type=media_type)


def eligible_export(db, export, now):
    if not active_driver(db, export["driver"]):
        return None
    _, snapshot, _, expires = owner_snapshot(db, export["driver"], now, export["report_id"])
    if snapshot and revision(snapshot) == export["fingerprint"]:
        return snapshot, expires
    return None


def remove_export(db, export_id):
    db.execute("DELETE FROM report_export_requests WHERE export_id=?", (export_id,))
    db.execute("DELETE FROM report_exports WHERE id=?", (export_id,))


def cleanup_exports(database, now):
    with transaction(database, write=True, worker=True) as db:
        if db is not None:
            dispose_exports(db, now)


def dispose_exports(db, now):
    cleanup_reports(db, now)
    # Clear private bytes and receipts once their parent snapshot becomes ineligible.
    db.execute("""UPDATE report_export_requests SET download_id=NULL, expires=NULL
                  WHERE download_id IS NOT NULL AND (expires<=? OR NOT EXISTS
                    (SELECT 1 FROM sessions s WHERE s.id=session_id AND s.expires>?))""", (now, now))
    db.execute("""DELETE FROM report_export_requests WHERE NOT EXISTS (
                      SELECT 1 FROM report_exports WHERE id=export_id)""")
    records = db.execute("SELECT id, report_id, driver, fingerprint FROM report_exports").fetchall()
    for row in records:
        if eligible_export(db, row, now) is None:
            remove_export(db, row["id"])


def claim_export(database, clock):
    with transaction(database, write=True, worker=True) as db:
        if db is None:
            return None
        epoch = recovery_state(db)["epoch"]
        now = clock()
        pending = db.execute("""SELECT id, report_id, driver, format, fingerprint, generation
                                FROM report_exports WHERE state='queued'
                                   OR (state='processing' AND lease_until<=?)
                                ORDER BY updated_at""", (now,)).fetchall()
        for row in pending:
            approved = eligible_export(db, row, now)
            if approved is None:
                remove_export(db, row["id"])
            elif row["generation"] >= MAX_ATTEMPTS:
                db.execute("""UPDATE report_exports SET state='failed', lease_until=NULL, updated_at=?
                              WHERE id=?""", (now, row["id"]))
            else:
                generation = row["generation"] + 1
                db.execute("""UPDATE report_exports SET state='processing', generation=?, lease_until=?,
                              updated_at=? WHERE id=?""", (generation, now + RENDER_LEASE_SECONDS, now, row["id"]))
                return row, generation, epoch, approved[0]
    return None


def render_export(format_name, snapshot):
    if format_name == "pdf":
        from fixture.mcp_report_pdf import render_report_pdf

        return render_report_pdf(snapshot)

    from fixture.mcp_report_docx import render_report_docx

    return render_report_docx(snapshot)


def process_export(database, clock=time):
    lease = claim_export(database, clock)
    if lease is None:
        return False
    row, generation, epoch, snapshot = lease
    content = None
    try:
        _, signature = FORMATS[row["format"]]
        rendered = render_export(row["format"], snapshot)
        if rendered.startswith(signature) and len(rendered) <= MAX_EXPORT_BYTES:
            content = rendered
    except Exception as error:
        # The fixture records the failure without sending report text or paths to the driver.
        LOGGER.warning("Report %s render failed (%s)", row["format"], type(error).__name__)
    with transaction(database, write=True, worker=True) as db:
        if db is None or recovery_state(db)["epoch"] != epoch:
            return False
        now = clock()
        approved = eligible_export(db, row, now)
        if approved is None:
            remove_export(db, row["id"])
        else:
            result = db.execute("""UPDATE report_exports SET state=?, lease_until=NULL, content=?, updated_at=?
                                   WHERE id=? AND state='processing' AND generation=? AND lease_until>?""",
                                ("ready" if content else "failed", content, now, row["id"], generation, now))
            if result.rowcount and content:
                db.execute("""UPDATE report_export_requests SET expires=? WHERE export_id=? AND download_id IS NOT NULL""",
                           (download_deadline(approved[1], now), row["id"]))
    return True
