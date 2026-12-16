"""Exercise the loopback OAuth and MCP HTTP boundaries with synthetic drivers."""

import asyncio
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from threading import Barrier, Thread
from time import monotonic, sleep, time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPCookieProcessor, Request, build_opener, urlopen
from uuid import UUID, uuid4
import json
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys

import httpx
import pytest
import uvicorn
from sqlalchemy import create_engine

from fixture.accounts import AccountSettings, create_account_app
from fixture.mcp_local import create_app
from fixture.mcp_recovery_operator import close_reads, create_backup, reopen_reads, replay_batch, restore_backup
from fixture.mcp_reports import LEASE_SECONDS, claim_report, complete_report


READ_TOOLS = {"list_sessions", "get_session_summary", "get_session_analytics", "list_session_events"}
REPORT_TOOLS = {"start_report", "get_report_status", "get_report_inputs", "submit_report_draft"}
PAUSED = "10000000-0000-4000-8000-000000000001"
LOST = "10000000-0000-4000-8000-000000000002"
OBSERVED = "10000000-0000-4000-8000-000000000003"
OTHER_DRIVER = "10000000-0000-4000-8000-000000000004"
OPEN_SESSION = "10000000-0000-4000-8000-000000000005"


@pytest.fixture
def local(tmp_path):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        origin = f"http://127.0.0.1:{port}"
        app = create_app(origin, tmp_path / "mcp.sqlite3")
        server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
        thread = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            deadline = monotonic() + 5
            while True:
                try:
                    with urlopen(origin + "/.well-known/oauth-protected-resource/mcp", timeout=1):
                        break
                except URLError:
                    if monotonic() >= deadline:
                        raise
                    sleep(0.02)
            yield origin
        finally:
            server.should_exit = True
            thread.join(timeout=5)


def test_discovers_exact_resource_and_public_pkce_issuer(local):
    with urlopen(local + "/.well-known/oauth-protected-resource/mcp") as response:
        resource = json.load(response)
    assert resource["resource"] == local + "/mcp"
    assert resource["authorization_servers"] == [local]
    assert resource["scopes_supported"] == ["driving:read", "reports:author"]
    with urlopen(local + "/.well-known/oauth-authorization-server") as response:
        issuer = json.load(response)
    assert issuer["issuer"] == local
    assert issuer["code_challenge_methods_supported"] == ["S256"]
    assert issuer["token_endpoint_auth_methods_supported"] == ["none"]

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Browser:
    """Send requests through the same HTTP boundary as a browser or client."""

    def __init__(self, origin):
        self.origin = origin
        self.http = build_opener(HTTPCookieProcessor(), NoRedirect())
        self.verifier = "a-valid-pkce-verifier-for-the-synthetic-client-123"
        self.state = "reference-client-test-state"
        self.client = "https://reference-client.example/metadata.json"
        self.redirect = "http://127.0.0.1:8766/callback"

    def request(self, path, *, fields=None, headers=None, method=None, payload=None):
        headers = dict(headers or {})
        if fields is not None:
            headers.setdefault("Origin", self.origin)
            payload = urlencode(fields, doseq=True).encode()
        try:
            return self.http.open(Request(self.origin + path, data=payload, headers=headers, method=method), timeout=5)
        except HTTPError as response:
            return response

    def sign_in(self, driver):
        assert self.request("/sign-in", fields={"driver": driver, "continue": "/account/connections"}).code == 303

    def authorize(self, **changes):
        challenge = urlsafe_b64encode(sha256(self.verifier.encode()).digest()).decode().rstrip("=")
        fields = dict(client_id=self.client, redirect_uri=self.redirect, response_type="code", state=self.state,
                      code_challenge_method="S256", code_challenge=challenge, resource=self.origin + "/mcp",
                      scope="driving:read reports:author")
        return self.request("/oauth/authorize?" + urlencode(fields | changes))

    def decide(self, ticket, scopes, decision="allow", *, attempt=0):
        return self.request(ticket, fields={"decision": decision, "scope": scopes, "attempt": attempt})

    def handoff(self, ticket):
        response = self.request(ticket + "/return")
        assert response.code == 303
        redirect = urlsplit(response.headers["Location"])
        assert redirect._replace(query="").geturl() == self.redirect
        result = parse_qs(redirect.query)
        assert result.pop("state") == [self.state]
        assert result.pop("iss") == [self.origin]
        return result

    def token(self, **changes):
        fields = dict(client_id=self.client, resource=self.origin + "/mcp",
                      grant_type="authorization_code", redirect_uri=self.redirect, code_verifier=self.verifier)
        return self.request("/oauth/token", fields=fields | changes)

    def rpc(self, authorization, method, name=None, arguments=None, **extra_headers):
        revision = extra_headers.pop("revision", "2026-07-28")
        params = {"_meta": {"io.modelcontextprotocol/protocolVersion": revision}}
        headers = {"Authorization": "Bearer " + authorization, "Content-Type": "application/json",
                   "Mcp-Protocol-Version": revision, "Mcp-Method": method,
                   "Accept": "application/json, text/event-stream"}
        if name:
            params["name"] = name
            params["arguments"] = {} if arguments is None else arguments
            headers["Mcp-Name"] = name
        return self.request("/mcp", headers=headers | extra_headers,
                            payload=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode())

    def grants(self):
        return json.load(self.request("/api/v1/connections/mcp"))["grants"]

    def approve(self, *scopes):
        ticket = self.authorize().headers["Location"]
        assert self.decide(ticket, scopes).code == 303
        return json.load(self.token(code=self.handoff(ticket)["code"][0]))


def report_result(browser, access, name, args):
    response = browser.rpc(access, "tools/call", name, args)
    assert response.code == 200
    result = json.load(response)["result"]
    if result.get("isError"):
        return json.loads(result["content"][0]["text"])
    assert json.loads(result["content"][0]["text"]) == result["structuredContent"]
    return result["structuredContent"]


def start_session(session_id=OBSERVED):
    return {"requestId": str(uuid4()), "kind": "session", "sessionId": session_id}


def draft_for(inputs, *options):
    findings = [{"sectionId": option["sectionId"], "sectionVersion": inputs["sectionVersions"][option["sectionId"]],
                 "claim": option["claim"], "evidenceIds": [option["evidenceId"]]} for option in options]
    return {"jobId": inputs["jobId"], "submissionId": str(uuid4()), "inputVersion": inputs["inputVersion"],
            "draftVersion": inputs["draftVersion"], "templateVersion": inputs["template"]["version"],
            "title": inputs["allowedTitles"][0], "findings": findings}


