"""Minimal independent Streamable HTTP reference client for the loopback fixture."""

import argparse
from base64 import urlsafe_b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from secrets import token_urlsafe
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen
from uuid import UUID, uuid4, uuid5
import webbrowser


VERSION = "1.1.0"
REVISION = "2026-07-28"
CLIENT_ID = "https://reference-client.example/metadata.json"
REDIRECT = "http://127.0.0.1:8766/callback"
SCOPES = ("driving:read", "reports:author")


def read_json(url, *, data=None, headers=None):
    with urlopen(Request(url, data=data, headers=headers or {}), timeout=5) as response:
        return json.load(response)


def call(resource, access_token, method, *, name=None, arguments=None):
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": {"_meta": {
        "io.modelcontextprotocol/protocolVersion": REVISION,
        "io.modelcontextprotocol/clientInfo": {"name": "RAFIQ Reference Client", "version": VERSION},
    }}}
    headers = {
        "Accept": "application/json, text/event-stream", "Content-Type": "application/json",
        "Authorization": "Bearer " + access_token, "MCP-Protocol-Version": REVISION, "Mcp-Method": method,
    }
    if name is not None:
        payload["params"].update(name=name, arguments=arguments)
        headers["Mcp-Name"] = name
    return read_json(resource, data=json.dumps(payload).encode(), headers=headers)["result"]


def exercise_reads(resource, access_token):
    """Visit every page and call each detail tool using the IDs returned by discovery reads."""
    def tool(name, **arguments):
        result = call(resource, access_token, "tools/call", name=name, arguments=arguments)
        if result.get("isError"):
            error = json.loads(result["content"][0]["text"])
            if name == "get_session_analytics" and error["code"] == "notReady":
                return None
            raise SystemExit(f"{name} failed during reference-client qualification.")
        return result["structuredContent"]

    def pages(name, **arguments):
        seen = set()
        while True:
            page = tool(name, limit=1, **arguments)
            yield from page["items"]
            cursor = page["nextCursor"]
            if cursor is None:
                return
            if cursor in seen:
                raise SystemExit(f"{name} repeated a cursor.")
            seen.add(cursor)
            arguments["cursor"] = cursor

    sessions = list(pages("list_sessions"))
    event_count = 0
    analytics_count = 0
    for session in sessions:
        query = {"sessionId": session["sessionId"]}
        if tool("get_session_summary", **query) != session:
            raise SystemExit("The summary differs from its session list entry.")
        analytics = tool("get_session_analytics", **query)
        if analytics is not None:
            if analytics["sessionId"] != session["sessionId"]:
                raise SystemExit("Analytics refer to a different session.")
            analytics_count += 1
        event_count += len(list(pages("list_session_events", **query)))
    print(f"Driving reads: {len(sessions)} sessions, {analytics_count} with metrics, {event_count} events")


