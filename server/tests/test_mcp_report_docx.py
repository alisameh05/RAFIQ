"""Word delivery and content checks through the private report fixture."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime
from io import BytesIO
import json
from time import time
from uuid import uuid4

import pytest

from fixture.mcp_report_exports import process_export
from test_mcp_local import local, prepare_export, published_export_report


DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def test_word_renders_the_frozen_trend_snapshot(local, tmp_path):
    Document = pytest.importorskip("docx").Document

    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database, {
        "requestId": str(uuid4()), "kind": "personalTrend",
        "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []},
    })
    snapshot = json.load(owner.request(report))
    review = owner.request(report.replace("/api/v1", "/account")).read().decode()
    key = str(uuid4())
    pending = prepare_export(owner, report, key, "docx")
    assert pending.code == 202
    status = json.load(pending)["statusPath"]
    assert process_export(database)
    ready = json.load(owner.request(status))
    assert ready["format"] == "docx"
    assert ready["job"]["state"] == "ready"
    assert json.load(prepare_export(owner, report, key, "docx")) == ready

    before = time()
    attachment = owner.request(ready["download"]["path"])
    assert attachment.code == 200
    assert attachment.headers["Content-Type"] == DOCX_TYPE
    assert attachment.headers["Content-Disposition"] == 'attachment; filename="rafiq-report.docx"'
    assert attachment.headers["Cache-Control"] == "no-store"
    assert datetime.fromisoformat(ready["download"]["expiresAt"]).timestamp() <= before + 300
    content = attachment.read()
    (tmp_path / "reviewed-trend.docx").write_bytes(content)
    document = Document(BytesIO(content))
    text = " ".join(paragraph.text for paragraph in document.paragraphs)
    assert document.core_properties.title == snapshot["title"]
    assert "<details><summary" in review
    for expected in (
        "report-snapshot-1", "0.375 ratio", "Denominator 2 sessions", "synthetic-trend-1",
        "Equal-weight mean across sessions with measurable coverage.", "Source 2", "Source 3",
        "Coverage is unavailable for the fully paused session.", "synthetic-controlled-v1",
        "950 ms", "0.5 perHour", "Synthetic controlled benchmark for the local fixture only.",
    ):
        assert expected in review and expected in text
    table = document.tables[0]
    assert [cell.text for cell in table.rows[0].cells] == [
        "Measure", "Drowsiness", "Distraction",
    ]
    assert table.cell(2, 1).text == "0.8181818181818182 ratio"
    assert '0.8181818181818182 ratio' in review


def test_pdf_and_word_can_prepare_together_and_word_failure_leaves_pdf_ready(local, tmp_path, monkeypatch):
    pytest.importorskip("docx")
    pytest.importorskip("weasyprint")
    database = tmp_path / "mcp.sqlite3"
    owner, report = published_export_report(local, database)
    pdf_key, word_key = str(uuid4()), str(uuid4())
    with ThreadPoolExecutor(max_workers=2) as pool:
        pdf_request = pool.submit(prepare_export, owner, report, pdf_key, "pdf")
        word_request = pool.submit(prepare_export, owner, report, word_key, "docx")
        pdf, word = pdf_request.result(), word_request.result()
    assert pdf.code == word.code == 202
    pdf_status = json.load(pdf)["statusPath"]
    word_status = json.load(word)["statusPath"]
    assert json.load(owner.request(pdf_status))["job"]["state"] == "queued"
    assert json.load(owner.request(word_status))["job"]["state"] == "queued"
    assert prepare_export(owner, report, word_key, "pdf").code == 409

    def fail(_):
        raise OSError("Word renderer unavailable")

    with monkeypatch.context() as patch:
        patch.setattr("fixture.mcp_report_docx.render_report_docx", fail)
        assert process_export(database)
        assert process_export(database)
    pdf_ready = json.load(owner.request(pdf_status))
    word_failure = json.load(owner.request(word_status))
    assert pdf_ready["job"]["state"] == "ready"
    assert word_failure["job"]["state"] == "failed" and word_failure["download"] is None
    pdf_content = owner.request(pdf_ready["download"]["path"]).read()
    assert pdf_content.startswith(b"%PDF-")
    assert json.load(prepare_export(owner, report, word_key, "docx")) == word_failure

    retry = json.load(prepare_export(owner, report, str(uuid4()), "docx"))
    assert retry["statusPath"] != word_status
    assert process_export(database)
    word_ready = json.load(owner.request(retry["statusPath"]))
    assert word_ready["job"]["state"] == "ready"
    assert owner.request(word_ready["download"]["path"]).read().startswith(b"PK\x03\x04")
    assert json.load(owner.request(pdf_status)) == pdf_ready
    assert owner.request(pdf_ready["download"]["path"]).read() == pdf_content


def test_word_layout_accepts_long_findings_and_a_dense_benchmark(local, tmp_path):
    Document = pytest.importorskip("docx").Document
    from fixture.mcp_report_docx import render_report_docx

    owner, report = published_export_report(local, tmp_path / "mcp.sqlite3", {
        "requestId": str(uuid4()), "kind": "personalTrend",
        "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []},
    })
    snapshot = json.load(owner.request(report))
    finding = snapshot["findings"][0]
    snapshot["findings"] = [
        {**finding, "claim": f"Layout sample {index + 1}. " + (finding["claim"] + " ") * 5}
        for index in range(8)
    ]
    benchmark = snapshot["benchmark"]
    benchmark["datasetVersion"] = "synthetic-layout-v1"
    for behavior in ("phone use", "eating", "drinking"):
        entry = deepcopy(benchmark["classes"][1])
        entry["behavior"] = behavior
        entry["f1"] = {"status": "unavailable", "reason": "synthetic layout check"}
        benchmark["classes"].append(entry)

    content = render_report_docx(snapshot)
    (tmp_path / "long-findings.docx").write_bytes(content)
    document = Document(BytesIO(content))
    paragraphs = [paragraph.text for paragraph in document.paragraphs]
    assert snapshot["findings"][-1]["claim"] in paragraphs
    assert paragraphs.count("Evidence") == 8
    table = document.tables[0]
    assert (len(table.rows), len(table.columns)) == (11, 6)
    assert table.rows[0]._tr.xpath("./w:trPr/w:tblHeader")
    assert table.cell(3, 3).text == "Unavailable (synthetic layout check)"