def test_rejected_draft_can_be_corrected_and_only_owner_reads_checked_report(local, tmp_path):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    job = report_result(owner, access, "start_report", start_session())
    assert complete_report(database, claim_report(database))
    query = {"jobId": job["jobId"]}
    inputs = report_result(owner, access, "get_report_inputs", query)
    figure = next(item for item in inputs["evidence"] if item["figure"]["metricCode"] == "incidentCount")
    draft = query | {
        "submissionId": str(uuid4()), "inputVersion": "report-input-1", "draftVersion": "report-draft-1",
        "templateVersion": "session-1", "title": "Controlled session review",
        "findings": [{"sectionId": "incidents", "sectionVersion": "1", "evidenceIds": [figure["evidenceId"]],
                      "claim": "The session recorded 999 qualifying incidents."}],
    }
    rejected = report_result(owner, access, "submit_report_draft", draft)
    assert rejected == {"job": query | {"state": "revisionRequired"}, "outcome": "revisionRequired",
                        "errors": [{"pointer": "/findings/0/claim", "code": "unsupportedClaim"}]}
    draft["submissionId"] = str(uuid4())
    draft["findings"][0]["claim"] = "The session recorded a qualifying incident."
    accepted = report_result(owner, access, "submit_report_draft", draft)
    assert accepted == {"job": query | {"state": "processing"}, "outcome": "accepted"}
    assert complete_report(database, claim_report(database))
    items = json.load(owner.request("/api/v1/reports"))["items"]
    assert len(items) == 1 and items[0]["job"]["state"] == "ready"
    path = "/api/v1/reports/" + items[0]["reportId"]
    snapshot = json.load(owner.request(path))
    assert snapshot["findings"][0]["figures"][0]["metric"]["value"] == 1
    other = Browser(local)
    other.sign_in("driver-b")
    assert other.request(path).code == 404
    assert Browser(local).request(path, headers={"Authorization": "Bearer " + access}).code == 401
    assert owner.rpc(access, "tools/call", "get_report", {"reportId": snapshot["reportId"]}).code == 400
    assert owner.request(path, headers={"Authorization": "Bearer " + access}).code == 401


def test_draft_feedback_is_bounded_to_approved_versions_fields_and_evidence(local, tmp_path):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    jobs = [report_result(owner, access, "start_report", start_session()) for _ in range(2)]
    for _ in jobs:
        assert complete_report(database, claim_report(database))
    inputs, foreign = [report_result(owner, access, "get_report_inputs", {"jobId": job["jobId"]}) for job in jobs]
    coverage, incident, duration = inputs["claimOptions"]
    draft = draft_for(inputs, incident)
    finding = draft["findings"][0]
    cases = [
        ({"templateVersion": "session-0"}, "/templateVersion", "unsupportedVersion"),
        ({"inputVersion": "old"}, "/inputVersion", "unsupportedVersion"),
        ({"draftVersion": "old"}, "/draftVersion", "unsupportedVersion"),
        ({"title": "999 incidents"}, "/title", "unsupportedTitle"),
        ({"extra": "untrusted draft content"}, "/", "invalidField"),
        ({"findings": [finding | {"sectionId": "unknown"}]}, "/findings/0/sectionId", "unknownSection"),
        ({"findings": [finding | {"sectionVersion": "2"}]}, "/findings/0/sectionVersion", "unsupportedVersion"),
        ({"findings": [finding | {"evidenceIds": [foreign["evidence"][1]["evidenceId"]]}]},
         "/findings/0/evidenceIds", "invalidEvidence"),
        ({"findings": [finding | {"evidenceIds": [coverage["evidenceId"]]}]}, "/findings/0/evidenceIds", "invalidEvidence"),
        ({"findings": [finding | {"claim": "The session had proven unsafe driving."}]},
         "/findings/0/claim", "unsupportedClaim"),
        ({"findings": [finding | {"inventedNumbers": [42]}]}, "/findings/0", "invalidField"),
    ]
    for changes, pointer, code in cases:
        submission = draft | changes | {"submissionId": str(uuid4())}
        result = report_result(owner, access, "submit_report_draft", submission)
        assert result["outcome"] == "revisionRequired"
        assert result["errors"] == [{"pointer": pointer, "code": code}]
        assert report_result(owner, access, "submit_report_draft", submission) == result
        assert report_result(owner, access, "submit_report_draft", submission | {"title": "Different"})["code"] == "conflict"
    many_errors = draft | {"submissionId": str(uuid4()), "inputVersion": "stale", "draftVersion": "stale",
                           "templateVersion": "stale", "title": "999 incidents",
                           "findings": [finding | {"sectionId": "unknown"}] * 20}
    feedback = report_result(owner, access, "submit_report_draft", many_errors)
    assert feedback["outcome"] == "revisionRequired" and len(feedback["errors"]) == 20
    assert report_result(owner, access, "submit_report_draft", many_errors) == feedback
    assert all(item["reportId"] is None for item in json.load(owner.request("/api/v1/reports"))["items"])
    combined = finding | {"claim": incident["claim"] + " " + duration["claim"],
                          "evidenceIds": [incident["evidenceId"], duration["evidenceId"]]}
    assert report_result(owner, access, "submit_report_draft", draft | {"findings": [combined]})["outcome"] == "accepted"
    assert complete_report(database, claim_report(database))
    item = json.load(owner.request("/api/v1/reports"))["items"][1]
    snapshot = json.load(owner.request("/api/v1/reports/" + item["reportId"]))
    assert [figure["metric"]["value"] for figure in snapshot["findings"][0]["figures"]] == [1, 2000]


def test_concurrent_and_dropped_drafts_publish_once_under_the_current_lease(local, tmp_path):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    read_access = owner.approve("driving:read")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    queued = report_result(owner, access, "start_report", start_session())
    job = {"jobId": queued["jobId"]}
    assert complete_report(database, claim_report(database))
    inputs = report_result(owner, access, "get_report_inputs", job)
    draft = draft_for(inputs, inputs["claimOptions"][0])
    second = Browser(local)
    second.client = "https://second-client.example/metadata.json"
    second.redirect = "http://127.0.0.1:8767/callback"
    second.sign_in("driver-a")
    other_access = second.approve("reports:author")["access_token"]
    assert report_result(second, other_access, "submit_report_draft", draft)["code"] == "resourceUnavailable"
    assert owner.rpc(read_access, "tools/call", "submit_report_draft", draft).code == 403
    assert owner.request("/mcp", payload=b"{}").code == 401

    barrier = Barrier(5, timeout=5)

    def submit_attempt(attempt):
        client = Browser(local)
        barrier.wait()
        if attempt == 0:
            with client.rpc(access, "tools/call", "submit_report_draft", draft) as dropped:
                assert dropped.code == 200
            return None
        return report_result(client, access, "submit_report_draft", draft)

    with ThreadPoolExecutor(max_workers=5) as pool:
        dropped, *results = pool.map(submit_attempt, range(5))
    assert dropped is None
    assert results == [{"job": job | {"state": "processing"}, "outcome": "accepted"}] * 4
    assert report_result(owner, access, "submit_report_draft", draft | {"submissionId": str(uuid4())})["code"] == "conflict"
    first = claim_report(database)
    assert first and first.job_id == job["jobId"]
    reclaim_clock = lambda: time() + LEASE_SECONDS
    reclaimed = claim_report(database, reclaim_clock)
    assert reclaimed and reclaimed.job_id == first.job_id
    assert not complete_report(database, first, reclaim_clock)
    assert complete_report(database, reclaimed, reclaim_clock)
    assert not complete_report(database, reclaimed, reclaim_clock)
    assert report_result(owner, access, "submit_report_draft", draft) == {
        "job": job | {"state": "ready"}, "outcome": "accepted",
    }
    result = json.load(owner.request("/api/v1/reports"))["items"]
    assert len(result) == 1 and result[0]["reportId"]
    snapshot = json.load(owner.request("/api/v1/reports/" + result[0]["reportId"]))
    [coverage] = snapshot["findings"][0]["figures"]
    assert coverage["metric"]["denominator"] == 8000 and coverage["denominatorUnit"] == "ms"
    assert claim_report(database, reclaim_clock) is None


