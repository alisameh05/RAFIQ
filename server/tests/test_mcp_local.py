"""Exercise the loopback OAuth and MCP HTTP boundaries with synthetic drivers."""

from base64 import urlsafe_b64encode
from hashlib import sha256
from threading import Thread
from time import monotonic, sleep, time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPCookieProcessor, Request, build_opener, urlopen
from uuid import UUID
import json
import socket

import pytest
import uvicorn

from fixture.mcp_local import create_app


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

    def rpc(self, authorization, method, name=None, **extra_headers):
        revision = extra_headers.pop("revision", "2026-07-28")
        params = {"_meta": {"io.modelcontextprotocol/protocolVersion": revision}}
        headers = {"Authorization": "Bearer " + authorization, "Content-Type": "application/json",
                   "Mcp-Protocol-Version": revision, "Mcp-Method": method,
                   "Accept": "application/json, text/event-stream"}
        if name:
            params["name"] = name
            headers["Mcp-Name"] = name
        return self.request("/mcp", headers=headers | extra_headers,
                            payload=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode())

    def grants(self):
        return json.load(self.request("/api/v1/connections/mcp"))["grants"]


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
    assert json.load(browser.rpc(access, "tools/list"))["result"]["tools"] == []
    assert browser.rpc(access, "tools/list", Origin="https://other.example").code == 403
    assert browser.rpc(access, "tools/list", **{"Mcp-Method": "ping"}).code == 400
    assert browser.rpc(access, "tools/list", **{"Mcp-Protocol-Version": "2025-11-25"}).code == 400
    unsupported = browser.rpc(access, "server/discover", revision="2025-11-25")
    assert json.load(unsupported)["error"]["data"]["supported"] == ["2026-07-28"]
    assert browser.rpc("unknown", "tools/list").code == 401
    assert browser.request("/mcp").code == browser.request("/mcp", method="DELETE").code == 405
    for name, scope in (("list_sessions", "driving:read"), ("start_report", "reports:author")):
        assert browser.rpc(access, "tools/call", name).code == (400 if scope in selected else 403)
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
    assert browser.rpc(first["access_token"], "tools/call", "start_report").code == 400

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
