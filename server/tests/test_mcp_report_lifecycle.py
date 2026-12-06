"""REP-04 checks through the loopback MCP, review and download boundaries."""

from contextlib import contextmanager
from datetime import UTC, datetime
import json
import sqlite3
from time import time
from uuid import uuid4

import pytest

from fixture import mcp_local, mcp_reports
from fixture.mcp_report_exports import cleanup_exports, process_export
from fixture.mcp_reports import claim_report, complete_report
from test_mcp_local import (
    Browser, LOST, OBSERVED, draft_for, local, prepare_export, published_export_report, report_result, start_session,
)


ARTIFACTS = {"pdf": b"%PDF-fixture", "docx": b"PK\x03\x04fixture"}


def revoke_author(owner):
    grant = next(item for item in owner.grants() if item["scope"] == "reports:author")
    assert owner.request("/api/v1/connections/mcp/grants/" + grant["grantId"], method="DELETE",
                         headers={"Origin": owner.origin}).code == 204


@pytest.mark.parametrize("boundary", ["evidence", "submission"])
def test_source_expiry_during_an_mcp_call_releases_no_evidence_or_acceptance(local, tmp_path, monkeypatch, boundary):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    now = time()
    cutoff = now + 10
    with sqlite3.connect(database) as db:
        db.execute("UPDATE driving_sessions SET expires=? WHERE id=?", (cutoff, OBSERVED))
    monkeypatch.setattr("fixture.mcp_local.time", lambda: now)
    queued = report_result(owner, access, "start_report", start_session())
    job = {"jobId": queued["jobId"]}
    assert complete_report(database, claim_report(database, lambda: now), lambda: now)

    def cross_expiry(operation):
        def wrapped(*args):
            nonlocal now
            now = cutoff
            return operation(*args)
        return wrapped

    if boundary == "evidence":
        monkeypatch.setattr(mcp_reports, "authoring_options", cross_expiry(mcp_reports.authoring_options))
        result = report_result(owner, access, "get_report_inputs", job)
    else:
        inputs = report_result(owner, access, "get_report_inputs", job)
        monkeypatch.setattr(mcp_reports, "validate_draft", cross_expiry(mcp_reports.validate_draft))
        result = report_result(owner, access, "submit_report_draft", draft_for(inputs, *inputs["claimOptions"]))
    missing = report_result(owner, access, "get_report_status", {"jobId": uuid4().hex})
    assert result == missing and missing["code"] == "resourceUnavailable"
    assert claim_report(database, lambda: now) is None
    owner_status = json.load(owner.request("/api/v1/report-jobs/" + job["jobId"]))["job"]
    assert owner_status["state"] == "blocked" and owner_status["reasonCode"] == "sourceUnavailable"


@pytest.mark.parametrize("boundary", ["evidence", "submission"])
def test_revocation_committed_before_mcp_release_denies_the_in_flight_call(local, tmp_path, monkeypatch, boundary):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    job = {"jobId": report_result(owner, access, "start_report", start_session())["jobId"]}
    assert complete_report(database, claim_report(database))
    revoke_before_release = False
    transaction = mcp_local.open_transaction

    @contextmanager
    def revoke_after_commit(*args, **kwargs):
        nonlocal revoke_before_release
        with transaction(*args, **kwargs) as db:
            yield db
        if revoke_before_release:
            revoke_before_release = False
            # Revoke through the real owner route while the MCP response is still held.
            revoke_author(owner)

    def request_revocation(operation):
        def wrapped(*args):
            nonlocal revoke_before_release
            result = operation(*args)
            revoke_before_release = True
            return result
        return wrapped

    monkeypatch.setattr(mcp_local, "open_transaction", revoke_after_commit)
    if boundary == "evidence":
        monkeypatch.setattr(mcp_reports, "authoring_options", request_revocation(mcp_reports.authoring_options))
        response = owner.rpc(access, "tools/call", "get_report_inputs", job)
    else:
        inputs = report_result(owner, access, "get_report_inputs", job)
        monkeypatch.setattr(mcp_reports, "validate_draft", request_revocation(mcp_reports.validate_draft))
        response = owner.rpc(access, "tools/call", "submit_report_draft", draft_for(inputs, *inputs["claimOptions"]))
    assert response.code == 403 and "result" not in json.load(response)
    assert claim_report(database) is None
    status = json.load(owner.request("/api/v1/report-jobs/" + job["jobId"]))["job"]
    assert status["state"] == "blocked" and status["reasonCode"] == "revoked"