@pytest.mark.parametrize("loss", ["grant", "sourceExpiry", "sourceDeletion", "account"])
def test_publication_rechecks_current_grant_account_and_sources(local, tmp_path, loss):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    queued = report_result(owner, access, "start_report", start_session())
    job = {"jobId": queued["jobId"]}
    assert complete_report(database, claim_report(database))
    inputs = report_result(owner, access, "get_report_inputs", job)
    draft = draft_for(inputs, inputs["claimOptions"][0])
    assert report_result(owner, access, "submit_report_draft", draft)["outcome"] == "accepted"
    lease = claim_report(database)
    if loss == "grant":
        grant = owner.grants()[0]["grantId"]
        assert owner.request("/api/v1/connections/mcp/grants/" + grant, method="DELETE",
                             headers={"Origin": local}).code == 204
        assert owner.rpc(access, "tools/call", "submit_report_draft", draft).code == 403
    elif loss == "sourceExpiry":
        with sqlite3.connect(database) as db:
            db.execute("UPDATE driving_sessions SET expires=0 WHERE id=?", (OBSERVED,))
    elif loss == "sourceDeletion":
        with sqlite3.connect(database) as db:
            db.execute("DELETE FROM driving_sessions WHERE id=?", (OBSERVED,))
    else:
        with sqlite3.connect(database) as db:
            db.execute("UPDATE report_accounts SET active=0 WHERE driver='driver-a'")
    assert not complete_report(database, lease)
    response = owner.request("/api/v1/reports")
    if loss == "account":
        assert response.code == 403
    else:
        [item] = json.load(response)["items"]
        assert item["job"]["state"] == "blocked" and item["reportId"] is None


def test_reports_keep_creation_order_and_hide_ineligible_snapshots(local, tmp_path):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    trend_scope = {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []}
    older = report_result(owner, access, "start_report",
                          {"requestId": str(uuid4()), "kind": "personalTrend", "scope": trend_scope})
    newer = report_result(owner, access, "start_report", start_session())
    first = json.load(owner.request("/api/v1/reports?limit=1"))
    cursor = first["nextCursor"]
    assert first["items"][0]["job"]["jobId"] == newer["jobId"] and cursor
    assert complete_report(database, claim_report(database))
    assert complete_report(database, claim_report(database))
    inputs = report_result(owner, access, "get_report_inputs", {"jobId": older["jobId"]})
    assert report_result(owner, access, "submit_report_draft",
                         draft_for(inputs, inputs["claimOptions"][0]))["outcome"] == "accepted"
    assert complete_report(database, claim_report(database))
    assert json.load(owner.request("/api/v1/reports?limit=1"))["nextCursor"] == cursor
    second = json.load(owner.request("/api/v1/reports?limit=1&cursor=" + cursor))
    assert second["nextCursor"] is None
    [item] = second["items"]
    assert item["job"]["jobId"] == older["jobId"] and item["job"]["state"] == "ready"
    path = "/api/v1/reports/" + item["reportId"]
    html = "/account/reports/" + item["reportId"]
    snapshot = json.load(owner.request(path))
    [figure] = snapshot["findings"][0]["figures"]
    assert figure["metric"]["value"] == .375 and figure["metric"]["sampleSize"] == 2
    assert figure["sourceSessionIds"] == [LOST, OBSERVED]
    assert snapshot["scope"] == {"from": "2026-11-10", "through": "2026-11-10", "timeZone": "UTC"}
    assert snapshot["version"] == "report-snapshot-1"
    other = Browser(local)
    other.sign_in("driver-b")
    assert other.request("/api/v1/reports?limit=1&cursor=" + cursor).code == 400
    assert other.request("/api/v1/report-jobs/" + older["jobId"]).code == 404
    assert other.request(html).read() == owner.request("/account/reports/" + str(uuid4())).read()

    grant = owner.grants()[0]["grantId"]
    assert owner.request("/api/v1/connections/mcp/grants/" + grant, method="DELETE",
                         headers={"Origin": local}).code == 204
    assert owner.request(path).code == 200
    with sqlite3.connect(database) as db:
        db.execute("UPDATE report_snapshots SET snapshot='{}' WHERE id=?", (item["reportId"],))
    assert owner.request(path).code == 503
    assert b"Export is unavailable" in owner.request(html).read()
    with sqlite3.connect(database) as db:
        db.execute("UPDATE driving_sessions SET expires=0 WHERE id=?", (LOST,))
    withdrawal = json.load(owner.request("/api/v1/report-jobs/" + older["jobId"]))
    assert withdrawal["job"]["state"] == "withdrawn" and withdrawal["reportId"] is None
    assert owner.request(path).code == 404
    withdrawn = owner.request(html).read()
    assert b"Report withdrawn" in withdrawn
    assert b"A required source was deleted or expired." in withdrawn
    assert b"Ask your external agent to create a new report using available sources." in withdrawn
    assert b"data-export-menu" not in withdrawn
    assert b"Report unavailable" in other.request(html).read()
    with sqlite3.connect(database) as db:
        db.execute("UPDATE report_jobs SET expires=? WHERE id=?", (time() - 1, newer["jobId"]))
    expired = json.load(owner.request("/api/v1/report-jobs/" + newer["jobId"]))
    assert expired["job"]["state"] == "expired" and expired["reportId"] is None


def test_prepared_job_without_a_frozen_display_period_can_be_published(local, tmp_path):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    database = tmp_path / "mcp.sqlite3"
    started = report_result(owner, access, "start_report", start_session())
    with sqlite3.connect(database) as db:
        db.execute("UPDATE report_jobs SET plan=json_remove(plan, '$.displayScope') WHERE id=?", (started["jobId"],))
    assert complete_report(database, claim_report(database))
    inputs = report_result(owner, access, "get_report_inputs", {"jobId": started["jobId"]})
    assert report_result(owner, access, "submit_report_draft",
                         draft_for(inputs, inputs["claimOptions"][0]))["outcome"] == "accepted"
    assert complete_report(database, claim_report(database))
    [item] = json.load(owner.request("/api/v1/reports"))["items"]
    snapshot = json.load(owner.request("/api/v1/reports/" + item["reportId"]))
    assert snapshot["scope"] == {"from": "2026-11-10", "through": "2026-11-10", "timeZone": "UTC"}


