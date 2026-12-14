"""PostgreSQL + FastAPI integration tests for unified live /mcp, OAuth, reports, and immediate withdrawal."""

from base64 import urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from sqlalchemy import text
import uvicorn

from fixture.analytics_worker import claim_analysis, process_analysis_claim
from fixture.database import engine_for
from fixture.mcp_pg_worker import process_once
from test_accounts import accounts, published_conditions  # noqa: F401
from test_session_analytics import finalized_fixture
from test_sessions import SESSIONS, admitted_driver

UTC = timezone.utc
CLIENT_ID = "https://reference-client.example/metadata.json"
REDIRECT = "http://127.0.0.1:8766/callback"
RESOURCE = "http://127.0.0.1:8000/mcp"
ISSUER = "http://127.0.0.1:8000"
REVISION = "2026-07-28"
HAS_RENDERERS = (
    importlib.util.find_spec("weasyprint") is not None
    and importlib.util.find_spec("docx") is not None
)


def _pkce_pair():
    verifier = "rafiq-live-mcp-pkce-verifier-" + uuid4().hex + "-" + uuid4().hex
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    return verifier, challenge


def _run_r_analytics(client, headers, owner):
    analytics_path = finalized_fixture(client, headers, owner)
    session_id = analytics_path.split("/")[4]
    start = client.post(analytics_path, headers={**headers, "Idempotency-Key": str(uuid4())}, json={"schemaVersion": 1})
    assert start.status_code == 202, start.json()
    job_id = start.json()["job"]["jobId"]

    worker_engine = engine_for("worker")
    try:
        while True:
            with worker_engine.begin() as conn:
                claim = claim_analysis(conn)
            assert claim is not None
            assert process_analysis_claim(worker_engine, claim) == "ready"
            if str(claim.job_id) == job_id:
                break
    finally:
        worker_engine.dispose()

    ready = client.get(analytics_path, headers=headers)
    assert ready.status_code == 200
    assert ready.json()["state"] == "ready"
    return session_id


def _authorize_mcp(client, headers, *, client_id=CLIENT_ID, redirect_uri=REDIRECT,
                   scopes=("driving:read", "reports:author"), resource=RESOURCE,
                   issuer=ISSUER):
    verifier, challenge = _pkce_pair()
    state = "state-" + uuid4().hex
    auth = client.get("/oauth/authorize", params={
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": resource,
        "scope": " ".join(scopes),
    }, follow_redirects=False)
    assert auth.status_code == 303
    location = urlsplit(auth.headers["location"])
    assert location.path == "/account/mcp-authorize"
    ticket = parse_qs(location.query)["ticket"][0]

    loaded = client.get(f"/api/v1/mcp/consent/{ticket}", headers=headers)
    assert loaded.status_code == 200, loaded.json()
    assert loaded.json()["requestedScopes"] == list(scopes)
    attempt = loaded.json()["attempt"]

    bumped = client.post(f"/api/v1/mcp/consent/{ticket}/resolve", headers=headers, json={"attempt": attempt})
    assert bumped.status_code == 200
    attempt = bumped.json()["attempt"]

    decided = client.post(f"/api/v1/mcp/consent/{ticket}", headers=headers, json={
        "decision": "allow",
        "attempt": attempt,
        "scopes": list(scopes),
    })
    assert decided.status_code == 200, decided.json()
    ret = urlsplit(decided.json()["returnUrl"])
    params = parse_qs(ret.query)
    assert params["state"] == [state]
    assert params["iss"] == [issuer]
    code = params["code"][0]
    ret_check = client.post(f"/api/v1/mcp/consent/{ticket}/return", headers=headers)
    assert ret_check.status_code == 200
    assert ret_check.json()["status"] == "ready"

    tok = client.post("/oauth/token", data={
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": verifier,
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "resource": resource,
    })
    assert tok.status_code == 200, tok.json()
    return tok.json()