def exercise_report(resource, access_token, session_id, request_id, submit):
    def tool(name, **arguments):
        result = call(resource, access_token, "tools/call", name=name, arguments=arguments)
        if result.get("isError"):
            error = json.loads(result["content"][0]["text"])
            raise SystemExit(f"{name} failed during reference-client qualification ({error['code']}).")
        return result["structuredContent"]

    start = {"requestId": str(request_id), "kind": "session", "sessionId": str(session_id)}
    job = tool("start_report", **start)
    query = {"jobId": job["jobId"]}
    if tool("start_report", **start)["jobId"] != job["jobId"]:
        raise SystemExit("Retry selected a different report job.")
    def settled(job):
        deadline = monotonic() + 10
        while job["state"] in ("queued", "processing") and monotonic() < deadline:
            sleep(0.2)
            job = tool("get_report_status", **query)
        return job

    job = settled(job)
    if job["state"] not in {"ready", "revisionRequired"}:
        raise SystemExit(f"Report evidence is unavailable ({job['state']}).")
    inputs = tool("get_report_inputs", **query)
    if inputs["jobId"] != query["jobId"] or inputs["scopeSessionIds"] != [str(session_id)]:
        raise SystemExit("Report inputs refer to a different job or source.")
    print(f"Report evidence: {inputs['template']['version']}, {len(inputs['evidence'])} figures")
    if not submit:
        return
    findings = [{"sectionId": item["sectionId"], "sectionVersion": inputs["sectionVersions"][item["sectionId"]],
                 "claim": item["claim"], "evidenceIds": [item["evidenceId"]]} for item in inputs["claimOptions"]]
    if not findings:
        raise SystemExit("No supported findings are available for this job.")
    draft = {**query, "templateVersion": inputs["template"]["version"], "inputVersion": inputs["inputVersion"],
             "draftVersion": inputs["draftVersion"], "title": inputs["allowedTitles"][0], "findings": findings}
    rejected = tool("submit_report_draft", **(draft | {"submissionId": str(uuid5(request_id, "rejected")),
                                                       "templateVersion": "stale-template"}))
    if rejected["outcome"] != "revisionRequired":
        raise SystemExit("The stale template did not receive revision feedback.")
    draft["submissionId"] = str(uuid5(request_id, "corrected"))
    result = tool("submit_report_draft", **draft)
    repeated = tool("submit_report_draft", **draft)
    if (result["outcome"] != "accepted" or repeated["outcome"] != "accepted"
            or settled(repeated["job"]) != query | {"state": "ready"}):
        raise SystemExit("The corrected submission did not reach the ready state.")
    print("Report draft: stale template rejected, corrected draft published for driver review")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", default="http://127.0.0.1:8765/mcp")
    parser.add_argument("--scope", action="append", choices=SCOPES)
    parser.add_argument("--print-url", action="store_true", help="Open the browser manually")
    parser.add_argument("--exercise-reads", action="store_true", help="Verify the four synthetic driving read tools")
    parser.add_argument("--exercise-report", type=UUID, metavar="SESSION_ID",
                        help="Prepare evidence for a synthetic session reference supplied by the driver")
    parser.add_argument("--report-request-id", type=UUID, help="Reuse a request ID to reopen an existing evidence job")
    parser.add_argument("--submit-report", action="store_true", help="Exercise draft rejection and publication")
    args = parser.parse_args()
    if args.submit_report and not args.exercise_report:
        parser.error("--submit-report requires --exercise-report")
    target = urlsplit(args.endpoint)
    if target.hostname != "127.0.0.1" or not target.port or args.endpoint != f"http://127.0.0.1:{target.port}/mcp":
        parser.error("Enter the configured loopback MCP endpoint")
    origin = f"http://127.0.0.1:{target.port}"

    try:
        urlopen(Request(args.endpoint, data=b"{}"), timeout=5).close()
    except HTTPError as error:
        expected = origin + "/.well-known/oauth-protected-resource/mcp"
        if error.code != 401 or f'resource_metadata="{expected}"' not in error.headers.get("WWW-Authenticate", ""):
            raise SystemExit("Protected-resource challenge did not match the configured endpoint.") from None
    else:
        raise SystemExit("MCP did not require authorization.")
    resource = read_json(expected)
    provider = read_json(origin + "/.well-known/oauth-authorization-server")
    if (resource["resource"] != args.endpoint or resource["authorization_servers"] != [origin]
            or provider["issuer"] != origin or provider["authorization_endpoint"] != origin + "/oauth/authorize"
            or provider["token_endpoint"] != origin + "/oauth/token"
            or "S256" not in provider["code_challenge_methods_supported"]):
        raise SystemExit("Discovery did not match the configured local resource and issuer.")

    state, verifier = token_urlsafe(32), token_urlsafe(48)
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    authorization = provider["authorization_endpoint"] + "?" + urlencode({
        "response_type": "code", "client_id": CLIENT_ID, "redirect_uri": REDIRECT, "state": state,
        "code_challenge": challenge, "code_challenge_method": "S256", "resource": args.endpoint,
        "scope": " ".join(args.scope or SCOPES),
    })
    outcome = {}

    class Callback(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            address = urlsplit(self.path)
            values = parse_qs(address.query)
            valid = (
                address.path == "/callback" and self.headers.get("Host") == "127.0.0.1:8766"
                and values.get("iss") == [origin] and values.get("state") == [state]
            )
            if valid:
                outcome.update(values)
            self.send_response(200 if valid else 400)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"Return to the reference client terminal." if valid else b"Invalid callback.")

    with HTTPServer(("127.0.0.1", 8766), Callback) as listener:
        listener.timeout = 1
        if args.print_url or not webbrowser.open(authorization):
            print("Open this one-time authorization URL in your browser:", authorization, flush=True)
        else:
            print("Finish the request in your browser.", flush=True)
        deadline = monotonic() + 600
        while not outcome and monotonic() < deadline:
            listener.handle_request()
    if outcome.get("error") == ["access_denied"]:
        print(f"RAFIQ Reference Client {VERSION} | access declined")
        return
    if len(outcome.get("code", [])) != 1:
        raise SystemExit("The authorization did not complete.")

    def token(**fields):
        return read_json(provider["token_endpoint"], headers={"Content-Type": "application/x-www-form-urlencoded"},
                         data=urlencode({"client_id": CLIENT_ID, "resource": args.endpoint, **fields}).encode())

    issued = token(grant_type="authorization_code", code=outcome["code"][0], code_verifier=verifier,
                   redirect_uri=REDIRECT)
    discovery = call(args.endpoint, issued["access_token"], "server/discover")
    if REVISION not in discovery["supportedVersions"] or "tools" not in discovery["capabilities"]:
        raise SystemExit("The fixture did not negotiate tool discovery.")
    tools = call(args.endpoint, issued["access_token"], "tools/list")["tools"]
    refreshed = token(grant_type="refresh_token", refresh_token=issued["refresh_token"])
    print(f"RAFIQ Reference Client {VERSION} | Streamable HTTP {REVISION}")
    print(f"Granted: {issued['scope']} | refreshed: {refreshed['scope']} | tools: {[tool['name'] for tool in tools]}")
    if args.exercise_reads:
        if "driving:read" not in refreshed["scope"].split():
            raise SystemExit("The exercise requires driving:read.")
        exercise_reads(args.endpoint, refreshed["access_token"])
    if args.exercise_report:
        if "reports:author" not in refreshed["scope"].split():
            raise SystemExit("The exercise requires reports:author.")
        exercise_report(args.endpoint, refreshed["access_token"], args.exercise_report,
                        args.report_request_id or uuid4(), args.submit_report)


if __name__ == "__main__":
    main()