def test_author_reopens_frozen_session_inputs_after_worker_lease_recovery(local, tmp_path):
    browser = Browser(local)
    browser.sign_in("driver-a")
    issued = browser.approve("reports:author")
    access = issued["access_token"]
    request = start_session()  # The driver supplies the session reference from the synthetic handoff.
    with browser.rpc(access, "tools/call", "start_report", request) as lost_response:
        assert lost_response.code == 200
    fresh = json.load(browser.token(grant_type="refresh_token", refresh_token=issued["refresh_token"]))
    access = fresh["access_token"]
    queued = report_result(browser, access, "start_report", request)
    job = {"jobId": queued["jobId"]}
    assert set(queued) == {"jobId", "state"} and queued["state"] == "queued"
    assert queued["jobId"] not in (request["requestId"], request["sessionId"])
    assert report_result(browser, access, "start_report", request | {"sessionId": LOST})["code"] == "conflict"
    assert report_result(browser, access, "get_report_inputs", job)["code"] == "notReady"
    assert browser.rpc(access, "tools/call", "list_sessions").code == 403
    assert browser.rpc(access, "tools/call", "get_session_summary", {"sessionId": OBSERVED}).code == 403
    assert report_result(browser, access, "submit_report_draft", {})["code"] == "invalidInput"

    database = tmp_path / "mcp.sqlite3"
    first = claim_report(database)
    assert first is not None and first.job_id == job["jobId"]
    assert claim_report(database) is None
    assert report_result(browser, access, "get_report_status", job) == job | {"state": "processing"}
    with sqlite3.connect(database) as db:
        payload = json.loads(db.execute("SELECT payload FROM driving_sessions WHERE id=?", (OBSERVED,)).fetchone()[0])
        payload["rResult"]["incidentCount"] = "9"
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(payload), OBSERVED))

    def reclaimed_time():
        return time() + LEASE_SECONDS

    reclaimed = claim_report(database, reclaimed_time)
    assert reclaimed is not None and reclaimed.job_id == first.job_id
    assert not complete_report(database, first, reclaimed_time)
    assert complete_report(database, reclaimed, reclaimed_time)
    assert not complete_report(database, reclaimed, reclaimed_time)
    assert claim_report(database, reclaimed_time) is None

    reopened = Browser(local)
    reopened.sign_in("driver-a")
    current = reopened.approve("reports:author")["access_token"]
    assert report_result(reopened, current, "start_report", request) == job | {"state": "ready"}
    inputs = report_result(reopened, current, "get_report_inputs", job)
    assert set(inputs) == {"jobId", "template", "scopeSessionIds", "evidence", "limitations", "inputVersion",
                           "draftVersion", "sectionVersions", "allowedTitles", "claimOptions"}
    assert inputs["jobId"] == job["jobId"]
    assert inputs["template"] == {"kind": "session", "version": "session-1", "sectionIds": ["coverage", "incidents"]}
    assert inputs["scopeSessionIds"] == [OBSERVED]
    assert inputs["limitations"] == ["This report describes one controlled session."]
    assert len({item["evidenceId"] for item in inputs["evidence"]}) == 3
    coverage, incident, duration = inputs["evidence"]
    assert all(item["sessionId"] == OBSERVED for item in (coverage, incident, duration))
    assert set(coverage) == {"evidenceId", "sessionId", "figure", "denominatorMs"} and coverage["denominatorMs"] == 8000
    assert set(incident) == set(duration) == {"evidenceId", "sessionId", "figure"}
    assert [item["figure"] for item in inputs["evidence"]] == [
        {"metricCode": "usableCoverage", "value": 0.75, "unit": "ratio", "method": "usableOverMonitored"},
        {"metricCode": "incidentCount", "value": 1, "unit": "count", "method": "distinctIncidents"},
        {"metricCode": "behaviorDurationMs", "value": 2000, "unit": "ms", "method": "observableIntervalUnion"},
    ]
    assert report_result(reopened, current, "get_report_inputs", job) == inputs


@pytest.mark.parametrize("benchmark", [None, '{"datasetVersion":"synthetic-controlled-v1"}'])
def test_trend_with_missing_or_incomplete_benchmark_cannot_start(local, monkeypatch, benchmark):
    browser = Browser(local)
    browser.sign_in("driver-a")
    access = browser.approve("reports:author")["access_token"]
    read_text = Path.read_text

    def without_benchmark(path, *args, **kwargs):
        if path.name == "mcp_synthetic_benchmark.json":
            if benchmark is None:
                raise FileNotFoundError(path.name)
            return benchmark
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", without_benchmark)
    request = {"requestId": str(uuid4()), "kind": "personalTrend",
               "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []}}
    assert report_result(browser, access, "start_report", request)["code"] == "notReady"
    assert json.load(browser.request("/api/v1/reports"))["items"] == []


def test_legacy_trend_without_frozen_benchmark_cannot_publish(local, tmp_path):
    owner = Browser(local)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    request = {"requestId": str(uuid4()), "kind": "personalTrend",
               "scope": {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []}}
    job = report_result(owner, access, "start_report", request)
    database = tmp_path / "mcp.sqlite3"
    assert complete_report(database, claim_report(database))
    query = {"jobId": job["jobId"]}
    inputs = report_result(owner, access, "get_report_inputs", query)
    with sqlite3.connect(database) as db:
        frozen, = db.execute("SELECT plan FROM report_jobs WHERE id=?", (job["jobId"],)).fetchone()
        plan = json.loads(frozen)
        del plan["benchmark"]
        db.execute("UPDATE report_jobs SET plan=? WHERE id=?", (json.dumps(plan), job["jobId"]))
    assert report_result(owner, access, "submit_report_draft", draft_for(inputs, *inputs["claimOptions"]))[
        "outcome"] == "accepted"
    assert not complete_report(database, claim_report(database))
    assert report_result(owner, access, "get_report_status", query)["state"] == "failed"
    item, = json.load(owner.request("/api/v1/reports"))["items"]
    assert item["reportId"] is None


def test_hosted_account_surface_cannot_ingest_loopback_evidence(local):
    fixture_browser = Browser(local)
    fixture_browser.sign_in("driver-a")
    token = fixture_browser.approve("reports:author")["access_token"]
    settings = AccountSettings("https://web.example", "https://identity.example", "", "sk_test_fixture",
                               "controlled-use-1")
    engine = create_engine("sqlite://")
    try:
        app = create_account_app(settings, engine)
        evidence = json.loads((Path(__file__).resolve().parents[1] / "fixture/mcp_synthetic_benchmark.json").read_text(encoding="utf-8"))

        async def verify_closed_routes():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="https://hosted.example") as client:
                for path in ("/mcp", "/api/v1/reports", "/api/v1/reports/synthetic/exports"):
                    response = await client.post(path, json=evidence, headers={"Authorization": f"Bearer {token}"})
                    assert response.status_code == 404 and response.json() == {"detail": "Not Found"}

        asyncio.run(verify_closed_routes())
    finally:
        engine.dispose()


