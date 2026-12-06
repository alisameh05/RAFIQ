"""Exercise the loopback OAuth and MCP HTTP boundaries with synthetic drivers."""

from base64 import urlsafe_b64encode
from hashlib import sha256
from threading import Thread
from time import monotonic, sleep, time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPCookieProcessor, Request, build_opener, urlopen
from uuid import UUID, uuid4
import json
import socket
import sqlite3
import subprocess
import sys

import pytest
import uvicorn

from fixture.mcp_local import create_app
from fixture.mcp_reports import LEASE_SECONDS, claim_report, complete_report


READ_TOOLS = {"list_sessions", "get_session_summary", "get_session_analytics", "list_session_events"}
REPORT_TOOLS = {"start_report", "get_report_status", "get_report_inputs"}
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

    def decide(self, ticket, scopes, decision="allow"):
        return self.request(ticket, fields={"decision": decision, "scope": scopes})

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
    assert browser.rpc(access, "tools/call", "submit_report_draft", {}).code == 400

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
    assert set(inputs) == {"jobId", "template", "scopeSessionIds", "evidence", "limitations"}
    assert inputs["jobId"] == job["jobId"]
    assert inputs["template"] == {"kind": "session", "version": "session-1", "sectionIds": ["coverage", "incidents"]}
    assert inputs["scopeSessionIds"] == [OBSERVED]
    assert inputs["limitations"] == ["This report describes one controlled session."]
    assert len({item["evidenceId"] for item in inputs["evidence"]}) == 3
    assert all(set(item) == {"evidenceId", "sessionId", "figure"} and item["sessionId"] == OBSERVED
               for item in inputs["evidence"])
    assert [item["figure"] for item in inputs["evidence"]] == [
        {"metricCode": "usableCoverage", "value": 0.75, "unit": "ratio", "method": "usableOverMonitored"},
        {"metricCode": "incidentCount", "value": 1, "unit": "count", "method": "distinctIncidents"},
        {"metricCode": "behaviorDurationMs", "value": 2000, "unit": "ms", "method": "observableIntervalUnion"},
    ]
    assert report_result(reopened, current, "get_report_inputs", job) == inputs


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
            assert json.load(browser.rpc(access, "tools/list"))["result"]["tools"] == []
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
