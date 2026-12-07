"""Loopback-only MCP transport and synthetic OAuth qualification for issue #102."""

import argparse
from base64 import urlsafe_b64encode
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from hmac import compare_digest
import json
from pathlib import Path
import re
from secrets import token_urlsafe
from time import time
from typing import Literal
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID, uuid4

from fastapi import FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, ValidationError
from starlette.concurrency import run_in_threadpool

from fixture.mcp_local_pages import connections_page, consent_page, sign_in_page
from fixture.mcp_recovery import (
    APPLICATION_ID, RecoveryGate, RecoveryUnavailable, connection, control_transaction, initialize_control,
    mark_application, record_withdrawal, recovery_state, require_rollback_journal, transaction as open_transaction,
    upgrade_consent_requests,
)
from fixture.mcp_reads import READ_TOOLS, ReadProblem, call_read, seed_reads
from fixture.mcp_report_drafts import timestamp
from fixture.mcp_report_exports import download_export, read_export, request_export, seed_exports
from fixture.benchmark_publication import BenchmarkReadError, read_benchmark
from fixture.mcp_report_content import approved_report_benchmark
from fixture.mcp_report_pages import benchmark_reference_page, report_list_page, report_page, unavailable_page
from fixture.mcp_report_review import owner_job, owner_reports, owner_snapshot
from fixture.mcp_reports import (
    AUTHOR, REPORT_TOOLS, WRITE_TOOLS, active_driver, call_report, has_authority, revoke_report_jobs, seed_reports,
)


REVISION = "2026-07-28"
READ = "driving:read"
SCOPES = (READ, AUTHOR)
DRIVERS = {"driver-a": "Driver A", "driver-b": "Driver B"}


@dataclass(frozen=True)
class Client:
    name: str
    redirect: str


class ExportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format: Literal["pdf", "docx"]


CLIENTS = {
    "https://reference-client.example/metadata.json": Client(
        "RAFIQ Reference Client", "http://127.0.0.1:8766/callback"),
    "https://second-client.example/metadata.json": Client(
        "Second Reference Client", "http://127.0.0.1:8767/callback"),
}
TOOLS = READ_TOOLS | REPORT_TOOLS
TOOL_SCOPES = dict.fromkeys(READ_TOOLS, READ) | dict.fromkeys(REPORT_TOOLS, AUTHOR)
REQUEST_LIFETIME = 600
COOKIE = "rafiq_local_mcp_session"
PKCE = re.compile(r"[A-Za-z0-9._~-]{43,128}")
CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43}")


def digest(value: str) -> str:
    return sha256(value.encode()).hexdigest()


def proof(verifier: str) -> str:
    return urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")


def oauth_error(code: str, status=400):
    return JSONResponse({"error": code}, status)


def rpc_error(identifier, code: int, message: str, status: int, *, headers=None, data=None):
    error = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return JSONResponse({"jsonrpc": "2.0", "id": identifier, "error": error}, status, headers=headers)


async def limited_body(request: Request) -> bytes:
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 16_384:
            raise HTTPException(413)
    return bytes(body)


async def form(request: Request) -> dict[str, list[str]]:
    if request.headers.get("content-type", "").split(";")[0] != "application/x-www-form-urlencoded":
        raise HTTPException(415)
    try:
        return parse_qs((await limited_body(request)).decode("utf-8"), max_num_fields=20)
    except ValueError:
        raise HTTPException(400, "Invalid form") from None


def scalar(values, key: str) -> str:
    entries = values.get(key, [])
    return entries[0] if len(entries) == 1 else ""


def current_scopes(db, driver: str, client: str, grants: dict) -> dict:
    rows = db.execute("SELECT scope, id FROM grants WHERE driver=? AND client=?", (driver, client))
    return {row["scope"]: row["id"] for row in rows if grants.get(row["scope"]) == row["id"]}