def _mcp_rpc(client, access_token: str, method: str, *, name: str | None = None,
             arguments: dict | None = None, resource_path="/mcp"):
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": REVISION,
        "Mcp-Method": method,
    }
    body: dict = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": REVISION,
                "io.modelcontextprotocol/clientInfo": {"name": "RAFIQ Test Client", "version": "1.0.0"},
            },
        },
    }
    if name is not None:
        headers["Mcp-Name"] = name
        body["params"]["name"] = name
        body["params"]["arguments"] = arguments or {}
    return client.post(resource_path, headers=headers, json=body)


def _std_mcp_rpc(client, access_token: str, method: str, *, params: dict | None = None, identifier=1):
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
    }
    body: dict = {"jsonrpc": "2.0", "method": method}
    if identifier is not None:
        body["id"] = identifier
    if params is not None:
        body["params"] = params
    return client.post("/mcp", headers=headers, json=body)


def test_discovery_dynamic_registration_and_standard_plus_strict_mcp_reads(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, owner_a = admitted_driver(client, session)
    headers_b, owner_b = admitted_driver(client, session)
    session_a = _run_r_analytics(client, headers_a, owner_a)
    session_b = _run_r_analytics(client, headers_b, owner_b)

    # Unauthenticated /mcp returns 401 with protected-resource challenge
    unauth = client.post("/mcp", json={})
    assert unauth.status_code == 401
    assert f'resource_metadata="{ISSUER}/.well-known/oauth-protected-resource/mcp"' in unauth.headers["www-authenticate"]
    assert client.get("/mcp").status_code == 405

    prm = client.get("/.well-known/oauth-protected-resource/mcp")
    assert prm.status_code == 200
    assert prm.json()["resource"] == RESOURCE
    assert prm.json()["authorization_servers"] == [ISSUER]

    asm = client.get("/.well-known/oauth-authorization-server")
    assert asm.status_code == 200
    assert asm.json()["registration_endpoint"] == ISSUER + "/oauth/register"
    assert "S256" in asm.json()["code_challenge_methods_supported"]

    # MCP Inspector CORS preflight succeeds on /mcp & discovery while /api/v1/* stays closed to Inspector origin
    for path in ("/mcp", "/.well-known/oauth-protected-resource/mcp", "/oauth/register", "/oauth/token"):
        preflight = client.options(path, headers={
            "Origin": "http://127.0.0.1:6274",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization, content-type, mcp-protocol-version",
        })
        assert preflight.status_code == 204
        assert preflight.headers.get("access-control-allow-origin") == "http://127.0.0.1:6274"
    api_preflight = client.options("/api/v1/account", headers={
        "Origin": "http://127.0.0.1:6274",
        "Access-Control-Request-Method": "GET",
    })
    assert api_preflight.headers.get("access-control-allow-origin") != "http://127.0.0.1:6274"

    # Reject non-loopback http redirect URI on dynamic registration
    bad_reg = client.post("/oauth/register", json={
        "client_name": "Evil Client",
        "redirect_uris": ["http://evil.example/callback"],
    })
    assert bad_reg.status_code == 400

    # Register local Cursor/Claude-style dynamic client
    reg = client.post("/oauth/register", json={
        "client_name": "Cursor Local",
        "redirect_uris": ["http://127.0.0.1:59123/callback"],
    })
    assert reg.status_code == 201
    dyn_id = reg.json()["client_id"]

    # Authorize Driver A with dynamic client (read-only scope)
    tokens_a = _authorize_mcp(
        client, headers_a, client_id=dyn_id, redirect_uri="http://127.0.0.1:59123/callback",
        scopes=("driving:read",),
    )
    assert tokens_a["scope"] == "driving:read"

    # Standard Streamable HTTP MCP handshake + notification + tools/list
    init = _std_mcp_rpc(client, tokens_a["access_token"], "initialize", params={"protocolVersion": "2025-11-25"})
    assert init.status_code == 200
    assert init.json()["result"]["protocolVersion"] == "2025-11-25"
    notif = _std_mcp_rpc(client, tokens_a["access_token"], "notifications/initialized", identifier=None)
    assert notif.status_code == 202

    tools = _std_mcp_rpc(client, tokens_a["access_token"], "tools/list", params={})
    assert tools.status_code == 200
    assert {t["name"] for t in tools.json()["result"]["tools"]} == {
        "list_sessions", "get_session_summary", "get_session_analytics", "list_session_events",
    }

    # Author tool denied for read-only token
    denied_author = _std_mcp_rpc(client, tokens_a["access_token"], "tools/call", params={
        "name": "start_report",
        "arguments": {"requestId": str(uuid4()), "kind": "session", "sessionId": session_a},
    })
    assert denied_author.status_code == 403
    assert 'scope="reports:author"' in denied_author.headers["www-authenticate"]

    # Driver A reads ONLY Driver A's session, analytics, and events; Driver B's session is unavailable
    listed = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="list_sessions", arguments={"limit": 10})
    assert listed.status_code == 200
    items = listed.json()["result"]["structuredContent"]["items"]
    assert [row["sessionId"] for row in items] == [session_a]
    assert items[0]["incidentCount"] == 1
    assert items[0]["coverage"] == pytest.approx(0.9)

    summary = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="get_session_summary",
                       arguments={"sessionId": session_a})
    assert summary.json()["result"]["structuredContent"] == items[0]

    analytics = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="get_session_analytics",
                         arguments={"sessionId": session_a})
    assert analytics.status_code == 200
    metrics = {m["metricCode"]: m["value"] for m in analytics.json()["result"]["structuredContent"]["metrics"]}
    assert metrics["usableCoverage"] == pytest.approx(0.9)
    assert metrics["incidentCount"] == 1

    events = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="list_session_events",
                      arguments={"sessionId": session_a, "limit": 10})
    assert len(events.json()["result"]["structuredContent"]["items"]) == 1
    assert events.json()["result"]["structuredContent"]["items"][0]["durationMs"] == 40000

    # Cross-driver isolation: Driver A cannot read Driver B's session
    foreign = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="get_session_summary",
                       arguments={"sessionId": session_b})
    assert foreign.json()["result"]["isError"] is True
    assert json.loads(foreign.json()["result"]["content"][0]["text"])["code"] == "resourceUnavailable"

    # D23 listing & revocation immediately denies read token
    conns = client.get("/api/v1/connections/mcp", headers=headers_a)
    assert conns.status_code == 200
    assert conns.json()["endpoint"] == RESOURCE
    grants = conns.json()["grants"]
    assert len(grants) == 1 and grants[0]["clientName"] == "Cursor Local"
    grant_id = grants[0]["grantId"]

    assert client.delete(f"/api/v1/connections/mcp/grants/{grant_id}", headers=headers_b).status_code == 404
    assert client.delete(f"/api/v1/connections/mcp/grants/{grant_id}", headers=headers_a).status_code == 204

    after_revoke = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="list_sessions", arguments={})
    assert after_revoke.status_code == 403

    # Refresh token also fails after grant revocation
    refreshed = client.post("/oauth/token", data={
        "grant_type": "refresh_token",
        "refresh_token": tokens_a["refresh_token"],
        "client_id": dyn_id,
        "resource": RESOURCE,
    })
    assert refreshed.status_code == 400