def test_author_scopes_synthetic_trend_and_worker_validates_frozen_result(local, tmp_path):
    browser = Browser(local)
    browser.sign_in("driver-a")
    access = browser.approve("reports:author")["access_token"]
    scope = {"range": {"kind": "custom", "from": "2026-11-10", "through": "2026-11-10"},
             "timeZone": "UTC", "behaviors": ["drowsiness"], "sessionIds": [OBSERVED, LOST]}
    request = {"requestId": str(uuid4()), "kind": "personalTrend", "scope": scope}
    for rejected, code in [
        ({"sessionIds": [LOST, OTHER_DRIVER]}, "resourceUnavailable"),
        ({"sessionIds": [LOST, LOST]}, "invalidInput"),
        ({"sessionIds": [LOST, OPEN_SESSION]}, "resourceUnavailable"),
        ({"range": {"kind": "custom", "from": "2026-11-11", "through": "2026-11-10"}}, "invalidInput"),
        ({"timeZone": "../../UTC"}, "invalidInput"),
        ({"behaviors": ["phoneUse"]}, "notReady"),
    ]:
        assert report_result(browser, access, "start_report", request | {"scope": scope | rejected})["code"] == code
    queued = report_result(browser, access, "start_report", request)
    assert queued["state"] == "queued"
    assert report_result(browser, access, "start_report", request | {"scope": scope | {
        "sessionIds": [LOST, OBSERVED]}}) == queued

    database = tmp_path / "mcp.sqlite3"
    subprocess.run([sys.executable, "-m", "fixture.mcp_reports", "--database", str(database), "--once"],
                   check=True, timeout=30)
    job = {"jobId": queued["jobId"]}
    assert report_result(browser, access, "get_report_status", job) == job | {"state": "ready"}
    inputs = report_result(browser, access, "get_report_inputs", job)
    assert inputs["scopeSessionIds"] == [LOST, OBSERVED]
    assert inputs["template"]["kind"] == "personalTrend"
    assert inputs["template"]["sectionIds"] == ["trend"]
    assert len(inputs["evidence"]) == 1 and inputs["evidence"][0]["sessionId"] is None
    assert inputs["evidence"][0]["figure"] == {
        "metricCode": "usableCoverage", "value": 0.375, "unit": "ratio", "method": "meanSessionCoverage",
    }
    assert inputs["limitations"] == ["This synthetic trend is descriptive and uses two sessions with measurable coverage."]

    all_sessions = {"range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": []}
    all_request = request | {"requestId": str(uuid4()), "scope": all_sessions}
    all_pending = report_result(browser, access, "start_report", all_request)
    lease = claim_report(database)
    assert lease is not None and complete_report(database, lease)
    all_inputs = report_result(browser, access, "get_report_inputs", {"jobId": all_pending["jobId"]})
    assert all_inputs["scopeSessionIds"] == [PAUSED, LOST, OBSERVED]
    assert all_inputs["evidence"][0]["figure"] == inputs["evidence"][0]["figure"]
    assert "Coverage is unavailable for the fully paused session." in all_inputs["limitations"]

    for session_id, figures in (
        (PAUSED, []),
        (LOST, [{"metricCode": "usableCoverage", "value": 0, "unit": "ratio", "method": "usableOverMonitored"}]),
    ):
        pending = report_result(browser, access, "start_report", start_session(session_id))
        lease = claim_report(database)
        assert lease is not None and complete_report(database, lease)
        scoped = report_result(browser, access, "get_report_inputs", {"jobId": pending["jobId"]})
        assert [item["figure"] for item in scoped["evidence"]] == figures
        assert "Figures with insufficient observable data are unavailable." in scoped["limitations"]

    with sqlite3.connect(database) as db:
        row = db.execute("SELECT payload FROM driving_sessions WHERE id=?", (OBSERVED,)).fetchone()
        payload = json.loads(row[0])
        payload["rResult"]["methodVersion"] = "unapproved"
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(payload), OBSERVED))
    invalid = report_result(browser, access, "start_report", start_session())
    lease = claim_report(database)
    assert lease is not None and not complete_report(database, lease)
    invalid_job = {"jobId": invalid["jobId"]}
    assert report_result(browser, access, "get_report_status", invalid_job) == invalid_job | {"state": "failed"}
    assert report_result(browser, access, "get_report_inputs", invalid_job)["code"] == "notReady"

    payload["rResult"]["methodVersion"] = "session-summary-v1"
    payload["rResult"]["usableCoverage"] = "0"
    with sqlite3.connect(database) as db:
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(payload), OBSERVED))
        lost_payload = json.loads(db.execute("SELECT payload FROM driving_sessions WHERE id=?", (LOST,)).fetchone()[0])
        lost_payload["rResult"]["usableCoverage"] = "0.75"
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(lost_payload), LOST))
    mismatched = report_result(browser, access, "start_report", request | {"requestId": str(uuid4())})
    lease = claim_report(database)
    assert lease is not None and not complete_report(database, lease)
    rejected_job = {"jobId": mismatched["jobId"]}
    assert report_result(browser, access, "get_report_status", rejected_job) == rejected_job | {"state": "failed"}
    assert report_result(browser, access, "get_report_inputs", rejected_job)["code"] == "notReady"


