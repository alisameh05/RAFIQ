"""Exercise REP-04 restore across the operator, HTTP and worker boundaries."""

from concurrent.futures import ThreadPoolExecutor
import json
import sqlite3
import subprocess
import sys
from threading import Event
from time import monotonic, time
from uuid import uuid4

import pytest

from fixture import mcp_recovery, mcp_recovery_operator as recovery
from fixture.mcp_local import create_app
from fixture.mcp_report_exports import process_export
from fixture.mcp_reports import claim_report, complete_report
from test_mcp_local import (
    Browser, LOST, OBSERVED, OTHER_DRIVER, draft_for, local, prepare_export, report_result, start_session,
)


ARTIFACTS = {"pdf": b"%PDF-rafiq-synthetic-recovery", "docx": b"PK\x03\x04rafiq-synthetic-recovery"}


def submit(owner, access, database, source, clock):
    request = start_session(source)
    job = report_result(owner, access, "start_report", request)
    assert complete_report(database, claim_report(database, clock), clock)
    inputs = report_result(owner, access, "get_report_inputs", {"jobId": job["jobId"]})
    draft = draft_for(inputs, *inputs["claimOptions"])
    assert report_result(owner, access, "submit_report_draft", draft)["outcome"] == "accepted"
    return request, draft


def publish(owner, access, database, source, clock):
    _, draft = submit(owner, access, database, source, clock)
    assert complete_report(database, claim_report(database, clock), clock)
    job = json.load(owner.request("/api/v1/report-jobs/" + draft["jobId"]))
    return "/api/v1/reports/" + job["reportId"]


def ready_exports(owner, report, database, clock):
    receipts = {}
    for format_name, expected in ARTIFACTS.items():
        key = str(uuid4())
        accepted = prepare_export(owner, report, key, format_name)
        assert accepted.code == 202
        status = json.load(accepted)["statusPath"]
        assert process_export(database, clock)
        link = json.load(owner.request(status))["download"]["path"]
        assert owner.request(link).read() == expected
        receipts[format_name] = (key, status, link)
    return receipts