def test_report_authoring_exports_isolation_and_immediate_withdrawal(accounts, published_conditions, monkeypatch):
    client, session, _ = accounts
    headers_a, owner_a = admitted_driver(client, session)
    headers_b, _ = admitted_driver(client, session)
    session_a = _run_r_analytics(client, headers_a, owner_a)

    if not HAS_RENDERERS:
        monkeypatch.setattr(
            "fixture.mcp_pg_worker._render_export",
            lambda fmt, snap: (b"%PDF-1.4\n" if fmt == "pdf" else b"PK\x03\x04") + snap["title"].encode(),
        )

    tokens_a = _authorize_mcp(client, headers_a, scopes=("driving:read", "reports:author"))
    worker_engine = engine_for("worker")
    try:
        req_id = str(uuid4())
        started = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="start_report", arguments={
            "requestId": req_id,
            "kind": "session",
            "sessionId": session_a,
        })
        assert started.status_code == 200
        job_id = started.json()["result"]["structuredContent"]["jobId"]

        assert process_once(worker_engine, local_mode=True) is True

        inputs_resp = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="get_report_inputs",
                               arguments={"jobId": job_id})
        inputs = inputs_resp.json()["result"]["structuredContent"]
        assert inputs["template"]["version"] == "session-1"

        findings = [{
            "sectionId": item["sectionId"],
            "sectionVersion": inputs["sectionVersions"][item["sectionId"]],
            "claim": item["claim"],
            "evidenceIds": [item["evidenceId"]],
        } for item in inputs["claimOptions"]]

        # Stale template gets revisionRequired
        stale = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="submit_report_draft", arguments={
            "jobId": job_id,
            "submissionId": str(uuid4()),
            "inputVersion": inputs["inputVersion"],
            "draftVersion": inputs["draftVersion"],
            "templateVersion": "stale-template",
            "title": inputs["allowedTitles"][0],
            "findings": findings,
        })
        assert stale.json()["result"]["structuredContent"]["outcome"] == "revisionRequired"

        # Valid submission publishes snapshot
        accepted = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="submit_report_draft", arguments={
            "jobId": job_id,
            "submissionId": str(uuid4()),
            "inputVersion": inputs["inputVersion"],
            "draftVersion": inputs["draftVersion"],
            "templateVersion": inputs["template"]["version"],
            "title": inputs["allowedTitles"][0],
            "findings": findings,
        })
        assert accepted.json()["result"]["structuredContent"]["outcome"] == "accepted"
        assert process_once(worker_engine, local_mode=True) is True

        # D17 list & D18 detail + two-driver isolation
        reports_a = client.get("/api/v1/reports", headers=headers_a).json()
        assert len(reports_a["items"]) == 1
        report_id = reports_a["items"][0]["reportId"]
        assert report_id is not None
        assert client.get("/api/v1/reports", headers=headers_b).json()["items"] == []
        assert client.get(f"/api/v1/reports/{report_id}", headers=headers_b).status_code == 404

        detail = client.get(f"/api/v1/reports/{report_id}", headers=headers_a)
        assert detail.status_code == 200
        review_token = detail.headers["x-rafiq-review"]
        assert detail.json()["title"] == inputs["allowedTitles"][0]

        # Prepare PDF & Word exports and download full + byte-range
        downloads = {}
        for fmt, magic in (("pdf", b"%PDF-"), ("docx", b"PK\x03\x04")):
            prep = client.post(
                f"/api/v1/reports/{report_id}/exports",
                headers={**headers_a, "Idempotency-Key": str(uuid4()), "X-RAFIQ-Review": review_token},
                json={"format": fmt},
            )
            assert prep.status_code == 202, prep.json()
            assert process_once(worker_engine, local_mode=True) is True
            status_res = client.get(prep.json()["statusPath"], headers=headers_a)
            assert status_res.status_code == 200
            dl_path = status_res.json()["download"]["path"]
            downloads[fmt] = dl_path

            full = client.get(dl_path, headers=headers_a)
            assert full.status_code == 200
            assert full.content.startswith(magic)

            partial = client.get(dl_path, headers={**headers_a, "Range": "bytes=0-3"})
            assert partial.status_code == 206
            assert partial.content == full.content[:4]

            # Cross-driver download denied
            assert client.get(dl_path, headers=headers_b).status_code == 404

        # Start an in-flight unpublished job, then revoke reports:author -> blocks in-flight job while published snapshot remains downloadable
        job2_resp = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="start_report", arguments={
            "requestId": str(uuid4()),
            "kind": "session",
            "sessionId": session_a,
        })
        job2_id = job2_resp.json()["result"]["structuredContent"]["jobId"]
        grants = client.get("/api/v1/connections/mcp", headers=headers_a).json()["grants"]
        author_grant = next(g["grantId"] for g in grants if g["scope"] == "reports:author")
        assert client.delete(f"/api/v1/connections/mcp/grants/{author_grant}", headers=headers_a).status_code == 204
        assert client.get(f"/api/v1/report-jobs/{job2_id}", headers=headers_a).json()["job"]["state"] == "blocked"
        assert client.get(downloads["pdf"], headers=headers_a).status_code == 200

        # Deleting the source session immediately withdraws the published report and denies downloads + MCP reads
        assert client.delete(f"{SESSIONS}/{session_a}", headers=headers_a).status_code == 204
        assert client.get(f"/api/v1/reports/{report_id}", headers=headers_a).status_code == 404
        assert client.get(downloads["pdf"], headers=headers_a).status_code == 404
        assert client.get(downloads["docx"], headers=headers_a).status_code == 404
        assert _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="get_session_summary",
                        arguments={"sessionId": session_a}).json()["result"]["isError"] is True
    finally:
        worker_engine.dispose()