@pytest.mark.parametrize("loss", ["expiry", "revocation", "account"])
def test_report_authority_is_checked_before_release(local, tmp_path, loss):
    browser = Browser(local)
    browser.sign_in("driver-a")
    access = browser.approve("reports:author")["access_token"]
    read_token = browser.approve("driving:read")["access_token"]
    other = Browser(local)
    other.sign_in("driver-b")
    other_access = other.approve("reports:author")["access_token"]
    second = Browser(local)
    second.client = "https://second-client.example/metadata.json"
    second.redirect = "http://127.0.0.1:8767/callback"
    second.sign_in("driver-a")
    second_access = second.approve("reports:author")["access_token"]

    request = start_session()
    queued = report_result(browser, access, "start_report", request)
    ready = {"jobId": queued["jobId"]}
    database = tmp_path / "mcp.sqlite3"
    lease = claim_report(database)
    assert lease and complete_report(database, lease)
    in_flight = report_result(browser, access, "start_report", start_session())
    lease = claim_report(database)
    assert lease and lease.job_id == in_flight["jobId"]

    missing = report_result(browser, access, "get_report_status", {"jobId": uuid4().hex})
    assert missing["code"] == "resourceUnavailable"
    for caller, token in [(other, other_access), (second, second_access)]:
        for name in ("get_report_status", "get_report_inputs"):
            assert report_result(caller, token, name, ready) == missing
    assert report_result(other, other_access, "start_report", request) == missing
    assert report_result(browser, access, "start_report", start_session(OTHER_DRIVER)) == missing
    assert browser.rpc(read_token, "tools/call", "start_report", request).code == 403
    assert browser.request("/mcp", payload=b"{}").code == 401  # Signed-in browser cookie
    with sqlite3.connect(database) as db:
        # A bearer with otherwise matching authority issued for a different resource is invalid here.
        db.execute("UPDATE tokens SET resource=? WHERE kind='access' AND hash=?",
                   (local + "/chat", sha256(second_access.encode()).hexdigest()))
        if loss == "expiry":
            db.execute("UPDATE driving_sessions SET expires=0 WHERE id=?", (OBSERVED,))
        elif loss == "account":
            db.execute("UPDATE report_accounts SET active=0 WHERE driver='driver-a'")
    assert second.rpc(second_access, "tools/call", "start_report", request).code == 401
    if loss == "revocation":
        grant = next(item for item in browser.grants() if item["scope"] == "reports:author"
                     and item["clientId"] == browser.client)
        response = browser.request("/api/v1/connections/mcp/grants/" + grant["grantId"],
                                   method="DELETE", headers={"Origin": local})
        assert response.code == 204
        for name in ("get_report_status", "get_report_inputs"):
            assert browser.rpc(access, "tools/call", name, ready).code == 403
        assert browser.rpc(access, "tools/call", "start_report", request).code == 403
        renewed = browser.approve("reports:author")["access_token"]
        assert report_result(browser, renewed, "get_report_status", ready) == missing
    else:
        assert report_result(browser, access, "start_report", request) == missing
        assert report_result(browser, access, "start_report", start_session()) == missing
        for name in ("get_report_status", "get_report_inputs"):
            assert report_result(browser, access, name, ready) == missing
        if loss == "account":
            assert browser.rpc(access, "tools/list").code == 403
    assert not complete_report(database, lease)


@pytest.mark.parametrize("selected", [("driving:read",), ("reports:author",), ("driving:read", "reports:author"), ()])
def test_selected_grants_match_code_exchange_refresh_and_discovery(local, selected):
    browser = Browser(local)
    browser.sign_in("driver-a")
    ticket = browser.authorize().headers["Location"]
    assert browser.decide(ticket, selected, "allow" if selected else "decline").code == 303
    handoff = browser.handoff(ticket)
    if not selected:
        assert handoff == {"error": ["access_denied"]}
        assert browser.grants() == []
        return
    code = handoff["code"][0]
    assert browser.token(code=code, code_verifier="wrong").code == 400
    assert browser.token(code=code, resource=local + "/other").code == 400
    assert browser.token(code=code, client_id="https://second-client.example/metadata.json").code == 400
    issued = json.load(browser.token(code=code))
    assert issued["scope"].split() == list(selected)
    assert browser.token(code=code).code == 400
    assert {row["scope"] for row in browser.grants()} == set(selected)
    for row in browser.grants():
        assert str(UUID(row["grantId"])) == row["grantId"]
        assert row["grantedAt"].endswith("+00:00")
    access = issued["access_token"]
    assert json.load(browser.rpc(access, "server/discover"))["result"]["supportedVersions"] == ["2026-07-28"]
    tools = json.load(browser.rpc(access, "tools/list"))["result"]["tools"]
    expected = (READ_TOOLS if "driving:read" in selected else set()) | (
        REPORT_TOOLS if "reports:author" in selected else set())
    assert {tool["name"] for tool in tools} == expected
    assert browser.rpc(access, "tools/list", Origin="https://other.example").code == 403
    assert browser.rpc(access, "tools/list", **{"Mcp-Method": "ping"}).code == 400
    assert browser.rpc(access, "tools/list", **{"Mcp-Protocol-Version": "2025-11-25"}).code == 400
    unsupported = browser.rpc(access, "server/discover", revision="2025-11-25")
    assert json.load(unsupported)["error"]["data"]["supported"] == ["2026-07-28"]
    assert browser.rpc("unknown", "tools/list").code == 401
    assert browser.request("/mcp").code == browser.request("/mcp", method="DELETE").code == 405
    for name in READ_TOOLS:
        assert browser.rpc(access, "tools/call", name).code == (200 if "driving:read" in selected else 403)
    assert browser.rpc(access, "tools/call", "start_report").code == (200 if "reports:author" in selected else 403)
    fields = {"grant_type": "refresh_token", "refresh_token": issued["refresh_token"]}
    assert json.load(browser.token(**fields))["scope"].split() == list(selected)
    assert browser.token(**fields).code == 400


def test_revocation_is_independent_and_old_authority_cannot_return(local):
    browser = Browser(local)
    browser.sign_in("driver-a")

    def approve(scopes):
        ticket = browser.authorize().headers["Location"]
        assert browser.decide(ticket, scopes).code == 303
        return json.load(browser.token(**{key: values[0] for key, values in browser.handoff(ticket).items()}))

    first = approve(("driving:read", "reports:author"))
    read = next(grant["grantId"] for grant in browser.grants() if grant["scope"] == "driving:read")
    url = "/api/v1/connections/mcp/grants/" + read
    other_driver = Browser(local)
    other_driver.sign_in("driver-b")
    assert other_driver.grants() == []
    assert other_driver.request(url, method="DELETE", headers={"Origin": local}).code == 404
    assert browser.request(url, method="DELETE", headers={"Origin": local}).code == 204
    assert browser.rpc(first["access_token"], "tools/call", "list_sessions").code == 403
    assert browser.rpc(first["access_token"], "tools/call", "start_report").code == 200

    read_again = approve(("driving:read",))
    assert read_again["scope"] == "driving:read"
    assert len(browser.grants()) == 2
    assert browser.rpc(first["access_token"], "tools/call", "list_sessions").code == 403
    assert browser.rpc(read_again["access_token"], "tools/call", "start_report").code == 403
    refreshed = json.load(browser.token(grant_type="refresh_token", refresh_token=first["refresh_token"]))
    assert refreshed["scope"] == "reports:author"
    declined = browser.authorize().headers["Location"]
    assert browser.decide(declined, (), "decline").code == 303
    assert len(browser.grants()) == 2

    interrupted = browser.authorize().headers["Location"]
    assert browser.decide(interrupted, ("driving:read", "reports:author")).code == 303
    prior_code = browser.handoff(interrupted)["code"][0]
    author_id = next(grant["grantId"] for grant in browser.grants() if grant["scope"] == "reports:author")
    assert browser.request("/api/v1/connections/mcp/grants/" + author_id, method="DELETE",
                           headers={"Origin": local}).code == 204
    assert browser.request(interrupted + "/return").code == 409
    assert browser.token(code=prior_code).code == 400
    assert browser.rpc(refreshed["access_token"], "server/discover").code == 403
    assert browser.rpc(read_again["access_token"], "tools/list").code == 200


