"""Owner-only report projections for D17 and D18 in the loopback fixture."""

from hashlib import sha256
import json

from fixture.mcp_reads import page
from fixture.mcp_report_drafts import timestamp
from fixture.mcp_reports import DAY, eligible_plan, eligible_sources, has_authority, job_status


OWNER_JOBS = """SELECT report_jobs.*, report_snapshots.id AS report_id,
                       report_snapshots.expires AS report_expiry, snapshot, fingerprint
                FROM report_jobs LEFT JOIN report_snapshots ON job_id=report_jobs.id WHERE driver=?"""


def intact(row):
    if sha256(row["snapshot"].encode()).hexdigest() != row["fingerprint"]:
        return False
    snapshot = json.loads(row["snapshot"])
    return snapshot.get("benchmark") == json.loads(row["plan"]).get("benchmark")


def owner_summary(db, row, sources, now):
    status = job_status(row)
    reason, report_id, expiry = None, None, None
    retention_end = row["report_expiry"] if row["report_id"] else row["expires"]
    if retention_end <= now:
        status["state"] = "expired"
    elif not eligible_plan(row, sources):
        status["state"] = "withdrawn" if row["report_id"] else "blocked"
        reason = "sourceUnavailable"
    elif row["report_id"]:
        if intact(row) and row["state"] == "ready":
            report_id = row["report_id"]
            expiry = json.loads(row["snapshot"])["expiresAt"]
        else:
            status["state"] = "failed"
            reason = "incomplete"
    elif not has_authority(db, (row["driver"], row["client"], row["grant_id"])):
        status["state"] = "blocked"
        reason = "revoked"
    elif status["state"] == "ready":
        if json.loads(row["result"])["evidence"]:
            status["state"] = "processing"
        else:
            status["state"] = "blocked"
            reason = "incomplete"
    status.update({"reasonCode": reason, "updatedAt": timestamp(row["updated_at"])})
    return {"job": status, "reportId": report_id, "kind": json.loads(row["plan"])["template"]["kind"],
            "createdAt": timestamp(row["created_at"]), "expiresAt": expiry}


def owner_reports(db, driver, now, cursor_key, args):
    rows = db.execute(OWNER_JOBS + """ AND COALESCE(report_expiry, report_jobs.expires)>?
                                    ORDER BY created_at DESC, report_jobs.id DESC""",
                      (driver, now - 30 * DAY)).fetchall()
    selected = page(rows, "id", args, cursor_key, ("ownerReports", driver))
    sources = eligible_sources(db, driver, now)
    selected["items"] = [owner_summary(db, row, sources, now) for row in selected["items"]]
    return selected


def owner_job(db, driver, now, job_id):
    row = db.execute(OWNER_JOBS + " AND report_jobs.id=? AND COALESCE(report_expiry, report_jobs.expires)>?",
                     (driver, job_id, now - 30 * DAY)).fetchone()
    if row:
        return owner_summary(db, row, eligible_sources(db, driver, now), now)
    return None


def owner_snapshot(db, driver, now, report_id):
    row = db.execute(OWNER_JOBS + " AND report_snapshots.id=?", (driver, report_id)).fetchone()
    if not row or row["state"] != "ready" or row["report_expiry"] + 30 * DAY <= now:
        return 404, None, None
    if row["report_expiry"] <= now:
        return 404, None, "expired"
    if not eligible_plan(row, eligible_sources(db, driver, now)):
        return 404, None, "withdrawn"
    if not intact(row):
        return 503, None, None
    return 200, json.loads(row["snapshot"]), None