def test_author_only_revocation_fences_publication_and_preserves_owner_exports(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    access = owner.approve("reports:author", "driving:read")["access_token"]
    queued = report_result(owner, access, "start_report", start_session())
    job = {"jobId": queued["jobId"]}
    assert complete_report(database, claim_report(database))
    inputs = report_result(owner, access, "get_report_inputs", job)
    draft = draft_for(inputs, *inputs["claimOptions"])
    assert report_result(owner, access, "submit_report_draft", draft)["outcome"] == "accepted"
    publishing = claim_report(database)
    status_paths = [json.load(prepare_export(owner, report, str(uuid4()), name))["statusPath"] for name in ARTIFACTS]

    def render_across_revocation(name, _):
        monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda format_name, _: ARTIFACTS[format_name])
        revoke_author(owner)
        return ARTIFACTS[name]

    monkeypatch.setattr("fixture.mcp_report_exports.render_export", render_across_revocation)
    assert process_export(database)
    assert process_export(database)
    assert not complete_report(database, publishing)
    assert owner.rpc(access, "tools/call", "get_report_inputs", job).code == 403
    assert owner.rpc(access, "tools/call", "submit_report_draft", draft).code == 403
    assert owner.rpc(access, "tools/call", "list_sessions").code == 200
    renewed = owner.approve("reports:author")["access_token"]
    assert report_result(owner, renewed, "get_report_status", job)["code"] == "resourceUnavailable"
    status = json.load(owner.request("/api/v1/report-jobs/" + job["jobId"]))["job"]
    assert status["state"] == "blocked" and status["reasonCode"] == "revoked"
    assert owner.request(report).code == 200
    for path in status_paths:
        status = json.load(owner.request(path))
        response = owner.request(status["download"]["path"])
        assert response.code == 200 and response.read() == ARTIFACTS[status["format"]]


@pytest.mark.parametrize("loss", ["deleted", "expired"])
def test_lost_source_withdraws_both_links_and_allows_a_new_version(local, tmp_path, monkeypatch, loss):
    database = tmp_path / "mcp.sqlite3"
    monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda name, _: ARTIFACTS[name])
    owner, report = published_export_report(local, database)
    [item] = json.load(owner.request("/api/v1/reports"))["items"]
    status_path = "/api/v1/report-jobs/" + item["job"]["jobId"]
    links = []
    for name in ARTIFACTS:
        pending = json.load(prepare_export(owner, report, str(uuid4()), name))
        assert process_export(database)
        links.append(json.load(owner.request(pending["statusPath"]))["download"]["path"])
    with sqlite3.connect(database) as db:
        source = db.execute("SELECT * FROM driving_sessions WHERE id=?", (OBSERVED,)).fetchone()
        if loss == "deleted":
            db.execute("DELETE FROM driving_sessions WHERE id=?", (OBSERVED,))
        else:
            db.execute("UPDATE driving_sessions SET expires=0 WHERE id=?", (OBSERVED,))
    for link in links:
        for headers in ({}, {"Range": "bytes=0-4"}, {"Range": "bytes=999-"}):
            response = owner.request(link, headers=headers)
            assert response.code == 404 and response.read() == b"" and "Content-Range" not in response.headers
    assert owner.request(report).code == 404
    item = json.load(owner.request(status_path))
    assert item["job"]["state"] == "withdrawn" and item["reportId"] is None
    other = Browser(local)
    other.sign_in("driver-b")
    html_path = report.replace("/api/v1/", "/account/")
    assert b"Report withdrawn" in owner.request(html_path).read()
    assert b"Report unavailable" in other.request(html_path).read()
    assert other.request(status_path).code == 404
    cleanup_exports(database, time())
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT snapshot FROM report_snapshots").fetchone() == ("",)
        assert db.execute("SELECT count(*) FROM report_submissions").fetchone() == (0,)
        assert db.execute("SELECT count(*) FROM report_exports").fetchone() == (0,)
        # Reintroducing a stale source row cannot revive an already withdrawn result.
        db.execute("INSERT OR REPLACE INTO driving_sessions VALUES (?, ?, ?, ?, ?, ?)", source)
    assert owner.request(report).code == 404
    assert json.load(owner.request(status_path))["job"]["state"] == "withdrawn"

    new_owner, new_report = published_export_report(local, database, start_session(LOST))
    assert new_report != report
    snapshot = json.load(new_owner.request(new_report))
    assert [source["sessionId"] for source in snapshot["sources"]] == [LOST]
    assert new_owner.request(report).code == 404


