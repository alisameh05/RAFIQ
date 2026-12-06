"""PDF worker and private download exercises through the loopback HTTP fixture."""

from datetime import datetime
import json
import shutil
import sqlite3
import subprocess
from time import time
from uuid import uuid4

import pytest

from fixture.mcp_report_exports import cleanup_exports, process_export
from test_mcp_local import Browser, OBSERVED, local, prepare_export, published_export_report


def test_failed_pdf_is_recoverable_without_replaying_a_failed_render(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    key = str(uuid4())
    status_path = json.load(prepare_export(owner, report, key))["statusPath"]

    def fail(_):
        raise OSError("Fixture renderer unavailable")

    monkeypatch.setattr("fixture.mcp_report_pdf.render_report_pdf", fail)
    assert process_export(database)
    failure = json.load(owner.request(status_path))
    assert failure["format"] == "pdf" and failure["job"]["state"] == "failed"
    assert failure["download"] is None
    assert json.load(prepare_export(owner, report, key)) == failure
    retry = json.load(prepare_export(owner, report, str(uuid4())))
    assert retry["statusPath"] != status_path
    assert json.load(owner.request(status_path)) == failure


def test_reclaimed_pdf_lease_fences_the_interrupted_worker(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    status_path = json.load(prepare_export(owner, report, str(uuid4())))["statusPath"]
    now = time()

    def interrupted(_):
        nonlocal now
        now += 61
        monkeypatch.setattr("fixture.mcp_report_pdf.render_report_pdf", lambda _: b"%PDF-current")
        assert process_export(database, lambda: now)
        return b"%PDF-stale"

    monkeypatch.setattr("fixture.mcp_report_pdf.render_report_pdf", interrupted)
    assert process_export(database, lambda: now)
    download = json.load(owner.request(status_path))["download"]
    assert owner.request(download["path"]).read() == b"%PDF-current"


def test_a_source_deleted_during_pdf_render_blocks_publication(local, tmp_path, monkeypatch):
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    status_path = json.load(prepare_export(owner, report, str(uuid4())))["statusPath"]

    def delete_source(_):
        with sqlite3.connect(database) as db:
            db.execute("DELETE FROM driving_sessions WHERE id=?", (OBSERVED,))
        return b"%PDF-withdrawn"

    monkeypatch.setattr("fixture.mcp_report_pdf.render_report_pdf", delete_source)
    assert process_export(database)
    assert owner.request(status_path).code == 404
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT COUNT(content) FROM report_exports").fetchone() == (0,)
    assert not process_export(database)


@pytest.mark.parametrize("format_name", ["pdf", "docx"])
@pytest.mark.parametrize("loss", ["expired", "deleted", "suspended"])
def test_invalid_export_is_denied_and_private_bytes_are_removed(local, tmp_path, monkeypatch, loss, format_name):
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    status_path = json.load(prepare_export(owner, report, str(uuid4()), format_name))["statusPath"]
    if format_name == "pdf":
        monkeypatch.setattr("fixture.mcp_report_pdf.render_report_pdf", lambda _: b"%PDF-fixture")
    else:
        pytest.importorskip("docx")
    assert process_export(database)
    grant = json.load(owner.request(status_path))["download"]["path"]
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT COUNT(content) FROM report_exports").fetchone() == (1,)
        if loss == "expired":
            db.execute("UPDATE report_snapshots SET expires=?", (time(),))
        elif loss == "deleted":
            db.execute("DELETE FROM driving_sessions WHERE id=?", (OBSERVED,))
        else:
            db.execute("UPDATE report_accounts SET active=0 WHERE driver='driver-a'")
    denied = 403 if loss == "suspended" else 404
    assert owner.request(status_path).code == denied
    for headers in ({}, {"Range": "bytes=0-4"}):
        response = owner.request(grant, headers=headers)
        assert response.code == denied and response.read() == b""
        assert "Content-Range" not in response.headers
    assert prepare_export(owner, report, str(uuid4()), format_name).code == denied
    cleanup_exports(database, time())
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT COUNT(*) FROM report_exports").fetchone() == (0,)
        assert db.execute("SELECT COUNT(*) FROM report_export_requests").fetchone() == (0,)


@pytest.mark.parametrize(("format_name", "type_name", "media_type", "signature"), [
    ("pdf", "weasyprint", "application/pdf", b"%PDF-"),
    ("docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b"PK\x03\x04"),
])
def test_export_delivery_rechecks_session_ranges_and_exact_link_expiry(
    local, tmp_path, monkeypatch, format_name, type_name, media_type, signature,
):
    pytest.importorskip(type_name)
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    key = str(uuid4())
    pending = json.load(prepare_export(owner, report, key, format_name))
    status_path = pending["statusPath"]
    now = float(int(time()))
    monkeypatch.setattr("fixture.mcp_local.time", lambda: now)
    assert process_export(database, lambda: now)
    export = json.load(owner.request(status_path))
    grant = export["download"]
    assert export["job"]["state"] == "ready"
    until = datetime.fromisoformat(grant["expiresAt"]).timestamp()
    assert until - now == 300

    full = owner.request(grant["path"])
    content = full.read()
    assert full.code == 200 and content.startswith(signature)
    assert full.headers["Content-Type"] == media_type
    assert full.headers["Content-Disposition"] == f'attachment; filename="rafiq-report.{format_name}"'
    assert full.headers["Cache-Control"] == "no-store"
    assert int(full.headers["Content-Length"]) == len(content)
    for header, start, end in [
        ("bytes=4-10", 4, 10),
        ("bytes=14-", 14, len(content) - 1),
        ("bytes=-8", len(content) - 8, len(content) - 1),
    ]:
        part = owner.request(grant["path"], headers={"Range": header})
        assert part.code == 206
        assert part.headers["Content-Range"] == f"bytes {start}-{end}/{len(content)}"
        assert part.read() == content[start:end + 1]
    for header in ("bytes=1-2,4-5", f"bytes={len(content)}-"):
        refused = owner.request(grant["path"], headers={"Range": header})
        assert refused.code == 416 and refused.read() == b""
        assert refused.headers["Content-Range"] == f"bytes */{len(content)}"

    another_session = Browser(local)
    another_session.sign_in("driver-a")
    other = Browser(local)
    other.sign_in("driver-b")
    for browser, code in [(Browser(local), 401), (other, 404), (another_session, 404)]:
        for headers in ({}, {"Range": "bytes=4-10"}):
            denied = browser.request(grant["path"], headers=headers)
            assert denied.code == code and denied.read() == b""
            assert "Content-Range" not in denied.headers

    now = until - 0.001
    assert owner.request(grant["path"]).code == 200
    assert json.load(owner.request(status_path)) == export
    now = until
    for headers in ({}, {"Range": "bytes=4-10"}):
        denied = owner.request(grant["path"], headers=headers)
        assert denied.code == 404 and denied.read() == b""
    assert json.load(owner.request(status_path))["download"] is None
    assert json.load(prepare_export(owner, report, key, format_name))["download"] is None
    reissued = json.load(prepare_export(owner, report, str(uuid4()), format_name))
    fresh = reissued["download"]
    assert reissued["exportId"] == export["exportId"] and fresh["path"] != grant["path"]
    assert datetime.fromisoformat(fresh["expiresAt"]).timestamp() == until + 300
    assert json.load(owner.request(status_path))["download"] is None
    assert owner.request(fresh["path"]).read() == content
    assert not process_export(database, lambda: now)
    owner.sign_in("driver-b")
    assert owner.request(fresh["path"]).code == 404
    owner.sign_in("driver-a")
    assert owner.request(fresh["path"]).code == 404


def test_trend_pdf_uses_the_benchmark_frozen_at_authoring(local, tmp_path):
    pytest.importorskip("weasyprint")
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database, {
        "requestId": str(uuid4()), "kind": "personalTrend",
        "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []},
    })
    snapshot = json.load(owner.request(report))
    assert snapshot["benchmark"]["datasetVersion"] == "synthetic-controlled-v1"
    preview = owner.request(report.replace("/api/v1", "/account")).read().decode()
    for expected in ("0.375 ratio", "synthetic-controlled-v1", "950 ms", "0.5 perHour",
                     "Synthetic controlled benchmark for the local fixture only.", "Source 2", "Source 3"):
        assert expected in preview
    pending = json.load(prepare_export(owner, report, str(uuid4())))
    assert process_export(database)
    path = json.load(owner.request(pending["statusPath"]))["download"]["path"]
    pdf = owner.request(path).read()
    assert pdf.startswith(b"%PDF-")
    output = tmp_path / "reviewed-trend.pdf"
    output.write_bytes(pdf)
    if pdftotext := shutil.which("pdftotext"):
        printed = subprocess.check_output([pdftotext, str(output), "-"], encoding="utf-8", timeout=10)
        printed = " ".join(printed.split())
        for expected in ("0.375 ratio", "Denominator 2 sessions", "Source 2, Source 3", "synthetic-trend-1",
                         "Coverage is unavailable for the fully paused session.", "synthetic-controlled-v1", "950 ms",
                         "0.5 perHour", "Synthetic controlled benchmark for the local fixture only.",
                         "Recall by behavior (ratio)", "0.8181818181818182 ratio"):
            assert expected in printed