def issue_tokens(db, driver, client, issuer, resource, grants):
    now = int(time())
    payload = json.dumps(grants)
    access, refresh = token_urlsafe(32), token_urlsafe(32)
    db.executemany("INSERT INTO tokens VALUES (?,?,?,?,?,?,?,?)", [
        (digest(access), "access", driver, client, issuer, resource, payload, now + 900),
        (digest(refresh), "refresh", driver, client, issuer, resource, payload, now + 86400),
    ])
    return {"access_token": access, "token_type": "Bearer", "expires_in": 900,
            "refresh_token": refresh, "scope": " ".join(scope for scope in SCOPES if scope in grants)}


def initialize_application(database, initializing):
    with connection(database, "rwc" if initializing else "rw") as db:
        require_rollback_journal(db)
        if not initializing and db.execute("PRAGMA application_id").fetchone()[0] != APPLICATION_ID:
            raise RecoveryUnavailable("The active store requires an operator restore")
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, driver TEXT, expires INTEGER);
            CREATE TABLE IF NOT EXISTS requests (
                id TEXT PRIMARY KEY, session TEXT, driver TEXT, client TEXT, redirect TEXT,
                state TEXT, challenge TEXT, requested TEXT, expires INTEGER,
                issuer TEXT, resource TEXT, decision TEXT, confirmed TEXT, code TEXT
            );
            CREATE TABLE IF NOT EXISTS grants (
                id TEXT PRIMARY KEY, driver TEXT, client TEXT, scope TEXT, granted_at TEXT,
                UNIQUE(driver, client, scope)
            );
            CREATE TABLE IF NOT EXISTS tokens (
                hash TEXT PRIMARY KEY, kind TEXT, driver TEXT, client TEXT, issuer TEXT,
                resource TEXT, grants TEXT, expires INTEGER
            );
        """)
        upgrade_consent_requests(db)
        seed_reads(db, time())
        seed_reports(db, DRIVERS)
        seed_exports(db)
        mark_application(db)


def create_app(origin: str, database: Path) -> FastAPI:
    url = urlsplit(origin)
    if url.hostname != "127.0.0.1" or not url.port or origin != f"http://127.0.0.1:{url.port}":
        raise ValueError("The synthetic MCP fixture requires an explicit IPv4 loopback port")
    resource = origin + "/mcp"
    metadata_path = "/.well-known/oauth-protected-resource/mcp"
    challenge = f'Bearer resource_metadata="{origin}{metadata_path}"'
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def transaction(write=False):
        return open_transaction(database, write=write)

    initialize_control(database)
    with control_transaction(database, write=True) as control:
        phase = recovery_state(control)["phase"]
        if phase in {"initializing", "open"}:
            initialize_application(database, phase == "initializing")
            control.execute("UPDATE recovery_state SET phase='open' WHERE id=1")

    @app.exception_handler(RecoveryUnavailable)
    async def unavailable(_request, _error):
        return Response(status_code=503)

    def cursor_key(db):
        return db.execute("SELECT cursor_key FROM read_configuration WHERE id=1").fetchone()[0]

    @app.middleware("http")
    async def protect_loopback(request: Request, call_next):
        if request.headers.getlist("host") != [url.netloc]:
            return Response(status_code=403)
        origins = request.headers.getlist("origin")
        if origins and origins != [origin]:
            return Response(status_code=403)
        response = await call_next(request)
        response.headers.update({
            "Cache-Control": "no-store",
            "Referrer-Policy": "same-origin",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": (
                "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
                "form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
            ),
        })
        return response

    def session(db, request):
        cookie = request.cookies.get(COOKIE, "")
        return db.execute("SELECT * FROM sessions WHERE id=? AND expires>?",
                          (digest(cookie), time())).fetchone()

    def require_browser_post(request):
        if request.headers.get("origin") != origin:
            raise HTTPException(403, "Open the action from RAFIQ")

    def request_for(db, request, ticket):
        active = session(db, request)
        row = db.execute("SELECT * FROM requests WHERE id=? AND issuer=? AND resource=? AND expires>?",
                         (ticket, origin, resource, time())).fetchone()
        if not active or not row or active["id"] != row["session"] or active["driver"] != row["driver"]:
            return None
        if not active_driver(db, active["driver"]):
            return None
        if row["client"] not in CLIENTS or CLIENTS[row["client"]].redirect != row["redirect"]:
            return None
        return row

    @app.get("/assets/mcp.css")
    def styles():
        return FileResponse(Path(__file__).with_name("mcp-local.css"), media_type="text/css")

    @app.get("/assets/mcp.js")
    def interactions():
        return FileResponse(Path(__file__).with_name("mcp-local.js"), media_type="text/javascript")

    @app.get(metadata_path)
    def protected_resource():
        return {"resource": resource, "authorization_servers": [origin], "scopes_supported": list(SCOPES),
                "bearer_methods_supported": ["header"]}

    @app.get("/.well-known/oauth-authorization-server")
    def authorization_server():
        return {"issuer": origin, "authorization_endpoint": origin + "/oauth/authorize",
                "token_endpoint": origin + "/oauth/token", "response_types_supported": ["code"],
                "grant_types_supported": ["authorization_code", "refresh_token"], "scopes_supported": list(SCOPES),
                "code_challenge_methods_supported": ["S256"], "token_endpoint_auth_methods_supported": ["none"],
                "authorization_response_iss_parameter_supported": True}

    @app.get("/")
    def home(request: Request):
        with transaction() as db:
            active = session(db, request)
        if not active:
            return sign_in_page("/account/connections")
        return RedirectResponse("/account/connections", 303)

    @app.post("/sign-in")
    async def sign_in(request: Request):
        require_browser_post(request)
        fields = await form(request)
        driver = scalar(fields, "driver")
        if driver not in DRIVERS:
            raise HTTPException(400, "Choose a synthetic identity")
        continuation = scalar(fields, "continue")
        if continuation not in {"/account/connections", "/account/reports"}:
            redirect = urlsplit(continuation)
            if redirect.scheme or redirect.netloc or redirect.path != "/oauth/authorize" or redirect.fragment:
                raise HTTPException(400, "Invalid sign-in destination")
            continuation = "/oauth/authorize?" + redirect.query
        cookie = token_urlsafe(32)

        def persist():
            with transaction(write=True) as db:
                if not active_driver(db, driver):
                    raise HTTPException(403)
                now = time()
                previous = db.execute("DELETE FROM sessions WHERE id=? AND expires>? RETURNING id, driver",
                                      (digest(request.cookies.get(COOKIE, "")), now)).fetchone()
                if previous:
                    record_withdrawal(db, "browser-session", previous["driver"], previous["id"], now)
                db.execute("DELETE FROM sessions WHERE expires<=?", (now,))
                db.execute("INSERT INTO sessions VALUES (?,?,?)", (digest(cookie), driver, now + 3600))

        await run_in_threadpool(persist)
        response = RedirectResponse(continuation, 303)
        response.set_cookie(COOKIE, cookie, httponly=True, samesite="lax", max_age=3600)
        return response

    @app.get("/oauth/authorize")
    def authorize(request: Request):
        fields = request.query_params
        client, redirect, state, code_challenge = (
            fields.get(key, "") for key in ("client_id", "redirect_uri", "state", "code_challenge")
        )
        requested = fields.get("scope", "").split()
        valid = (
            len(fields) == len(fields.multi_items()) and client in CLIENTS and CLIENTS[client].redirect == redirect
            and fields.get("response_type") == "code" and fields.get("resource") == resource
            and fields.get("code_challenge_method") == "S256" and CHALLENGE.fullmatch(code_challenge)
            and 0 < len(state) <= 512 and 0 < len(requested) == len(set(requested))
            and set(requested) <= set(SCOPES)
        )
        if not valid:
            return consent_page(status="This authorization request is invalid. Start again in your client.", error=400)
        with transaction(write=True) as db:
            active = session(db, request)
            if not active:
                return sign_in_page(request.url.path + "?" + request.url.query)
            db.execute("DELETE FROM requests WHERE expires<=?", (time(),))
            ticket = token_urlsafe(24)
            db.execute("""INSERT INTO requests
                (id,session,driver,client,redirect,state,challenge,requested,expires,issuer,resource)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (
                ticket, active["id"], active["driver"], client, redirect, state,
                code_challenge, " ".join(requested), time() + REQUEST_LIFETIME, origin, resource,
            ))
        return RedirectResponse("/oauth/consent/" + ticket, 303)

    @app.get("/oauth/consent/{ticket}")
    def consent(request: Request, ticket: str):
        with transaction() as db:
            row = request_for(db, request, ticket)
            if row and row["code"] and not code_grants(db, row):
                return unavailable_handoff()
        if not row:
            return consent_page(status="This request expired or belongs to a different sign-in. Start again in your client.",
                                error=404)
        return consent_page(row=row, client_name=CLIENTS[row["client"]].name, driver=DRIVERS[row["driver"]])

    @app.post("/oauth/consent/{ticket}/resolve")
    async def resolve_consent(request: Request, ticket: str):
        require_browser_post(request)
        attempt = scalar(await form(request), "attempt")

        def resolve():
            with transaction(write=True) as db:
                row = request_for(db, request, ticket)
                if not row:
                    return Response(status_code=404)
                if row["decision"]:
                    return Response(status_code=204)
                current = row["attempt"]
                if attempt == str(current):
                    # Either the decision already committed or this write supersedes its attempt.
                    current += 1
                    db.execute("UPDATE requests SET attempt=? WHERE id=?", (current, ticket))
                elif current == 0 or attempt != str(current - 1):
                    return Response(status_code=409)
                return JSONResponse({"attempt": current})

        return await run_in_threadpool(resolve)

    @app.post("/oauth/consent/{ticket}")
    async def decide(request: Request, ticket: str):
        require_browser_post(request)
        fields = await form(request)
        action = scalar(fields, "decision")
        attempt = scalar(fields, "attempt")
        selected = fields.get("scope", []) if action == "allow" else []

        def persist():
            with transaction(write=True) as db:
                row = request_for(db, request, ticket)
                if not row:
                    return consent_page(status="This request is no longer available. Start again in your client.", error=404)
                if row["decision"]:
                    return RedirectResponse("/oauth/consent/" + ticket, 303)
                if attempt != str(row["attempt"]):
                    return Response(status_code=409)
                if (action not in ("allow", "decline") or not set(selected) <= set(row["requested"].split())
                        or len(selected) != len(set(selected)) or (action == "allow" and not selected)):
                    return consent_page(row=row, client_name=CLIENTS[row["client"]].name, driver=DRIVERS[row["driver"]],
                                        status="Choose at least one requested permission, or decline.", error=422)
                for scope in selected:
                    db.execute("INSERT INTO grants VALUES (?,?,?,?,?) ON CONFLICT(driver,client,scope) DO NOTHING",
                               (str(uuid4()), row["driver"], row["client"], scope, datetime.now(UTC).isoformat()))
                grants = {record["scope"]: record["id"] for record in db.execute(
                    "SELECT scope,id FROM grants WHERE driver=? AND client=?", (row["driver"], row["client"]))
                    if record["scope"] in selected}
                db.execute("UPDATE requests SET decision=?,confirmed=?,code=? WHERE id=?",
                           (action, json.dumps(grants), token_urlsafe(32) if selected else None, ticket))
            return RedirectResponse("/oauth/consent/" + ticket, 303)

        return await run_in_threadpool(persist)

    def code_grants(db, row):
        confirmed = json.loads(row["confirmed"])
        current = current_scopes(db, row["driver"], row["client"], confirmed)
        return current if current == confirmed else {}

    def unavailable_handoff():
        return consent_page(status="Permissions changed before the return. Start a new request from your client.",
                            error=409)

    @app.get("/oauth/consent/{ticket}/return")
    def handoff(request: Request, ticket: str):
        with transaction() as db:
            row = request_for(db, request, ticket)
            if row and row["code"] and not code_grants(db, row):
                return unavailable_handoff()
        if not row or not row["decision"]:
            return consent_page(status="This handoff is unavailable. Start again in your client.", error=404)
        query = {"state": row["state"], "iss": origin}
        if row["decision"] == "decline":
            query["error"] = "access_denied"
        elif row["code"]:
            query["code"] = row["code"]
        else:
            return consent_page(status="The client already received this authorization. Return to your client.")
        return RedirectResponse(row["redirect"] + "?" + urlencode(query), 303)

    @app.post("/oauth/token")
    async def token(request: Request):
        fields = await form(request)
        if any(len(entries) != 1 for entries in fields.values()) or "client_secret" in fields:
            return oauth_error("invalid_request")
        client = scalar(fields, "client_id")
        if client not in CLIENTS:
            return oauth_error("invalid_client")
        if scalar(fields, "resource") != resource:
            return oauth_error("invalid_target")
        grant_type = scalar(fields, "grant_type")

        def exchange():
            with transaction(write=True) as db:
                db.execute("DELETE FROM tokens WHERE expires<=?", (time(),))
                if grant_type == "authorization_code":
                    code = scalar(fields, "code")
                    verifier = scalar(fields, "code_verifier")
                    row = db.execute("SELECT * FROM requests WHERE code=? AND issuer=? AND resource=? AND expires>?",
                                     (code, origin, resource, time())).fetchone()
                    if (not row or row["client"] != client or row["redirect"] != scalar(fields, "redirect_uri")
                            or not PKCE.fullmatch(verifier) or not compare_digest(proof(verifier), row["challenge"])):
                        return oauth_error("invalid_grant")
                    grants = code_grants(db, row)
                    if grants:
                        db.execute("UPDATE requests SET code=NULL WHERE id=?", (row["id"],))
                elif grant_type == "refresh_token":
                    token_hash = digest(scalar(fields, "refresh_token"))
                    row = db.execute("""SELECT * FROM tokens WHERE hash=? AND kind='refresh'
                                     AND client=? AND issuer=? AND resource=?""",
                                     (token_hash, client, origin, resource)).fetchone()
                    if not row:
                        return oauth_error("invalid_grant")
                    grants = current_scopes(db, row["driver"], client, json.loads(row["grants"]))
                    if "scope" in fields:
                        narrowed = set(scalar(fields, "scope").split())
                        if not narrowed or not narrowed <= grants.keys():
                            return oauth_error("invalid_scope")
                        grants = {scope: grants[scope] for scope in narrowed}
                    db.execute("DELETE FROM tokens WHERE hash=?", (token_hash,))
                    record_withdrawal(db, "refresh-token", row["driver"], token_hash, time())
                else:
                    return oauth_error("unsupported_grant_type")
                if not grants or not active_driver(db, row["driver"]):
                    return oauth_error("invalid_grant")
                return JSONResponse(issue_tokens(db, row["driver"], client, origin, resource, grants))

        return await run_in_threadpool(exchange)

    def owned_grants(db, active):
        return [dict(row) for row in db.execute("SELECT id, client, scope, granted_at FROM grants WHERE driver=? ORDER BY client",
                                               (active["driver"],))]

    @app.get("/api/v1/connections/mcp")
    def grants_api(request: Request):
        with transaction() as db:
            active = session(db, request)
            if not active:
                raise HTTPException(401)
            if not active_driver(db, active["driver"]):
                raise HTTPException(403)
            return {"endpoint": resource, "availableScopes": list(SCOPES), "grants": [
                {"grantId": row["id"], "clientId": row["client"], "clientName": CLIENTS[row["client"]].name,
                 "scope": row["scope"], "grantedAt": row["granted_at"]} for row in owned_grants(db, active)
            ]}

    @app.get("/account/connections")
    def connections(request: Request):
        with transaction() as db:
            active = session(db, request)
            if not active:
                return sign_in_page("/account/connections")
            if not active_driver(db, active["driver"]):
                return unavailable_page(403)
            return connections_page(resource, DRIVERS[active["driver"]], DRIVERS, CLIENTS, owned_grants(db, active))

    def report_session(db, request):
        active = session(db, request)
        if not active or request.headers.get("authorization"):
            raise HTTPException(401)
        if not active_driver(db, active["driver"]):
            raise HTTPException(403)
        return active

    def report_driver(db, request):
        return report_session(db, request)["driver"]

    def review_marker(active):
        return digest("report-review:" + active["id"])

    def get_reports(db, driver, cursor, limit):
        args = {"limit": limit}
        if cursor:
            args["cursor"] = cursor
        return owner_reports(db, driver, time(), cursor_key(db), args)

    @app.get("/api/v1/reports")
    def reports_api(request: Request, cursor: str | None = Query(default=None, max_length=512),
                    limit: int = Query(default=25, ge=1, le=100)):
        with transaction() as db:
            driver = report_driver(db, request)
            try:
                return get_reports(db, driver, cursor, limit)
            except ReadProblem:
                raise HTTPException(400, "Report page unavailable") from None

    @app.get("/api/v1/report-jobs/{job_id}")
    def report_job_api(request: Request, job_id: str):
        with transaction() as db:
            result = owner_job(db, report_driver(db, request), time(), job_id)
        if result is None:
            raise HTTPException(404)
        return result

    @app.get("/api/v1/reports/{report_id}")
    def report_api(request: Request, report_id: str):
        with transaction() as db:
            active = report_session(db, request)
            status, snapshot, _, expires = owner_snapshot(db, active["driver"], time(), report_id)
        if status != 200:
            raise HTTPException(status)
        return JSONResponse(snapshot | {"expiresAt": timestamp(expires)},
                            headers={"X-RAFIQ-Review": review_marker(active)})

    @app.post("/api/v1/reports/{report_id}/exports")
    async def prepare_export(request: Request, report_id: str, idempotency_key: UUID = Header()):
        require_browser_post(request)
        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            raise HTTPException(415)
        try:
            selection = ExportRequest.model_validate_json(await limited_body(request))
        except ValidationError:
            raise HTTPException(422, "Unsupported export request") from None

        def persist():
            with transaction(write=True) as db:
                active = report_session(db, request)
                if request.headers.get("x-rafiq-review", review_marker(active)) != review_marker(active):
                    raise HTTPException(404)
                return request_export(db, active, report_id, selection.format, str(idempotency_key), time())

        status, payload = await run_in_threadpool(persist)
        return JSONResponse(payload, status, headers={"Retry-After": "1"} if status == 202 else None)

    @app.get("/api/v1/reports/{report_id}/exports/{export_id}")
    def export_api(request: Request, report_id: str, export_id: str,
                   request_key: UUID | None = Query(default=None, alias="requestKey")):
        with transaction() as db:
            result = read_export(db, report_session(db, request), report_id, export_id, time(),
                                 str(request_key) if request_key else None)
        return JSONResponse(result, headers={"Retry-After": "1"}
                            if result["job"]["state"] in {"queued", "processing"} else None)

    @app.get("/api/v1/reports/{report_id}/exports/{export_id}/downloads/{download_id}")
    def export_download(request: Request, report_id: str, export_id: str, download_id: str):
        with transaction() as db:
            try:
                active = report_session(db, request)
                return download_export(db, active, report_id, export_id, download_id,
                                    request.headers.getlist("range"), time)
            except HTTPException as error:
                return Response(status_code=error.status_code)

    @app.get("/account/reports")
    def reports(request: Request, cursor: str | None = Query(default=None, max_length=512),
                limit: int = Query(default=25, ge=1, le=100),
                focus: str | None = Query(default=None, max_length=36)):
        with transaction() as db:
            try:
                driver = report_driver(db, request)
            except HTTPException as error:
                return sign_in_page("/account/reports") if error.status_code == 401 else unavailable_page(403)
            marker = digest("report-list:" + request.cookies[COOKIE])
            try:
                return report_list_page(get_reports(db, driver, cursor, limit), cursor, limit, marker)
            except ReadProblem:
                if focus:
                    return report_list_page(get_reports(db, driver, None, limit), None, limit, marker)
                return report_list_page(None, cursor, limit, marker)

    @app.get("/account/reports/{report_id}")
    def report(request: Request, report_id: str, cursor: str | None = Query(default=None, max_length=512),
               limit: int = Query(default=25, ge=1, le=100)):
        with transaction() as db:
            try:
                active = report_session(db, request)
            except HTTPException:
                return unavailable_page()
            status, snapshot, terminal_state, expires = owner_snapshot(db, active["driver"], time(), report_id)
        return (report_page(snapshot, cursor, limit, review_marker(active), timestamp(expires)) if snapshot
                else unavailable_page(status, terminal_state))

    @app.get("/api/v1/analysis/benchmark")
    def benchmark(request: Request, releaseId: str | None = Query(None, min_length=1, max_length=64)):
        with transaction() as db:
            report_driver(db, request)
            try:
                return JSONResponse(read_benchmark(local_fixture=True, release_id=releaseId))
            except BenchmarkReadError:
                return JSONResponse({"code": "benchmark_read_failed"}, status_code=503)

    @app.get("/account/benchmark")
    def benchmark_reference(request: Request, releaseId: str = Query(..., min_length=1, max_length=64),
                            reportId: UUID = Query(...), cursor: str | None = Query(None, max_length=512),
                            limit: int = Query(25, ge=1, le=100)):
        with transaction() as db:
            try:
                driver = report_driver(db, request)
            except HTTPException:
                return unavailable_page()
            status, snapshot, terminal_state, _ = owner_snapshot(db, driver, time(), str(reportId))
            if not snapshot:
                return unavailable_page(status, terminal_state)
            evidence = approved_report_benchmark(snapshot.get("benchmark"))
            if not evidence or evidence["releaseId"] != releaseId:
                return unavailable_page()
            return benchmark_reference_page(evidence, str(reportId), cursor, limit)

    @app.get("/assets/report-export.js")
    def export_interactions():
        return FileResponse(Path(__file__).with_name("mcp-report-export.js"), media_type="text/javascript")

    @app.post("/account/connections/{grant_id}/revoke")
    @app.delete("/api/v1/connections/mcp/grants/{grant_id}")
    def revoke(request: Request, grant_id: str):
        require_browser_post(request)
        with transaction(write=True) as db:
            active = session(db, request)
            if not active:
                raise HTTPException(401)
            driver = active["driver"]
            if not active_driver(db, driver):
                raise HTTPException(403)
            row = db.execute("DELETE FROM grants WHERE id=? AND driver=? RETURNING client,scope",
                             (grant_id, driver)).fetchone()
            if not row:
                if request.method == "POST":
                    return RedirectResponse("/account/connections", 303)
                raise HTTPException(404)
            now = time()
            record_withdrawal(db, "grant", driver, grant_id, now)
            if row["scope"] == AUTHOR:
                revoke_report_jobs(db, driver, grant_id, now)
            if request.method == "DELETE":
                return Response(status_code=204)
            return connections_page(resource, DRIVERS[driver], DRIVERS, CLIENTS, owned_grants(db, active),
                                    revoked=(row["client"], row["scope"]))

    @app.api_route("/mcp", methods=["GET", "DELETE"])
    def unsupported_transport():
        return Response(status_code=405, headers={"Allow": "POST"})

    @app.post("/mcp")
    async def mcp(request: Request):
        authorization = request.headers.get("authorization", "")
        if not authorization.startswith("Bearer "):
            return Response(status_code=401, headers={"WWW-Authenticate": challenge})

        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            return Response(status_code=415)
        accepted = {entry.strip().split(";")[0] for entry in request.headers.get("accept", "").split(",")}
        if not {"application/json", "text/event-stream"} <= accepted:
            return Response(status_code=406)
        try:
            body = json.loads(await limited_body(request))
        except (ValueError, UnicodeError):
            return rpc_error(None, -32700, "Parse error", 400)
        if not isinstance(body, dict):
            return rpc_error(None, -32600, "Invalid request", 400)
        identifier, method, params = body.get("id"), body.get("method"), body.get("params")
        if (body.get("jsonrpc") != "2.0" or type(identifier) not in (int, str)
                or not isinstance(method, str) or not isinstance(params, dict)):
            return rpc_error(None, -32600, "Invalid request", 400)
        meta = params.get("_meta")
        version = request.headers.get("mcp-protocol-version")
        if (not isinstance(meta, dict) or not version or version != meta.get("io.modelcontextprotocol/protocolVersion")
                or request.headers.get("mcp-method") != method):
            return rpc_error(identifier, -32020, "Request headers do not match", 400)
        if version != REVISION:
            return rpc_error(identifier, -32022, "Unsupported protocol version", 400,
                             data={"supported": [REVISION]})

        def dispatch():
            name = params.get("name")
            write = method == "tools/call" and isinstance(name, str) and name in WRITE_TOOLS
            author = None
            with transaction(write=write) as db:
                now = time()
                row = db.execute("""SELECT * FROM tokens WHERE hash=? AND kind='access'
                                 AND issuer=? AND resource=? AND expires>?""",
                                 (digest(authorization[7:]), origin, resource, now)).fetchone()
                if not row or row["client"] not in CLIENTS or row["driver"] not in DRIVERS:
                    return Response(status_code=401, headers={"WWW-Authenticate": challenge + ', error="invalid_token"'})
                scopes = current_scopes(db, row["driver"], row["client"], json.loads(row["grants"]))
                if (method == "tools/call" and isinstance(name, str) and name in REPORT_TOOLS and AUTHOR in scopes):
                    authority = (row["driver"], row["client"], scopes[AUTHOR])
                    if has_authority(db, authority):
                        author = authority
                response = authorized_result(db, now, row, scopes)
            if author and response.status_code == 200:
                # See changes committed while the tool request was in flight, outside its SQLite snapshot.
                with transaction() as db:
                    if not has_authority(db, author):
                        return permission_required(AUTHOR)
            return response

        def permission_required(scope):
            return rpc_error(identifier, -32000, "Permission required", 403, headers={
                "WWW-Authenticate": challenge + f', error="insufficient_scope", scope="{scope}"',
            })

        def authorized_result(db, now, row, scopes):
            if method == "tools/call":
                name = params.get("name")
                if not isinstance(name, str) or not name or request.headers.get("mcp-name") != name:
                    return rpc_error(identifier, -32020, "Tool header does not match", 400)
                required = TOOL_SCOPES.get(name)
                if required and required not in scopes:
                    return permission_required(required)
                if required == READ and not active_driver(db, row["driver"]):
                    return permission_required(READ)
                if name not in TOOLS:
                    return rpc_error(identifier, -32602, "Tool unavailable", 400)
                authority = (row["driver"], row["client"], scopes[required])
                arguments = params.get("arguments", {})
                if required == AUTHOR:
                    result = call_report(db, time, authority, name, arguments)
                else:
                    result = call_read(db, now, cursor_key(db), authority, name, arguments)
            elif not scopes or not active_driver(db, row["driver"]):
                return rpc_error(identifier, -32000, "Permission required", 403, headers={
                    "WWW-Authenticate": challenge + ', error="insufficient_scope"',
                })
            elif method == "server/discover":
                result = {"supportedVersions": [REVISION], "capabilities": {"tools": {}}}
            elif method == "tools/list":
                permitted = set(scopes)
                if AUTHOR in permitted and not has_authority(db, (row["driver"], row["client"], scopes[AUTHOR])):
                    permitted.remove(AUTHOR)
                result = {"tools": [tool.definition(name) for name, tool in TOOLS.items()
                                    if TOOL_SCOPES[name] in permitted]}
            elif method == "ping":
                result = {}
            else:
                return rpc_error(identifier, -32601, "Method not found", 404)
            result["resultType"] = "complete"
            result["_meta"] = {"io.modelcontextprotocol/serverInfo": {"name": "rafiq-local-mcp", "version": "0.1.0"}}
            return JSONResponse({"jsonrpc": "2.0", "id": identifier, "result": result})

        return await run_in_threadpool(dispatch)

    app.add_middleware(RecoveryGate, database=database)
    return app


def main():
    import uvicorn

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True, help="Path to the local synthetic database")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    app = create_app(f"http://127.0.0.1:{args.port}", args.database)
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, proxy_headers=False)


if __name__ == "__main__":
    main()