def test_rep04_restores_two_drivers_and_purges_withdrawn_copies(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    clock_at = time()
    started = monotonic()

    def clock():
        return clock_at

    monkeypatch.setattr("fixture.mcp_local.time", clock)
    monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda name, _: ARTIFACTS[name])
    owner, other = Browser(local), Browser(local)
    owner.sign_in("driver-a")
    other.sign_in("driver-b")
    access = owner.approve("reports:author", "driving:read")["access_token"]
    other_access = other.approve("reports:author", "driving:read")["access_token"]
    report = publish(owner, access, database, OBSERVED, clock)
    other_report = publish(other, other_access, database, OTHER_DRIVER, clock)
    exports = ready_exports(owner, report, database, clock)
    other_exports = ready_exports(other, other_report, database, clock)
    request, draft = submit(owner, access, database, LOST, clock)
    stale_report = claim_report(database, clock)
    assert stale_report.job_id == draft["jobId"]

    captured_at = clock()
    backup = recovery.create_backup(database, now=captured_at)
    assert backup.is_file() and all(content in backup.read_bytes() for content in ARTIFACTS.values())
    clock_at += 1
    recovery.delete_source(database, "driver-a", OBSERVED, now=clock())
    grant = next(item for item in owner.grants() if item["scope"] == "reports:author")
    assert owner.request("/api/v1/connections/mcp/grants/" + grant["grantId"], method="DELETE",
                         headers={"Origin": local}).code == 204
    assert owner.rpc(access, "tools/call", "submit_report_draft", draft).code == 403
    assert owner.rpc(access, "tools/call", "list_sessions").code == 200
    recovery.suspend_driver(database, "driver-a", now=clock())

    def check_denials(status):
        assert owner.request(report).code == status
        assert owner.request("/api/v1/report-jobs/" + draft["jobId"]).code == status
        for format_name, (key, poll, link) in exports.items():
            assert prepare_export(owner, report, key, format_name).code == status
            assert owner.request(poll).code == status
            for headers in ({}, {"Range": "bytes=0-4"}, {"Range": "bytes=999-"}):
                denied = owner.request(link, headers=headers)
                assert denied.code == status and denied.read() == b""
                assert "Content-Range" not in denied.headers

    check_denials(401)
    recovery.close_reads(database)
    recovery.restore_backup(database, backup.stem, now=clock())
    check_denials(503)
    assert other.request(other_report).code == 503
    assert owner.rpc(access, "tools/call", "start_report", request).code == 503
    assert owner.rpc(access, "tools/call", "submit_report_draft", draft).code == 503
    assert not complete_report(database, stale_report, clock)
    assert claim_report(database, clock) is None
    assert not process_export(database, clock)

    interrupted = subprocess.run(
        [sys.executable, "-m", "fixture.mcp_recovery_operator", "--database", str(database),
         "replay", "--batch-size", "1"],
        capture_output=True, text=True, check=True, timeout=15,
    )
    assert interrupted.stdout.strip() == "{'replayed': 1}"
    create_app(local, database)
    with pytest.raises(RuntimeError, match="replay"):
        recovery.reopen_reads(database, now=clock())
    check_denials(503)
    # Each call uses a fresh database connection, as it would after an operator restart.
    assert recovery.replay_batch(database, limit=1) == 1
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT scope FROM grants WHERE driver='driver-a'").fetchall() == [("driving:read",)]
    assert recovery.replay_batch(database, limit=1) == 1
    assert recovery.replay_batch(database, limit=1) == 0
    recovery.reopen_reads(database, now=clock())
    check_denials(401)
    assert owner.rpc(access, "server/discover").code == 401
    assert owner.rpc(access, "tools/call", "list_sessions").code == 401
    assert owner.rpc(access, "tools/call", "start_report", request).code == 401
    assert owner.rpc(access, "tools/call", "submit_report_draft", draft).code == 401
    assert not complete_report(database, stale_report, clock)
    assert other.request(other_report).code == 200
    assert other.request(report).code == 404
    for format_name, (key, _, link) in other_exports.items():
        receipt = prepare_export(other, other_report, key, format_name)
        assert receipt.code == 200 and json.load(receipt)["download"]["path"] == link
        response = other.request(link, headers={"Range": "bytes=0-4"})
        assert response.code == 206 and response.read() == ARTIFACTS[format_name][:5]

    # The isolated fixture can inspect its physical store to verify disposal in addition to HTTP denial.
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT count(*) FROM driving_sessions WHERE id=?", (OBSERVED,)).fetchone() == (0,)
        assert db.execute("SELECT count(*) FROM grants WHERE id=?", (grant["grantId"],)).fetchone() == (0,)
        assert db.execute("SELECT count(*) FROM report_exports WHERE driver='driver-a'").fetchone() == (0,)
        assert db.execute("SELECT count(*) FROM report_submissions WHERE job_id=?", (draft["jobId"],)).fetchone() == (0,)
    orphan_bytes = b"%PDF-orphaned-synthetic-output"
    orphan_id = str(uuid4())
    with sqlite3.connect(database) as db:
        db.execute("""INSERT INTO report_exports (id, report_id, driver, format, fingerprint, state, updated_at, content)
                      VALUES (?, ?, 'driver-a', 'pdf', '', 'ready', ?, ?)""",
                   (orphan_id, str(uuid4()), clock(), orphan_bytes))
    interrupted_backup = backup.parent / (str(uuid4()) + ".sqlite3-journal")
    interrupted_backup.write_bytes(orphan_bytes)
    assert orphan_bytes in database.read_bytes()
    assert recovery.purge(database, now=captured_at + 29 * 86400 - 1) == 1
    assert backup.exists() and not interrupted_backup.exists()
    assert orphan_bytes not in database.read_bytes()
    assert recovery.purge(database, now=captured_at + 29 * 86400) == 1 and not backup.exists()
    assert recovery.purge(database, now=captured_at + 29 * 86400) == 0
    recovery.close_reads(database)
    with pytest.raises(RuntimeError, match="unavailable"):
        recovery.restore_backup(database, backup.stem, now=captured_at + 29 * 86400)
    assert other.request(other_report).code == 503
    print(f"REP-04 synthetic two-driver restore: replay=3, unauthorized bytes=0, "
          f"backup purged at day 29, repeated purge=0, fixture elapsed={monotonic() - started:.2f}s")