def test_resolving_consent_invalidates_a_late_submission(local):
    browser = Browser(local)
    browser.sign_in("driver-a")
    ticket = browser.authorize().headers["Location"]

    def resolve(attempt):
        return browser.request(ticket + "/resolve", fields={"attempt": attempt})

    assert json.load(resolve(0)) == {"attempt": 1}
    assert json.load(resolve(0)) == {"attempt": 1}
    assert browser.decide(ticket, ("reports:author",), attempt=0).code == 409
    assert browser.grants() == []
    assert browser.decide(ticket, ("driving:read",), attempt=1).code == 303
    assert resolve(1).code == 204
    assert json.load(browser.token(code=browser.handoff(ticket)["code"][0]))["scope"] == "driving:read"


@pytest.mark.parametrize("legacy_schema", [False, True])
def test_consent_starts_after_reopening_a_backup(local, tmp_path, legacy_schema):
    database = tmp_path / "mcp.sqlite3"
    if legacy_schema:
        with sqlite3.connect(database) as db:
            db.execute("ALTER TABLE requests DROP COLUMN attempt")
    backup = create_backup(database)
    close_reads(database)
    restore_backup(database, backup.stem)
    replay_batch(database)
    reopen_reads(database)

    browser = Browser(local)
    browser.sign_in("driver-a")
    assert browser.approve("driving:read")["scope"] == "driving:read"


def test_invalid_switched_expired_and_ambiguous_decisions(local, monkeypatch):
    browser = Browser(local)
    browser.sign_in("driver-a")
    for changes in ({"redirect_uri": "https://other.example/callback"}, {"code_challenge_method": "plain"},
                    {"client_id": "https://unknown.example/metadata.json"}, {"resource": local + "/other"}):
        response = browser.authorize(**changes)
        assert response.code == 400 and "Location" not in response.headers

    switched = browser.authorize().headers["Location"]
    assert browser.decide(switched, ()).code == 422
    assert browser.grants() == []
    browser.sign_in("driver-b")
    assert browser.decide(switched, ("driving:read",)).code == 404
    assert browser.grants() == []
    browser.sign_in("driver-a")
    assert browser.decide(switched, ("driving:read",)).code == 404

    expired = browser.authorize().headers["Location"]
    now = time()
    with monkeypatch.context() as clock:
        clock.setattr("fixture.mcp_local.time", lambda: now + 601)
        assert browser.decide(expired, ("driving:read",)).code == 404

    interrupted = browser.authorize().headers["Location"]
    assert browser.decide(interrupted, ("driving:read",)).code == 303
    # Read the receipt after an ambiguous submission, then compare repeated handoffs.
    assert b"Access approved" in browser.request(interrupted).read()
    confirmed = browser.handoff(interrupted)
    assert browser.decide(interrupted, ("reports:author",)).code == 303
    assert browser.handoff(interrupted) == confirmed
    assert [grant["scope"] for grant in browser.grants()] == ["driving:read"]