@pytest.mark.parametrize("legacy", [False, True])
def test_report_retention_starts_at_creation_even_when_publication_is_later(local, tmp_path, monkeypatch, legacy):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    now = float(int(time()))
    created = now
    deadline = created + 30 * 86400
    monkeypatch.setattr("fixture.mcp_local.time", lambda: now)
    with sqlite3.connect(database) as db:
        db.execute("UPDATE driving_sessions SET expires=? WHERE id=?", (deadline + 86400, OBSERVED))

    queued = report_result(owner, access, "start_report", start_session())
    job = {"jobId": queued["jobId"]}
    assert complete_report(database, claim_report(database, lambda: now), lambda: now)
    inputs = report_result(owner, access, "get_report_inputs", job)
    draft = draft_for(inputs, *inputs["claimOptions"])
    assert report_result(owner, access, "submit_report_draft", draft)["outcome"] == "accepted"
    now += 60
    assert complete_report(database, claim_report(database, lambda: now), lambda: now)
    [item] = json.load(owner.request("/api/v1/reports"))["items"]
    report = "/api/v1/reports/" + item["reportId"]
    if legacy:
        with sqlite3.connect(database) as db:
            snapshot = json.loads(db.execute("SELECT snapshot FROM report_snapshots").fetchone()[0])
            snapshot["createdAt"] = datetime.fromtimestamp(now, UTC).isoformat()
            snapshot["expiresAt"] = datetime.fromtimestamp(deadline + 60, UTC).isoformat()
            db.execute("UPDATE report_snapshots SET snapshot=?, fingerprint=?, expires=?",
                       (mcp_reports.canonical(snapshot), mcp_reports.revision(snapshot), deadline + 60))
            db.execute("ALTER TABLE report_jobs DROP COLUMN terminal_reason")
        mcp_local.create_app(local, database)
    snapshot = json.load(owner.request(report))
    assert datetime.fromisoformat(snapshot["createdAt"]).timestamp() == (now if legacy else created)
    assert datetime.fromisoformat(snapshot["expiresAt"]).timestamp() == deadline
    [item] = json.load(owner.request("/api/v1/reports"))["items"]
    assert item["expiresAt"] == snapshot["expiresAt"]
    html = owner.request(report.replace("/api/v1/", "/account/")).read().decode()
    assert f'data-expires="{snapshot["expiresAt"]}"' in html

    now = deadline - 1
    owner.sign_in("driver-a")
    monkeypatch.setattr("fixture.mcp_report_exports.render_export", lambda *_: b"%PDF-fixture")
    pending = json.load(prepare_export(owner, report, str(uuid4())))
    assert process_export(database, lambda: now)
    grant = json.load(owner.request(pending["statusPath"]))["download"]
    assert datetime.fromisoformat(grant["expiresAt"]).timestamp() == deadline
    assert owner.request(grant["path"]).code == 200
    now = deadline
    denied = owner.request(grant["path"], headers={"Range": "bytes=0-3"})
    assert denied.code == 404 and denied.read() == b"" and "Content-Range" not in denied.headers
    assert owner.request(report).code == 404
    assert b"Report expired" in owner.request(report.replace("/api/v1/", "/account/")).read()