def test_suspension_immediately_denies_mcp_reads_and_downloads(accounts, published_conditions, monkeypatch):
    client, session, _ = accounts
    headers_a, owner_a = admitted_driver(client, session)
    session_a = _run_r_analytics(client, headers_a, owner_a)
    tokens_a = _authorize_mcp(client, headers_a, scopes=("driving:read", "reports:author"))

    if not HAS_RENDERERS:
        monkeypatch.setattr(
            "fixture.mcp_pg_worker._render_export",
            lambda fmt, snap: (b"%PDF-1.4\n" if fmt == "pdf" else b"PK\x03\x04") + snap["title"].encode(),
        )

    worker_engine = engine_for("worker")
    migrate_engine = engine_for("migrate")
    try:
        job_id = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="start_report", arguments={
            "requestId": str(uuid4()), "kind": "session", "sessionId": session_a,
        }).json()["result"]["structuredContent"]["jobId"]
        assert process_once(worker_engine, local_mode=True) is True
        inputs = _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="get_report_inputs",
                          arguments={"jobId": job_id}).json()["result"]["structuredContent"]
        findings = [{
            "sectionId": item["sectionId"],
            "sectionVersion": inputs["sectionVersions"][item["sectionId"]],
            "claim": item["claim"],
            "evidenceIds": [item["evidenceId"]],
        } for item in inputs["claimOptions"]]
        assert _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="submit_report_draft", arguments={
            "jobId": job_id, "submissionId": str(uuid4()),
            "inputVersion": inputs["inputVersion"], "draftVersion": inputs["draftVersion"],
            "templateVersion": inputs["template"]["version"],
            "title": inputs["allowedTitles"][0], "findings": findings,
        }).json()["result"]["structuredContent"]["outcome"] == "accepted"
        assert process_once(worker_engine, local_mode=True) is True
        report_id = client.get("/api/v1/reports", headers=headers_a).json()["items"][0]["reportId"]
        prep = client.post(
            f"/api/v1/reports/{report_id}/exports",
            headers={**headers_a, "Idempotency-Key": str(uuid4())},
            json={"format": "pdf"},
        )
        assert process_once(worker_engine, local_mode=True) is True
        dl_path = client.get(prep.json()["statusPath"], headers=headers_a).json()["download"]["path"]
        assert client.get(dl_path, headers=headers_a).status_code == 200

        # Suspend Driver A in PostgreSQL -> triggers immediately revoke MCP tokens/grants & block reads/downloads
        with migrate_engine.begin() as conn:
            conn.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = true WHERE id = :id"),
                         {"id": owner_a})

        assert _mcp_rpc(client, tokens_a["access_token"], "tools/call", name="list_sessions",
                        arguments={}).status_code == 401
        assert client.get(dl_path, headers=headers_a).status_code == 403
        assert client.get(f"/api/v1/reports/{report_id}", headers=headers_a).status_code == 403
    finally:
        worker_engine.dispose()
        migrate_engine.dispose()


