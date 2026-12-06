"""Owner-only report projections for D17 and D18 in the loopback fixture."""

from hashlib import sha256
import json

from fixture.mcp_report_content import complete_benchmark
from fixture.mcp_reads import page
from fixture.mcp_report_drafts import timestamp
from fixture.mcp_reports import REPORT_RETENTION, eligible_sources, job_status, report_deadline, report_loss


OWNER_JOBS = """SELECT report_jobs.*, report_snapshots.id AS report_id,
                       report_snapshots.expires AS report_expiry, snapshot, fingerprint
                FROM report_jobs LEFT JOIN report_snapshots ON job_id=report_jobs.id WHERE driver=?"""


def intact(row):
    if sha256(row["snapshot"].encode()).hexdigest() != row["fingerprint"]:
        return False
    snapshot = json.loads(row["snapshot"])
    benchmark = snapshot.get("benchmark")
    if snapshot["kind"] == "personalTrend" and not complete_benchmark(benchmark):
        return False
    return benchmark == json.loads(row["plan"]).get("benchmark")


def owner_summary(db, row, sources, now):
    status = job_status(row)
    reason, report_id, expiry = None, None, None
    loss = report_loss(db, row, sources, now, row["report_expiry"])
    if loss:
        status["state"], reason = loss
    elif row["report_id"]:
        if intact(row) and row["state"] == "ready":
            report_id = row["report_id"]
            expiry = timestamp(report_deadline(row, row["report_expiry"]))
        else:
            status["state"] = "failed"
            reason = "incomplete"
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
    rows = db.execute(OWNER_JOBS + " ORDER BY created_at DESC, report_jobs.id DESC", (driver,))
    visible = [row for row in rows if visible_history(row, now)]
    selected = page(visible, "id", args, cursor_key, ("ownerReports", driver))
    sources = eligible_sources(db, driver, now)
    selected["items"] = [owner_summary(db, row, sources, now) for row in selected["items"]]
    return selected


def owner_job(db, driver, now, job_id):
    row = db.execute(OWNER_JOBS + " AND report_jobs.id=?", (driver, job_id)).fetchone()
    if row and visible_history(row, now):
        return owner_summary(db, row, eligible_sources(db, driver, now), now)
    return None


def visible_history(row, now):
    deadline = report_deadline(row, row["report_expiry"])
    if row["terminal_reason"]:
        deadline = min(deadline, row["updated_at"])
    return now < deadline + REPORT_RETENTION


def owner_snapshot(db, driver, now, report_id):
    row = db.execute(OWNER_JOBS + " AND report_snapshots.id=?", (driver, report_id)).fetchone()
    if not row or not visible_history(row, now):
        return 404, None, None, None
    loss = report_loss(db, row, eligible_sources(db, driver, now), now, row["report_expiry"])
    if loss:
        return 404, None, loss[0], None
    if row["state"] != "ready" or not intact(row):
        return 503, None, None, None
    return 200, json.loads(row["snapshot"]), None, report_deadline(row, row["report_expiry"])