def test_stale_workers_cannot_publish_with_matching_recovered_generations(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    now = time()

    def clock():
        return now

    owner = Browser(local)
    owner.sign_in("driver-b")
    access = owner.approve("reports:author")["access_token"]
    report = publish(owner, access, database, OTHER_DRIVER, clock)
    _, draft = submit(owner, access, database, OTHER_DRIVER, clock)
    export = prepare_export(owner, report, str(uuid4()))
    status = json.load(export)["statusPath"]
    backup = recovery.create_backup(database, now=now)
    old_job = claim_report(database, clock)
    assert old_job.job_id == draft["jobId"]
    stale_artifact = b"%PDF-stale-synthetic-render"

    old_rendering, new_rendering = Event(), Event()
    finish_old, finish_new = Event(), Event()

    def old_render(*_):
        old_rendering.set()
        if not finish_old.wait(timeout=10):
            raise TimeoutError("Restore did not reach the replacement render")
        return stale_artifact

    def fresh_render(*_):
        new_rendering.set()
        if not finish_new.wait(timeout=10):
            raise TimeoutError("Stale render did not finish")
        return ARTIFACTS["pdf"]

    monkeypatch.setattr("fixture.mcp_report_exports.render_export", old_render)
    with ThreadPoolExecutor(max_workers=2) as workers:
        stale = workers.submit(process_export, database, clock)
        try:
            assert old_rendering.wait(timeout=5)
            recovery.close_reads(database)
            recovery.restore_backup(database, backup.stem, now=now)
            assert recovery.replay_batch(database) == 0
            recovery.reopen_reads(database, now=now)
            new_job = claim_report(database, clock)
            assert (new_job.job_id, new_job.generation) == (old_job.job_id, old_job.generation)
            assert not complete_report(database, old_job, clock)
            assert complete_report(database, new_job, clock)

            monkeypatch.setattr("fixture.mcp_report_exports.render_export", fresh_render)
            replacement = workers.submit(process_export, database, clock)
            assert new_rendering.wait(timeout=5)
            finish_old.set()
            assert stale.result(timeout=5) is False
            assert json.load(owner.request(status))["download"] is None
        finally:
            finish_old.set()
            finish_new.set()
        assert replacement.result(timeout=5)

    link = json.load(owner.request(status))["download"]["path"]
    assert owner.request(link).read() == ARTIFACTS["pdf"]
    assert recovery.purge(database, now=now) == recovery.purge(database, now=now) == 0
    assert stale_artifact not in database.read_bytes()


def test_restore_cannot_reactivate_old_sign_in_or_consumed_refresh(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    owner = Browser(local)
    signed_in = owner.request("/sign-in", fields={"driver": "driver-a", "continue": "/account/connections"})
    cookie = signed_in.headers["Set-Cookie"].split(";", 1)[0]
    credentials = owner.approve("reports:author")
    report = publish(owner, credentials["access_token"], database, OBSERVED, time)
    monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda name, _: ARTIFACTS[name])
    _, _, link = ready_exports(owner, report, database, time)["pdf"]
    backup = recovery.create_backup(database)
    owner.sign_in("driver-b")
    refresh = {"grant_type": "refresh_token", "refresh_token": credentials["refresh_token"]}
    assert owner.token(**refresh).code == 200

    recovery.close_reads(database)
    recovery.restore_backup(database, backup.stem)
    assert recovery.replay_batch(database) == 2
    recovery.reopen_reads(database)
    old_session = Browser(local)
    response = old_session.request(link, headers={"Cookie": cookie, "Range": "bytes=0-4"})
    assert response.code == 401 and response.read() == b"" and "Content-Range" not in response.headers
    assert owner.token(**refresh).code == 400


@pytest.mark.parametrize("range_header", ["bytes=0-4", "bytes=999-"])
def test_download_prepared_before_withdrawal_releases_no_bytes(local, tmp_path, monkeypatch, range_header):
    database = tmp_path / "mcp.sqlite3"
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    report = publish(owner, access, database, OBSERVED, time)
    monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda name, _: ARTIFACTS[name])
    _, _, link = ready_exports(owner, report, database, time)["pdf"]
    gate = mcp_recovery.acquire_response_gate

    def withdraw_before_send(*args, **kwargs):
        recovery.delete_source(database, "driver-a", OBSERVED)
        return gate(*args, **kwargs)

    monkeypatch.setattr(mcp_recovery, "acquire_response_gate", withdraw_before_send)
    response = owner.request(link, headers={"Range": range_header})
    assert response.code == 503 and response.read() == b"" and "Content-Range" not in response.headers


@pytest.mark.parametrize("restore", [False, True], ids=["before-copy", "during-replay"])
def test_purge_converges_when_recovery_is_paused(local, tmp_path, monkeypatch, restore):
    database = tmp_path / "mcp.sqlite3"
    captured = time()
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    report = publish(owner, access, database, OBSERVED, time)
    monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda name, _: ARTIFACTS[name])
    ready_exports(owner, report, database, time)
    backup = recovery.create_backup(database, now=captured)
    if restore:
        recovery.delete_source(database, "driver-a", OBSERVED, now=captured + 1)
    recovery.close_reads(database)
    if restore:
        recovery.restore_backup(database, backup.stem, now=captured + 2)
    assert ARTIFACTS["pdf"] in database.read_bytes()

    deadline = captured + 30 * 86400 + 5
    assert recovery.purge(database, now=deadline) == 1
    assert owner.request(report).code == 503
    assert not backup.exists() and ARTIFACTS["pdf"] not in database.read_bytes()
    if restore:
        assert recovery.replay_batch(database) == 0
    assert recovery.purge(database, now=deadline) == 0