def test_reads_project_only_current_eligible_records(local, tmp_path):
    def connect(driver, *, second_client=False):
        browser = Browser(local)
        if second_client:
            browser.client = "https://second-client.example/metadata.json"
            browser.redirect = "http://127.0.0.1:8767/callback"
        browser.sign_in(driver)
        ticket = browser.authorize().headers["Location"]
        assert browser.decide(ticket, ("driving:read", "reports:author")).code == 303
        token = json.load(browser.token(code=browser.handoff(ticket)["code"][0]))["access_token"]
        return browser, token

    def invoke(connection, name, **arguments):
        browser, token = connection
        return json.load(browser.rpc(token, "tools/call", name, arguments))["result"]

    def data(connection, name, **arguments):
        result = invoke(connection, name, **arguments)
        assert not result.get("isError")
        assert result["resultType"] == "complete"
        assert json.loads(result["content"][0]["text"]) == result["structuredContent"]
        return result["structuredContent"]

    def error(connection, name, **arguments):
        result = invoke(connection, name, **arguments)
        assert set(result) == {"content", "isError", "resultType", "_meta"}
        assert result["isError"]
        return json.loads(result["content"][0]["text"])

    own = connect("driver-a")
    other = connect("driver-b")
    another_client = connect("driver-a", second_client=True)
    with sqlite3.connect(tmp_path / "mcp.sqlite3") as db:
        observed_id, payload = db.execute(
            "SELECT id, payload FROM driving_sessions WHERE driver='driver-a' AND state='ended' "
            "ORDER BY started_at DESC LIMIT 1"
        ).fetchone()
        source = json.loads(payload)
        source.update(contact="synthetic-contact", location="synthetic-location", report="synthetic-report",
                      measurements=[1, 2, 3])
        source["events"][0].update(clipId="synthetic-clip", link="https://example.invalid/clip")
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(source), observed_id))

    page = data(own, "list_sessions", limit=1)
    summary, = page["items"]
    session = summary["sessionId"]
    assert set(summary) == {"sessionId", "startedAt", "endedAt", "durationMs", "coverage",
                            "behaviorCounts", "incidentCount"}
    assert summary["coverage"] == 0.75
    assert summary["behaviorCounts"] == [{"behavior": "drowsiness", "count": 2}]
    assert summary["incidentCount"] == 1
    assert data(own, "get_session_summary", sessionId=session) == summary
    analytics = data(own, "get_session_analytics", sessionId=session)
    assert analytics == {"sessionId": session, "metrics": [
        {"metricCode": "usableCoverage", "value": 0.75, "unit": "ratio", "method": "usableOverMonitored"},
        {"metricCode": "incidentCount", "value": 1, "unit": "count", "method": "distinctIncidents"},
        {"metricCode": "behaviorDurationMs", "value": 2000, "unit": "ms", "method": "observableIntervalUnion"},
    ]}
    events = data(own, "list_session_events", sessionId=session, limit=1)
    event, = events["items"]
    assert set(event) == {"eventId", "behavior", "startMs", "durationMs", "severity"}
    assert (event["startMs"], event["durationMs"], event["severity"]) == (1000, 1000, "initial")
    next_events = data(own, "list_session_events", sessionId=session, cursor=events["nextCursor"])
    assert next_events["nextCursor"] is None
    assert [event["startMs"] for event in next_events["items"]] == [3000]

    cursor = page["nextCursor"]
    tail = data(own, "list_sessions", cursor=cursor)
    assert tail["nextCursor"] is None
    zero, unavailable = tail["items"]
    assert zero["coverage"] == 0 and unavailable["coverage"] is None
    assert data(own, "get_session_analytics", sessionId=zero["sessionId"])["metrics"][0]["value"] == 0
    assert error(own, "get_session_analytics", sessionId=unavailable["sessionId"])["code"] == "notReady"
    assert len(data(other, "list_sessions")["items"]) == 1
    absent = error(own, "get_session_summary", sessionId="00000000-0000-4000-8000-000000000000")
    assert absent == {"code": "resourceUnavailable", "message": "The requested item is unavailable.",
                      "retryable": False}
    for name in READ_TOOLS - {"list_sessions"}:
        assert error(other, name, sessionId=session) == absent
    invalid = {"code": "invalidInput", "message": "The tool arguments are invalid.", "retryable": False}
    assert error(own, "list_sessions", driver="driver-b") == invalid
    assert error(own, "list_sessions", limit=True) == invalid
    assert error(own, "list_sessions", cursor=None) == invalid
    for connection in (other, another_client):
        assert error(connection, "list_sessions", cursor=cursor) == invalid
    assert error(own, "list_sessions", cursor=events["nextCursor"]) == invalid
    assert error(own, "list_session_events", sessionId=zero["sessionId"], cursor=events["nextCursor"]) == invalid
    assert error(own, "list_sessions", cursor="changed" + cursor) == invalid

    with sqlite3.connect(tmp_path / "mcp.sqlite3") as db:
        source["events"][0]["severity"] = "unknownPolicyCode"
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(source), session))
    rejected = error(own, "list_session_events", sessionId=session)
    assert rejected == {"code": "temporarilyUnavailable", "message": "The tool result is unavailable.",
                        "retryable": True}
    with sqlite3.connect(tmp_path / "mcp.sqlite3") as db:
        source["events"][0].update(severity="initial", startMs=9000)
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(source), session))
    assert error(own, "list_session_events", sessionId=session) == rejected

    with sqlite3.connect(tmp_path / "mcp.sqlite3") as db:
        open_id, = db.execute("SELECT id FROM driving_sessions WHERE state='open'").fetchone()
        db.execute("UPDATE driving_sessions SET expires=0 WHERE id=?", (session,))
    assert error(own, "get_session_summary", sessionId=open_id) == absent
    for name in READ_TOOLS - {"list_sessions"}:
        assert error(own, name, sessionId=session) == absent
    assert error(own, "list_sessions", cursor=cursor) == invalid
    assert data(own, "list_sessions")["items"] == tail["items"]
    still_eligible_cursor = data(own, "list_sessions", limit=1)["nextCursor"]
    browser, token = own
    read = next(row["grantId"] for row in browser.grants() if row["scope"] == "driving:read")
    assert browser.request("/api/v1/connections/mcp/grants/" + read, method="DELETE",
                           headers={"Origin": local}).code == 204
    tools = json.load(browser.rpc(token, "tools/list"))["result"]["tools"]
    assert {tool["name"] for tool in tools} == REPORT_TOOLS
    assert all(tool["outputSchema"]["type"] == "object" for tool in tools)
    draft = next(tool for tool in tools if tool["name"] == "submit_report_draft")
    assert len(draft["outputSchema"]["anyOf"]) == 2
    for name in READ_TOOLS:
        with browser.rpc(token, "tools/call", name, {"sessionId": session, "cursor": cursor}) as denied:
            assert denied.code == 403
            assert json.load(denied) == {"jsonrpc": "2.0", "id": 1,
                                         "error": {"code": -32000, "message": "Permission required"}}
    reauthorized = connect("driver-a")
    assert error(reauthorized, "list_sessions", cursor=still_eligible_cursor) == invalid


@pytest.mark.parametrize(("field", "invalid"), [
    ("methodVersion", "unreviewed-synthetic-method"),
    ("sessionId", "10000000-0000-4000-8000-000000000003"),
    ("catalog", "incompatible-catalog"),
])
def test_unvalidated_metrics_fail_without_source_details(local, tmp_path, field, invalid):
    browser = Browser(local)
    browser.sign_in("driver-b")
    ticket = browser.authorize().headers["Location"]
    assert browser.decide(ticket, ("driving:read",)).code == 303
    token = json.load(browser.token(code=browser.handoff(ticket)["code"][0]))["access_token"]
    with sqlite3.connect(tmp_path / "mcp.sqlite3") as db:
        session, payload = db.execute("SELECT id, payload FROM driving_sessions WHERE driver='driver-b'").fetchone()
        source = json.loads(payload)
        source["rResult"][field] = invalid
        db.execute("UPDATE driving_sessions SET payload=? WHERE id=?", (json.dumps(source), session))

    result = json.load(browser.rpc(token, "tools/call", "get_session_analytics", {"sessionId": session}))["result"]
    assert set(result) == {"content", "isError", "resultType", "_meta"}
    assert result["isError"]
    assert json.loads(result["content"][0]["text"]) == {
        "code": "temporarilyUnavailable", "message": "The tool result is unavailable.", "retryable": True,
    }

def published_export_report(origin, database, selection=None):
    owner = Browser(origin)
    owner.sign_in("driver-a")
    access = owner.approve("reports:author")["access_token"]
    job = report_result(owner, access, "start_report", selection or start_session())
    assert complete_report(database, claim_report(database))
    inputs = report_result(owner, access, "get_report_inputs", {"jobId": job["jobId"]})
    draft = draft_for(inputs, *inputs["claimOptions"])
    assert report_result(owner, access, "submit_report_draft", draft)["outcome"] == "accepted"
    assert complete_report(database, claim_report(database))
    report_id = json.load(owner.request("/api/v1/reports"))["items"][0]["reportId"]
    return owner, f"/api/v1/reports/{report_id}"


def prepare_export(owner, report, key, format_name="pdf"):
    return owner.request(report + "/exports", payload=json.dumps({"format": format_name}).encode(), headers={
        "Content-Type": "application/json", "Origin": owner.origin, "Idempotency-Key": key,
    })


def test_pdf_preparation_is_durable_and_replays_the_same_request(local, tmp_path):
    owner, report = published_export_report(local, tmp_path / "mcp.sqlite3")
    key = str(uuid4())
    response = prepare_export(owner, report, key)
    assert response.code == 202
    receipt = json.load(response)
    assert receipt["job"]["state"] == "queued"
    assert response.headers["Retry-After"] == "1"
    assert json.load(prepare_export(owner, report, key)) == receipt
    status = json.load(owner.request(receipt["statusPath"]))
    assert status["format"] == "pdf" and status["download"] is None
    concurrent = json.load(prepare_export(owner, report, str(uuid4())))
    assert concurrent["job"] == receipt["job"]
    assert concurrent["statusPath"] != receipt["statusPath"]
    other = Browser(local)
    other.sign_in("driver-b")
    assert other.request(receipt["statusPath"]).code == 404
    assert prepare_export(other, report, key).code == 404