def test_unmodified_reference_client_e2e_over_loopback_tcp(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, owner_a = admitted_driver(client, session)
    session_a = _run_r_analytics(client, headers_a, owner_a)

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]

    config = uvicorn.Config(client.app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    worker_engine = engine_for("worker")
    stop_worker = threading.Event()

    def worker_loop():
        while not stop_worker.is_set():
            process_once(worker_engine, local_mode=True)
            sleep(0.1)

    worker_thread = threading.Thread(target=worker_loop, daemon=True)
    worker_thread.start()
    try:
        deadline = monotonic() + 10
        while not server.started and monotonic() < deadline:
            sleep(0.05)
        assert server.started

        ref_script = Path(__file__).resolve().parents[2] / "ops" / "validation" / "mcp_reference_client.py"
        if not ref_script.is_file():
            pytest.skip("Reference client script unavailable in container")

        proc = subprocess.Popen(
            [
                sys.executable, str(ref_script),
                "--endpoint", f"http://127.0.0.1:{port}/mcp",
                "--print-url",
                "--exercise-reads",
                "--exercise-report", session_a,
                "--submit-report",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        auth_url = None
        read_deadline = monotonic() + 10
        while monotonic() < read_deadline:
            line = proc.stdout.readline()
            if "http://127.0.0.1:" in line and "/oauth/authorize" in line:
                auth_url = line.strip().split("Open this one-time authorization URL in your browser: ", 1)[1]
                break
        assert auth_url is not None, proc.stderr.read()

        # Simulate browser navigating to /oauth/authorize -> D24 consent -> redirect to localhost:8766/callback
        parsed = urlsplit(auth_url)
        auth_resp = client.get(f"http://127.0.0.1:{port}{parsed.path}?{parsed.query}", follow_redirects=False)
        assert auth_resp.status_code == 303
        ticket = parse_qs(urlsplit(auth_resp.headers["location"]).query)["ticket"][0]
        loaded = client.get(f"/api/v1/mcp/consent/{ticket}", headers=headers_a)
        decided = client.post(f"/api/v1/mcp/consent/{ticket}", headers=headers_a, json={
            "decision": "allow",
            "attempt": loaded.json()["attempt"],
            "scopes": ["driving:read", "reports:author"],
        })
        return_url = decided.json()["returnUrl"]
        import urllib.request
        with urllib.request.urlopen(return_url, timeout=5) as cb:
            assert cb.status == 200

        out, err = proc.communicate(timeout=20)
        assert proc.returncode == 0, err
        assert "Driving reads: 1 sessions, 1 with metrics, 1 events" in out
        assert "Report draft: stale template rejected, corrected draft published for driver review" in out
    finally:
        stop_worker.set()
        server.should_exit = True
        worker_thread.join(timeout=3)
        thread.join(timeout=3)
        worker_engine.dispose()


def test_oauth_code_refresh_replay_and_consent_conflict_are_rejected(accounts, published_conditions):
    client, session, _ = accounts
    headers_a, _ = admitted_driver(client, session)

    verifier, challenge = _pkce_pair()
    auth = client.get("/oauth/authorize", params={
        "response_type": "code",
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT,
        "state": "replay-check",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": RESOURCE,
        "scope": "driving:read",
    }, follow_redirects=False)
    assert auth.status_code == 303
    ticket = parse_qs(urlsplit(auth.headers["location"]).query)["ticket"][0]
    loaded = client.get(f"/api/v1/mcp/consent/{ticket}", headers=headers_a).json()

    first_decision = client.post(f"/api/v1/mcp/consent/{ticket}", headers=headers_a, json={
        "decision": "allow", "attempt": loaded["attempt"], "scopes": ["driving:read"],
    })
    assert first_decision.status_code == 200
    code = parse_qs(urlsplit(first_decision.json()["returnUrl"]).query)["code"][0]

    # Single-use authorization code replay is rejected
    first_tok = client.post("/oauth/token", data={
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": verifier,
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT,
        "resource": RESOURCE,
    })
    assert first_tok.status_code == 200
    replay_tok = client.post("/oauth/token", data={
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": verifier,
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT,
        "resource": RESOURCE,
    })
    assert replay_tok.status_code == 400
    assert replay_tok.json()["error"] == "invalid_grant"

    # Single-use refresh token rotates once and rejects replay
    refresh_1 = first_tok.json()["refresh_token"]
    rotated = client.post("/oauth/token", data={
        "grant_type": "refresh_token",
        "refresh_token": refresh_1,
        "client_id": CLIENT_ID,
        "resource": RESOURCE,
    })
    assert rotated.status_code == 200
    assert rotated.json()["refresh_token"] != refresh_1
    replay_refresh = client.post("/oauth/token", data={
        "grant_type": "refresh_token",
        "refresh_token": refresh_1,
        "client_id": CLIENT_ID,
        "resource": RESOURCE,
    })
    assert replay_refresh.status_code == 400
    assert replay_refresh.json()["error"] == "invalid_grant"

    # Competing consent attempt on an undecided ticket returns 409 conflict without granting unapproved scopes
    auth2 = client.get("/oauth/authorize", params={
        "response_type": "code",
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT,
        "state": "conflict-check",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": RESOURCE,
        "scope": "driving:read reports:author",
    }, follow_redirects=False)
    ticket2 = parse_qs(urlsplit(auth2.headers["location"]).query)["ticket"][0]
    stale = client.post(f"/api/v1/mcp/consent/{ticket2}", headers=headers_a, json={
        "decision": "allow", "attempt": 999, "scopes": ["driving:read", "reports:author"],
    })
    assert stale.status_code == 409
    assert stale.json()["code"] == "mcp_consent_conflict"
    grants = client.get("/api/v1/connections/mcp", headers=headers_a).json()["grants"]
    assert all(g["scope"] != "reports:author" for g in grants if g["clientId"] == CLIENT_ID)


@pytest.mark.parametrize("accounts", ["local-live"], indirect=True)
def test_local_live_trend_report_freezes_the_controlled_benchmark(accounts, published_conditions, monkeypatch):
    client, session, _ = accounts
    headers, owner = admitted_driver(client, session)
    for _ in range(2):
        _run_r_analytics(client, headers, owner)
    access = _authorize_mcp(client, headers)["access_token"]

    def call(name, **arguments):
        reply = _mcp_rpc(client, access, "tools/call", name=name, arguments=arguments)
        return reply.json()["result"]["structuredContent"]

    worker_engine = engine_for("worker")

    def run_worker_once():
        # The report worker reads its mode and registry from the environment, as it does in Compose.
        with monkeypatch.context() as live:
            live.setenv("RAFIQ_MODE", "local-live")
            live.delenv("RAFIQ_BENCHMARK_REGISTRY", raising=False)
            assert process_once(worker_engine) is True

    try:
        job_id = call("start_report", requestId=str(uuid4()), kind="personalTrend", scope={
            "range": {"kind": "allHistory"}, "timeZone": "UTC", "behaviors": [],
        })["jobId"]
        run_worker_once()
        inputs = call("get_report_inputs", jobId=job_id)
        submitted = call(
            "submit_report_draft", jobId=job_id, submissionId=str(uuid4()), inputVersion=inputs["inputVersion"],
            draftVersion=inputs["draftVersion"], templateVersion=inputs["template"]["version"],
            title=inputs["allowedTitles"][0], findings=[{
                "sectionId": item["sectionId"], "sectionVersion": inputs["sectionVersions"][item["sectionId"]],
                "claim": item["claim"], "evidenceIds": [item["evidenceId"]],
            } for item in inputs["claimOptions"]],
        )
        assert submitted["outcome"] == "accepted"
        run_worker_once()
    finally:
        worker_engine.dispose()

    report_id = client.get("/api/v1/reports", headers=headers).json()["items"][0]["reportId"]
    report = client.get(f"/api/v1/reports/{report_id}", headers=headers)
    assert report.status_code == 200, report.json()
    published = client.get("/api/v1/analysis/benchmark", headers=headers).json()["result"]
    assert report.json()["benchmark"] == published
    assert published["releaseId"] == "synthetic-controlled-release-v1"
