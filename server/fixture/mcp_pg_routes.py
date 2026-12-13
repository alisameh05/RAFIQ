"""FastAPI OAuth, Streamable HTTP /mcp, D23/D24 consent, and D17/D18 report routes on PostgreSQL."""

from base64 import urlsafe_b64encode
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from hmac import compare_digest
import html
import json
import re
from secrets import token_urlsafe
from typing import Annotated, Literal
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID, uuid4

from fastapi import FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Engine
from starlette.concurrency import run_in_threadpool

from fixture.database import MCP_LIVE_SCHEMA_REVISIONS
from fixture.mcp_pg_exports import download_export, read_export, request_export
from fixture.mcp_pg_reads import READ_TOOLS, ReadProblem, call_read, cursor_secret_bytes
from fixture.mcp_pg_reports import (
    AUTHOR, REPORT_TOOLS, call_report, owner_job, owner_reports, owner_snapshot,
)

SUPPORTED_VERSIONS = ("2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26")
DEFAULT_REVISION = "2026-07-28"
READ = "driving:read"
SCOPES = (READ, AUTHOR)
TOOLS = READ_TOOLS | REPORT_TOOLS
TOOL_SCOPES = dict.fromkeys(READ_TOOLS, READ) | dict.fromkeys(REPORT_TOOLS, AUTHOR)
REQUEST_LIFETIME_SECONDS = 600
ACCESS_LIFETIME_SECONDS = 900
REFRESH_LIFETIME_SECONDS = 86400
PKCE_RE = re.compile(r"[A-Za-z0-9._~-]{43,128}")
CHALLENGE_RE = re.compile(r"[A-Za-z0-9_-]{43}")
TICKET_RE = re.compile(r"[A-Za-z0-9_-]{16,128}")
INSPECTOR_ORIGINS = frozenset(("http://127.0.0.1:6274", "http://localhost:6274"))
TRUSTED_HTTPS_CALLBACK_HOSTS = frozenset(("claude.ai", "claude.com", "cursor.com"))


class DynamicClientRegistration(BaseModel):
    model_config = ConfigDict(extra="allow")

    client_name: str = Field(default="Local MCP Client", min_length=1, max_length=160)
    redirect_uris: list[str] = Field(min_length=1, max_length=10)
    token_endpoint_auth_method: str = "none"


class ConsentDecisionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: Literal["allow", "decline"]
    attempt: int = Field(ge=0)
    scopes: list[Literal["driving:read", "reports:author"]] = Field(default_factory=list, max_length=2)


class ConsentResolveInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    attempt: int = Field(ge=0)


class ExportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    format: Literal["pdf", "docx"]


def _digest(value: str) -> str:
    return sha256(value.encode("utf-8")).hexdigest()


def _proof(verifier: str) -> str:
    return urlsafe_b64encode(sha256(verifier.encode("utf-8")).digest()).decode("ascii").rstrip("=")


def _oauth_error(code: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


def _rpc_error(identifier, code: int, message: str, status: int, *, headers=None, data=None) -> JSONResponse:
    error: dict = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return JSONResponse({"jsonrpc": "2.0", "id": identifier, "error": error}, status_code=status, headers=headers)


async def _limited_body(request: Request, limit: int = 32_768) -> bytes:
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            raise HTTPException(413)
    return bytes(body)


async def _form(request: Request) -> dict[str, list[str]]:
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/x-www-form-urlencoded":
        raise HTTPException(415)
    try:
        return parse_qs((await _limited_body(request, 16_384)).decode("utf-8"), max_num_fields=20)
    except ValueError:
        raise HTTPException(400, "Invalid form") from None


def _scalar(values: dict[str, list[str]], key: str) -> str:
    entries = values.get(key, [])
    return entries[0] if len(entries) == 1 else ""


def _valid_redirect_uri(uri: str, public_origin: str | None) -> bool:
    if not uri or len(uri) > 1024:
        return False
    parts = urlsplit(uri)
    if parts.fragment:
        return False
    if parts.scheme == "http" and parts.hostname in ("127.0.0.1", "localhost") and parts.port:
        return True
    if parts.scheme in ("cursor", "vscode") and parts.netloc:
        return True
    if parts.scheme == "https" and parts.hostname:
        if parts.hostname in TRUSTED_HTTPS_CALLBACK_HOSTS:
            return True
        if public_origin and f"https://{parts.netloc}" == public_origin:
            return True
    return False


def _request_origin(request: Request, settings) -> str:
    forwarded_host = request.headers.get("x-forwarded-host", "").split(",")[0].strip()
    host = forwarded_host or request.headers.get("host", "").strip()
    if settings.mcp_public_origin and host == urlsplit(settings.mcp_public_origin).netloc:
        return settings.mcp_public_origin
    base = urlsplit(str(request.base_url))
    if (settings.local_fixture or settings.local_live) and base.scheme == "http" and base.hostname == "127.0.0.1":
        return f"http://{base.netloc}"
    return settings.api_origin


def _current_scopes(connection, driver_id: UUID, client_id: str, token_grants: dict) -> dict[str, UUID]:
    rows = connection.execute(text("""
        SELECT scope, id FROM rafiq_fixture.mcp_grants
        WHERE driver_id = :driver AND client_id = :client
    """), {"driver": driver_id, "client": client_id}).mappings().all()
    return {
        row["scope"]: row["id"]
        for row in rows
        if token_grants.get(row["scope"]) == str(row["id"])
    }


def _issue_tokens(connection, driver_id: UUID, client_id: str, issuer: str, resource: str,
                  grants: dict[str, UUID]) -> dict:
    now = datetime.now(UTC)
    access_raw = token_urlsafe(32)
    refresh_raw = token_urlsafe(32)
    grant_map = {scope: str(grant_id) for scope, grant_id in grants.items()}
    connection.execute(text("""
        SELECT rafiq_fixture.mcp_store_tokens(
            :access_hash, :access_expires, :refresh_hash, :refresh_expires,
            :driver_id, :client_id, :issuer, :resource, CAST(:grants AS jsonb)
        )
    """), {
        "access_hash": _digest(access_raw),
        "access_expires": now + timedelta(seconds=ACCESS_LIFETIME_SECONDS),
        "refresh_hash": _digest(refresh_raw),
        "refresh_expires": now + timedelta(seconds=REFRESH_LIFETIME_SECONDS),
        "driver_id": driver_id,
        "client_id": client_id,
        "issuer": issuer,
        "resource": resource,
        "grants": json.dumps(grant_map),
    })
    return {
        "access_token": access_raw,
        "token_type": "Bearer",
        "expires_in": ACCESS_LIFETIME_SECONDS,
        "refresh_token": refresh_raw,
        "scope": " ".join(scope for scope in SCOPES if scope in grants),
    }


def _review_marker(session_id: str) -> str:
    return _digest("report-review:" + session_id)


def _authorize_error_html(message: str) -> HTMLResponse:
    return HTMLResponse(
        f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MCP authorization · RAFIQ</title></head>
<body><main><h1>MCP authorization</h1><p role="alert">{html.escape(message)}</p></main></body></html>""",
        status_code=400,
    )


def register_mcp_routes(app: FastAPI, *, engine: Engine, settings, verify_driver,
                        account_access, require_conditions, unavailable_problem, problem_factory):
    cursor_key = cursor_secret_bytes(settings.secret_key)
    local_fixture = settings.local_fixture
    registry_path = settings.benchmark_registry

    @contextmanager
    def driver_mcp_access(request: Request, authorization: str | None, *, exclusive: bool = False):
        identity = verify_driver(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings, exclusive=exclusive,
                            supported_revisions=MCP_LIVE_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_conditions(row, conditions)
            yield identity, connection, row["id"]

    def _apply_mcp_cors(request: Request, response: Response) -> Response:
        origin = request.headers.get("origin", "")
        if (settings.local_fixture or settings.local_live) and origin in INSPECTOR_ORIGINS:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            response.headers["Access-Control-Allow-Headers"] = (
                "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name"
            )
            response.headers["Vary"] = "Origin"
        return response

    @app.middleware("http")
    async def mcp_inspector_preflight(request: Request, call_next):
        path = request.url.path
        if (
            request.method == "OPTIONS"
            and (settings.local_fixture or settings.local_live)
            and request.headers.get("origin", "") in INSPECTOR_ORIGINS
            and (
                path == "/mcp"
                or path.startswith("/.well-known/")
                or path in ("/oauth/register", "/oauth/token")
            )
        ):
            return _apply_mcp_cors(request, Response(status_code=204))
        return await call_next(request)

    @app.options("/.well-known/oauth-protected-resource/mcp")
    @app.options("/.well-known/oauth-protected-resource")
    @app.options("/.well-known/oauth-authorization-server")
    @app.options("/oauth/register")
    @app.options("/oauth/token")
    @app.options("/mcp")
    def mcp_preflight(request: Request):
        return _apply_mcp_cors(request, Response(status_code=204))

    @app.get("/.well-known/oauth-protected-resource/mcp")
    @app.get("/.well-known/oauth-protected-resource")
    def protected_resource(request: Request):
        origin = _request_origin(request, settings)
        return _apply_mcp_cors(request, JSONResponse({
            "resource": origin + "/mcp",
            "authorization_servers": [origin],
            "scopes_supported": list(SCOPES),
            "bearer_methods_supported": ["header"],
        }))

    @app.get("/.well-known/oauth-authorization-server")
    def authorization_server(request: Request):
        origin = _request_origin(request, settings)
        return _apply_mcp_cors(request, JSONResponse({
            "issuer": origin,
            "authorization_endpoint": origin + "/oauth/authorize",
            "token_endpoint": origin + "/oauth/token",
            "registration_endpoint": origin + "/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "scopes_supported": list(SCOPES),
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "authorization_response_iss_parameter_supported": True,
        }))

    @app.post("/oauth/register")
    async def register_client(request: Request):
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            return _apply_mcp_cors(request, _oauth_error("invalid_client_metadata"))
        try:
            raw = json.loads(await _limited_body(request, 16_384))
            reg = DynamicClientRegistration.model_validate(raw)
        except (ValueError, ValidationError):
            return _apply_mcp_cors(request, _oauth_error("invalid_client_metadata"))
        if reg.token_endpoint_auth_method != "none" or (isinstance(raw, dict) and "client_secret" in raw):
            return _apply_mcp_cors(request, _oauth_error("invalid_client_metadata"))
        if not all(_valid_redirect_uri(uri, settings.mcp_public_origin) for uri in reg.redirect_uris):
            return _apply_mcp_cors(request, _oauth_error("invalid_redirect_uri"))

        client_id = f"https://rafiq-dynamic.local/clients/{uuid4().hex}"

        def persist():
            with engine.begin() as connection:
                connection.execute(text("""
                    SELECT rafiq_fixture.mcp_register_dynamic_client(:id, :name, CAST(:uris AS jsonb))
                """), {"id": client_id, "name": reg.client_name.strip(), "uris": json.dumps(reg.redirect_uris)})

        await run_in_threadpool(persist)
        return _apply_mcp_cors(request, JSONResponse({
            "client_id": client_id,
            "client_name": reg.client_name.strip(),
            "redirect_uris": reg.redirect_uris,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
        }, status_code=201))

    @app.get("/oauth/authorize")
    def authorize(request: Request):
        origin = _request_origin(request, settings)
        expected_resource = origin + "/mcp"
        fields = request.query_params
        if len(fields) != len(fields.multi_items()):
            return _authorize_error_html("This authorization request is invalid. Start again in your client.")

        client_id = fields.get("client_id", "")
        redirect_uri = fields.get("redirect_uri", "")
        state = fields.get("state", "")
        code_challenge = fields.get("code_challenge", "")
        raw_scope = fields.get("scope", "").strip()
        raw_resource = fields.get("resource")

        with engine.begin() as connection:
            client = connection.execute(text("""
                SELECT client_id, redirect_uris, is_dynamic
                FROM rafiq_fixture.mcp_clients
                WHERE client_id = :id
            """), {"id": client_id}).mappings().one_or_none()
            if client is None or redirect_uri not in (client["redirect_uris"] or []):
                return _authorize_error_html("This authorization request is invalid. Start again in your client.")

            if client["is_dynamic"]:
                resource = raw_resource if raw_resource is not None else expected_resource
                requested = raw_scope.split() if raw_scope else list(SCOPES)
            else:
                resource = raw_resource or ""
                requested = raw_scope.split()

            valid = (
                fields.get("response_type") == "code"
                and resource == expected_resource
                and fields.get("code_challenge_method") == "S256"
                and bool(CHALLENGE_RE.fullmatch(code_challenge))
                and 0 < len(state) <= 512
                and 0 < len(requested) == len(set(requested))
                and set(requested) <= set(SCOPES)
            )
            if not valid:
                return _authorize_error_html("This authorization request is invalid. Start again in your client.")

            ticket = token_urlsafe(24)
            created = connection.execute(text("""
                SELECT rafiq_fixture.mcp_create_oauth_request(
                    :ticket, :client_id, :redirect_uri, :state, :challenge,
                    :scopes, :issuer, :resource, :expires_at
                )
            """), {
                "ticket": ticket,
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "state": state,
                "challenge": code_challenge,
                "scopes": requested,
                "issuer": origin,
                "resource": expected_resource,
                "expires_at": datetime.now(UTC) + timedelta(seconds=REQUEST_LIFETIME_SECONDS),
            }).scalar_one()
            if not created:
                return _authorize_error_html("This authorization request is invalid. Start again in your client.")

        target = f"{settings.web_origin}/account/mcp-authorize?{urlencode({'ticket': ticket})}"
        return RedirectResponse(target, status_code=303)

    @app.post("/oauth/token")
    async def token(request: Request):
        origin = _request_origin(request, settings)
        expected_resource = origin + "/mcp"
        fields = await _form(request)
        if any(len(entries) != 1 for entries in fields.values()) or "client_secret" in fields:
            return _apply_mcp_cors(request, _oauth_error("invalid_request"))
        client_id = _scalar(fields, "client_id")
        raw_resource = _scalar(fields, "resource") if "resource" in fields else None
        grant_type = _scalar(fields, "grant_type")

        def exchange() -> JSONResponse:
            with engine.begin() as connection:
                client = connection.execute(text("""
                    SELECT client_id, is_dynamic FROM rafiq_fixture.mcp_clients WHERE client_id = :id
                """), {"id": client_id}).mappings().one_or_none()
                if client is None:
                    return _oauth_error("invalid_client")
                if client["is_dynamic"]:
                    target_resource = raw_resource if raw_resource is not None else expected_resource
                else:
                    target_resource = raw_resource or ""
                if target_resource != expected_resource:
                    return _oauth_error("invalid_target")

                if grant_type == "authorization_code":
                    code = _scalar(fields, "code")
                    verifier = _scalar(fields, "code_verifier")
                    redirect_uri = _scalar(fields, "redirect_uri")
                    if not code or not PKCE_RE.fullmatch(verifier):
                        return _oauth_error("invalid_grant")
                    row = connection.execute(text("""
                        SELECT * FROM rafiq_fixture.mcp_lookup_oauth_code(:code_hash, :client, :issuer, :resource)
                    """), {
                        "code_hash": _digest(code),
                        "client": client_id,
                        "issuer": origin,
                        "resource": expected_resource,
                    }).mappings().one_or_none()
                    if (not row or row["redirect_uri"] != redirect_uri
                            or not compare_digest(_proof(verifier), row["code_challenge"])):
                        return _oauth_error("invalid_grant")
                    consumed = connection.execute(
                        text("SELECT rafiq_fixture.mcp_consume_oauth_code(:ticket)"),
                        {"ticket": row["ticket"]},
                    ).scalar_one()
                    if not consumed:
                        return _oauth_error("invalid_grant")
                    connection.execute(
                        text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                        {"subject": row["clerk_subject"]},
                    )
                    confirmed = dict(row["confirmed_grants"] or {})
                    grants = _current_scopes(connection, row["driver_id"], client_id, confirmed)
                    if not grants or grants.keys() != confirmed.keys():
                        return _oauth_error("invalid_grant")
                    return JSONResponse(_issue_tokens(
                        connection, row["driver_id"], client_id, origin, expected_resource, grants,
                    ))

                if grant_type == "refresh_token":
                    refresh_raw = _scalar(fields, "refresh_token")
                    if not refresh_raw:
                        return _oauth_error("invalid_grant")
                    refresh_hash = _digest(refresh_raw)
                    row = connection.execute(text("""
                        SELECT * FROM rafiq_fixture.mcp_lookup_token(:hash, 'refresh', :issuer, :resource)
                    """), {
                        "hash": refresh_hash,
                        "issuer": origin,
                        "resource": expected_resource,
                    }).mappings().one_or_none()
                    if not row or row["client_id"] != client_id:
                        return _oauth_error("invalid_grant")
                    consumed = connection.execute(
                        text("SELECT rafiq_fixture.mcp_consume_refresh_token(:hash)"),
                        {"hash": refresh_hash},
                    ).scalar_one()
                    if not consumed:
                        return _oauth_error("invalid_grant")
                    connection.execute(
                        text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                        {"subject": row["clerk_subject"]},
                    )
                    grants = _current_scopes(connection, row["driver_id"], client_id, dict(row["grants"] or {}))
                    if "scope" in fields:
                        narrowed = set(_scalar(fields, "scope").split())
                        if not narrowed or not narrowed <= grants.keys():
                            return _oauth_error("invalid_scope")
                        grants = {scope: grants[scope] for scope in narrowed}
                    if not grants:
                        return _oauth_error("invalid_grant")
                    return JSONResponse(_issue_tokens(
                        connection, row["driver_id"], client_id, origin, expected_resource, grants,
                    ))

                return _oauth_error("unsupported_grant_type")

        return _apply_mcp_cors(request, await run_in_threadpool(exchange))

    # Clerk-authenticated Driver REST API for D23, D24, D17, D18

    @app.get("/api/v1/connections/mcp", operation_id="getMcpConnections")
    def get_mcp_connections(request: Request, authorization: Annotated[str | None, Header()] = None):
        with driver_mcp_access(request, authorization) as (_, connection, owner):
            rows = connection.execute(text("""
                SELECT g.id, g.client_id, c.client_name, g.scope, g.granted_at
                FROM rafiq_fixture.mcp_grants AS g
                JOIN rafiq_fixture.mcp_clients AS c ON c.client_id = g.client_id
                WHERE g.driver_id = :owner
                ORDER BY g.client_id, g.scope
            """), {"owner": owner}).mappings().all()
        return {
            "endpoint": settings.api_origin + "/mcp",
            "tunnelEndpoint": (settings.mcp_public_origin + "/mcp") if settings.mcp_public_origin else None,
            "availableScopes": list(SCOPES),
            "grants": [
                {
                    "grantId": str(row["id"]),
                    "clientId": row["client_id"],
                    "clientName": row["client_name"],
                    "scope": row["scope"],
                    "grantedAt": row["granted_at"].astimezone(UTC).isoformat(),
                }
                for row in rows
            ],
        }

    @app.delete("/api/v1/connections/mcp/grants/{grant_id}", operation_id="revokeMcpGrant", status_code=204)
    def delete_mcp_grant(grant_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        try:
            grant_uuid = UUID(grant_id)
        except ValueError:
            raise problem_factory(404, "resource_unavailable", "Grant unavailable") from None
        with driver_mcp_access(request, authorization, exclusive=True) as (_, connection, owner):
            deleted = connection.execute(text("""
                DELETE FROM rafiq_fixture.mcp_grants
                WHERE id = :id AND driver_id = :owner
                RETURNING id
            """), {"id": grant_uuid, "owner": owner}).scalar_one_or_none()
            if deleted is None:
                raise problem_factory(404, "resource_unavailable", "Grant unavailable")
        return Response(status_code=204)

    def _serialize_consent_row(connection, row) -> dict:
        confirmed = dict(row["confirmed_grants"] or {}) if row["decision"] else {}
        return {
            "ticket": row["ticket"],
            "clientId": row["client_id"],
            "clientName": row["client_name"],
            "clientHost": urlsplit(row["client_id"]).hostname or row["client_id"],
            "redirectUri": row["redirect_uri"],
            "requestedScopes": [scope for scope in SCOPES if scope in (row["requested_scopes"] or [])],
            "attempt": int(row["attempt"]),
            "decision": row["decision"],
            "confirmedScopes": [scope for scope in SCOPES if scope in confirmed],
            "hasCode": bool(row["has_code"]),
            "expiresAt": row["expires_at"].astimezone(UTC).isoformat(),
        }

    @app.get("/api/v1/mcp/consent/{ticket}", operation_id="getMcpConsent")
    def get_mcp_consent(ticket: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        if not TICKET_RE.fullmatch(ticket):
            raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
        with driver_mcp_access(request, authorization, exclusive=True) as (identity, connection, owner):
            row = connection.execute(text("""
                SELECT * FROM rafiq_fixture.mcp_bind_oauth_request(:ticket, :owner, :session)
            """), {"ticket": ticket, "owner": owner, "session": identity.session_id}).mappings().one_or_none()
            if row is None:
                raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
            if row["decision"] == "allow":
                confirmed = dict(row["confirmed_grants"] or {})
                current = _current_scopes(connection, owner, row["client_id"], confirmed)
                if row["has_code"] and current.keys() != confirmed.keys():
                    raise problem_factory(409, "mcp_permissions_changed",
                                          "Permissions changed before returning to the client")
            return _serialize_consent_row(connection, row)

    @app.post("/api/v1/mcp/consent/{ticket}/resolve", operation_id="resolveMcpConsent")
    def post_mcp_consent_resolve(ticket: str, body: ConsentResolveInput, request: Request,
                                 authorization: Annotated[str | None, Header()] = None):
        if not TICKET_RE.fullmatch(ticket):
            raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
        with driver_mcp_access(request, authorization, exclusive=True) as (identity, connection, owner):
            res = connection.execute(text("""
                SELECT * FROM rafiq_fixture.mcp_bump_oauth_attempt(:ticket, :owner, :session, :attempt)
            """), {
                "ticket": ticket, "owner": owner, "session": identity.session_id, "attempt": body.attempt,
            }).mappings().one()
            if res["outcome"] == "unavailable":
                raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
            if res["outcome"] == "decided":
                return Response(status_code=204)
            if res["outcome"] == "conflict":
                raise problem_factory(409, "mcp_consent_conflict", "Consent attempt conflicted")
            return {"attempt": int(res["attempt"])}

    @app.post("/api/v1/mcp/consent/{ticket}", operation_id="decideMcpConsent")
    def post_mcp_consent_decision(ticket: str, body: ConsentDecisionInput, request: Request,
                                  authorization: Annotated[str | None, Header()] = None):
        if not TICKET_RE.fullmatch(ticket):
            raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
        with driver_mcp_access(request, authorization, exclusive=True) as (identity, connection, owner):
            row = connection.execute(text("""
                SELECT * FROM rafiq_fixture.mcp_bind_oauth_request(:ticket, :owner, :session)
            """), {"ticket": ticket, "owner": owner, "session": identity.session_id}).mappings().one_or_none()
            if row is None:
                raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
            if row["decision"]:
                return _serialize_consent_row(connection, row)

            selected = list(dict.fromkeys(body.scopes)) if body.decision == "allow" else []
            requested = set(row["requested_scopes"] or [])
            if body.decision == "allow" and (not selected or not set(selected) <= requested):
                raise problem_factory(422, "validation_failed", "Choose at least one requested permission, or decline")

            code_raw = token_urlsafe(32) if selected else None
            outcome = connection.execute(text("""
                SELECT rafiq_fixture.mcp_decide_oauth_request(
                    :ticket, :owner, :session, :attempt, :decision,
                    CAST(:grants AS jsonb), :code_hash
                )
            """), {
                "ticket": ticket,
                "owner": owner,
                "session": identity.session_id,
                "attempt": body.attempt,
                "decision": body.decision,
                "grants": json.dumps({}),
                "code_hash": _digest(code_raw) if code_raw else None,
            }).scalar_one()
            if outcome == "unavailable":
                raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
            if outcome in ("conflict", "already_decided"):
                raise problem_factory(409, "mcp_consent_conflict", "Consent attempt conflicted")

            if selected:
                for scope in selected:
                    connection.execute(text("""
                        INSERT INTO rafiq_fixture.mcp_grants (driver_id, client_id, scope)
                        VALUES (:owner, :client, :scope)
                        ON CONFLICT (driver_id, client_id, scope) DO NOTHING
                    """), {"owner": owner, "client": row["client_id"], "scope": scope})
                rows = connection.execute(text("""
                    SELECT scope, id FROM rafiq_fixture.mcp_grants
                    WHERE driver_id = :owner AND client_id = :client AND scope = ANY(:scopes)
                """), {"owner": owner, "client": row["client_id"], "scopes": selected}).mappings().all()
                grants_map = {r["scope"]: str(r["id"]) for r in rows}
                connection.execute(text("""
                    SELECT rafiq_fixture.mcp_bind_confirmed_grants(:ticket, :owner, CAST(:grants AS jsonb))
                """), {"ticket": ticket, "owner": owner, "grants": json.dumps(grants_map)})

            refreshed = connection.execute(text("""
                SELECT * FROM rafiq_fixture.mcp_bind_oauth_request(:ticket, :owner, :session)
            """), {"ticket": ticket, "owner": owner, "session": identity.session_id}).mappings().one()
            payload = _serialize_consent_row(connection, refreshed)
            query: dict[str, str] = {"state": refreshed["state"], "iss": refreshed["issuer"]}
            if body.decision == "decline":
                query["error"] = "access_denied"
            elif code_raw:
                query["code"] = code_raw
            separator = "&" if "?" in refreshed["redirect_uri"] else "?"
            payload["returnUrl"] = refreshed["redirect_uri"] + separator + urlencode(query)
            return payload

    @app.post("/api/v1/mcp/consent/{ticket}/return", operation_id="returnMcpConsent")
    def post_mcp_consent_return(ticket: str, request: Request,
                                authorization: Annotated[str | None, Header()] = None):
        if not TICKET_RE.fullmatch(ticket):
            raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
        with driver_mcp_access(request, authorization) as (identity, connection, owner):
            row = connection.execute(text("""
                SELECT * FROM rafiq_fixture.mcp_bind_oauth_request(:ticket, :owner, :session)
            """), {"ticket": ticket, "owner": owner, "session": identity.session_id}).mappings().one_or_none()
            if row is None or not row["decision"]:
                raise problem_factory(404, "resource_unavailable", "Authorization request unavailable")
            if row["decision"] == "allow":
                confirmed = dict(row["confirmed_grants"] or {})
                current = _current_scopes(connection, owner, row["client_id"], confirmed)
                if not row["has_code"] or current.keys() != confirmed.keys():
                    raise problem_factory(409, "mcp_permissions_changed",
                                          "Permissions changed before returning to the client")
            return {"status": "ready", "redirectUri": row["redirect_uri"]}

    @app.get("/api/v1/reports", operation_id="listReports")
    def get_reports_list(request: Request, authorization: Annotated[str | None, Header()] = None,
                         cursor: str | None = Query(default=None, max_length=512),
                         limit: int = Query(default=25, ge=1, le=100)):
        with driver_mcp_access(request, authorization) as (_, connection, owner):
            args: dict = {"limit": limit}
            if cursor:
                args["cursor"] = cursor
            try:
                return owner_reports(
                    connection, owner, cursor_key, args,
                    local_fixture=local_fixture, registry_path=registry_path,
                )
            except ReadProblem:
                raise problem_factory(400, "invalid_cursor", "Report page unavailable") from None

    @app.get("/api/v1/report-jobs/{job_id}", operation_id="getReportJob")
    def get_report_job_status(job_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        try:
            job_uuid = UUID(job_id)
        except ValueError:
            raise problem_factory(404, "resource_unavailable", "Report job unavailable") from None
        with driver_mcp_access(request, authorization) as (_, connection, owner):
            result = owner_job(
                connection, owner, job_uuid,
                local_fixture=local_fixture, registry_path=registry_path,
            )
            if result is None:
                raise problem_factory(404, "resource_unavailable", "Report job unavailable")
            return result

    @app.get("/api/v1/reports/{report_id}", operation_id="getReport")
    def get_report_detail(report_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        try:
            report_uuid = UUID(report_id)
        except ValueError:
            raise problem_factory(404, "resource_unavailable", "Report unavailable") from None
        with driver_mcp_access(request, authorization) as (identity, connection, owner):
            status, snapshot, terminal_state, expires = owner_snapshot(
                connection, owner, report_uuid,
                local_fixture=local_fixture, registry_path=registry_path,
            )
            if status != 200 or snapshot is None or expires is None:
                if status == 503:
                    raise unavailable_problem()
                code = "report_expired" if terminal_state == "expired" else "report_withdrawn" if terminal_state == "withdrawn" else "resource_unavailable"
                raise problem_factory(404, code, "Report unavailable")
            return JSONResponse(
                snapshot | {"expiresAt": expires.astimezone(UTC).isoformat()},
                headers={"X-RAFIQ-Review": _review_marker(identity.session_id)},
            )

    @app.post("/api/v1/reports/{report_id}/exports", operation_id="requestReportExport")
    def post_report_export(report_id: str, selection: ExportRequest, request: Request,
                           idempotency_key: Annotated[UUID, Header()],
                           authorization: Annotated[str | None, Header()] = None):
        try:
            report_uuid = UUID(report_id)
        except ValueError:
            raise problem_factory(404, "resource_unavailable", "Report unavailable") from None
        with driver_mcp_access(request, authorization, exclusive=True) as (identity, connection, owner):
            marker = _review_marker(identity.session_id)
            review_header = request.headers.get("x-rafiq-review")
            if review_header is not None and not compare_digest(review_header, marker):
                raise problem_factory(404, "resource_unavailable", "Report unavailable")
            status, payload = request_export(
                connection, owner, identity.session_id, report_uuid, selection.format, idempotency_key,
                local_fixture=local_fixture, registry_path=registry_path,
            )
            return JSONResponse(payload, status_code=status, headers={"Retry-After": "1"} if status == 202 else None)

    @app.get("/api/v1/reports/{report_id}/exports/{export_id}", operation_id="getReportExport")
    def get_report_export_status(report_id: str, export_id: str, request: Request,
                                 request_key: UUID | None = Query(default=None, alias="requestKey"),
                                 authorization: Annotated[str | None, Header()] = None):
        try:
            report_uuid = UUID(report_id)
            export_uuid = UUID(export_id)
        except ValueError:
            raise problem_factory(404, "resource_unavailable", "Report export unavailable") from None
        with driver_mcp_access(request, authorization) as (identity, connection, owner):
            result = read_export(
                connection, owner, identity.session_id, report_uuid, export_uuid, request_key,
                local_fixture=local_fixture, registry_path=registry_path,
            )
            return JSONResponse(
                result,
                headers={"Retry-After": "1"} if result["job"]["state"] in {"queued", "processing"} else None,
            )

    @app.get("/api/v1/reports/{report_id}/exports/{export_id}/downloads/{download_id}",
             operation_id="downloadReportExport")
    def get_report_export_download(report_id: str, export_id: str, download_id: str, request: Request,
                                   authorization: Annotated[str | None, Header()] = None):
        try:
            report_uuid = UUID(report_id)
            export_uuid = UUID(export_id)
        except ValueError:
            return Response(status_code=404)
        with driver_mcp_access(request, authorization) as (identity, connection, owner):
            return download_export(
                connection, owner, identity.session_id, report_uuid, export_uuid, download_id,
                request.headers.getlist("range"),
                local_fixture=local_fixture, registry_path=registry_path,
            )

    # Streamable HTTP /mcp endpoint

    @app.api_route("/mcp", methods=["GET", "DELETE"])
    def unsupported_mcp_transport(request: Request):
        return _apply_mcp_cors(request, Response(status_code=405, headers={"Allow": "POST"}))

    @app.post("/mcp")
    async def mcp_rpc(request: Request):
        origin = _request_origin(request, settings)
        expected_resource = origin + "/mcp"
        challenge = f'Bearer resource_metadata="{origin}/.well-known/oauth-protected-resource/mcp"'

        authorization = request.headers.get("authorization", "")
        if not authorization.startswith("Bearer "):
            return _apply_mcp_cors(request, Response(status_code=401, headers={"WWW-Authenticate": challenge}))
        token_raw = authorization[7:].strip()
        if not token_raw:
            return _apply_mcp_cors(request, Response(
                status_code=401, headers={"WWW-Authenticate": challenge + ', error="invalid_token"'},
            ))

        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            return _apply_mcp_cors(request, Response(status_code=415))
        accepted = {entry.strip().split(";")[0].lower() for entry in request.headers.get("accept", "").split(",") if entry.strip()}
        has_strict_headers = "mcp-method" in request.headers or "mcp-name" in request.headers
        if has_strict_headers:
            if not {"application/json", "text/event-stream"} <= accepted:
                return _apply_mcp_cors(request, Response(status_code=406))
        elif accepted and not ({"application/json", "*/*"} & accepted):
            return _apply_mcp_cors(request, Response(status_code=406))

        try:
            body = json.loads(await _limited_body(request, 65_536))
        except (ValueError, UnicodeError):
            return _apply_mcp_cors(request, _rpc_error(None, -32700, "Parse error", 400))
        if not isinstance(body, dict):
            return _apply_mcp_cors(request, _rpc_error(None, -32600, "Invalid request", 400))

        identifier = body.get("id")
        method = body.get("method")
        params = body.get("params") if body.get("params") is not None else {}
        if body.get("jsonrpc") != "2.0" or not isinstance(method, str) or not isinstance(params, dict):
            return _apply_mcp_cors(request, _rpc_error(identifier, -32600, "Invalid request", 400))

        if method.startswith("notifications/") and identifier is None:
            # Verify bearer token is currently valid even for notifications.
            def verify_only():
                with engine.begin() as connection:
                    row = connection.execute(text("""
                        SELECT driver_id FROM rafiq_fixture.mcp_lookup_token(:hash, 'access', :issuer, :resource)
                    """), {
                        "hash": _digest(token_raw), "issuer": origin, "resource": expected_resource,
                    }).mappings().one_or_none()
                    return row is not None
            ok = await run_in_threadpool(verify_only)
            if not ok:
                return _apply_mcp_cors(request, Response(
                    status_code=401, headers={"WWW-Authenticate": challenge + ', error="invalid_token"'},
                ))
            return _apply_mcp_cors(request, Response(status_code=202))

        if type(identifier) not in (int, str):
            return _apply_mcp_cors(request, _rpc_error(None, -32600, "Invalid request", 400))

        meta = params.get("_meta")
        header_version = request.headers.get("mcp-protocol-version")
        strict_client = has_strict_headers or (isinstance(meta, dict) and "io.modelcontextprotocol/protocolVersion" in meta)
        if strict_client:
            if (not isinstance(meta, dict) or not header_version
                    or header_version != meta.get("io.modelcontextprotocol/protocolVersion")
                    or request.headers.get("mcp-method") != method):
                return _apply_mcp_cors(request, _rpc_error(identifier, -32020, "Request headers do not match", 400))
            if header_version != DEFAULT_REVISION:
                return _apply_mcp_cors(request, _rpc_error(
                    identifier, -32022, "Unsupported protocol version", 400,
                    data={"supported": [DEFAULT_REVISION]},
                ))
        elif header_version and header_version not in SUPPORTED_VERSIONS:
            return _apply_mcp_cors(request, _rpc_error(
                identifier, -32022, "Unsupported protocol version", 400,
                data={"supported": list(SUPPORTED_VERSIONS)},
            ))

        def permission_required(scope: str | None = None) -> JSONResponse:
            suffix = f', error="insufficient_scope", scope="{scope}"' if scope else ', error="insufficient_scope"'
            return _rpc_error(identifier, -32000, "Permission required", 403, headers={
                "WWW-Authenticate": challenge + suffix,
            })

        def dispatch() -> Response:
            tool_name = params.get("name")
            token_hash = _digest(token_raw)
            checked_scope: str | None = None
            response: Response | None = None

            with engine.begin() as connection:
                tok = connection.execute(text("""
                    SELECT * FROM rafiq_fixture.mcp_lookup_token(:hash, 'access', :issuer, :resource)
                """), {
                    "hash": token_hash, "issuer": origin, "resource": expected_resource,
                }).mappings().one_or_none()
                if tok is None:
                    return Response(
                        status_code=401,
                        headers={"WWW-Authenticate": challenge + ', error="invalid_token"'},
                    )
                connection.execute(
                    text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                    {"subject": tok["clerk_subject"]},
                )
                scopes = _current_scopes(connection, tok["driver_id"], tok["client_id"], dict(tok["grants"] or {}))

                if not scopes:
                    return permission_required()

                if method == "initialize":
                    requested_proto = params.get("protocolVersion")
                    negotiated = requested_proto if requested_proto in SUPPORTED_VERSIONS else DEFAULT_REVISION
                    result = {
                        "protocolVersion": negotiated,
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "rafiq-local-mcp", "version": "1.0.0"},
                    }
                    return JSONResponse({"jsonrpc": "2.0", "id": identifier, "result": result})

                if method == "server/discover":
                    result = {"supportedVersions": [DEFAULT_REVISION], "capabilities": {"tools": {}}}
                elif method == "ping":
                    result = {}
                elif method == "tools/list":
                    result = {
                        "tools": [
                            tool.definition(name)
                            for name, tool in TOOLS.items()
                            if TOOL_SCOPES[name] in scopes
                        ],
                    }
                elif method == "tools/call":
                    if not isinstance(tool_name, str) or not tool_name:
                        return _rpc_error(identifier, -32020, "Tool header does not match", 400)
                    if strict_client and request.headers.get("mcp-name") != tool_name:
                        return _rpc_error(identifier, -32020, "Tool header does not match", 400)
                    required = TOOL_SCOPES.get(tool_name)
                    if required and required not in scopes:
                        return permission_required(required)
                    if tool_name not in TOOLS:
                        return _rpc_error(identifier, -32602, "Tool unavailable", 400)
                    checked_scope = required
                    authority = (tok["driver_id"], tok["client_id"], scopes[required])
                    arguments = params.get("arguments", {})
                    if required == AUTHOR:
                        result = call_report(
                            connection, authority, tool_name, arguments,
                            local_fixture=local_fixture, registry_path=registry_path,
                        )
                    else:
                        result = call_read(connection, cursor_key, authority, tool_name, arguments)
                else:
                    return _rpc_error(identifier, -32601, "Method not found", 404)

                result["resultType"] = "complete"
                result["_meta"] = {"io.modelcontextprotocol/serverInfo": {"name": "rafiq-local-mcp", "version": "1.0.0"}}
                response = JSONResponse({"jsonrpc": "2.0", "id": identifier, "result": result})

            # Post-commit live authority check before releasing bytes for tools/call.
            if checked_scope is not None and response is not None and response.status_code == 200:
                with engine.begin() as connection:
                    tok = connection.execute(text("""
                        SELECT * FROM rafiq_fixture.mcp_lookup_token(:hash, 'access', :issuer, :resource)
                    """), {
                        "hash": token_hash, "issuer": origin, "resource": expected_resource,
                    }).mappings().one_or_none()
                    if tok is None:
                        return Response(
                            status_code=401,
                            headers={"WWW-Authenticate": challenge + ', error="invalid_token"'},
                        )
                    connection.execute(
                        text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                        {"subject": tok["clerk_subject"]},
                    )
                    scopes = _current_scopes(connection, tok["driver_id"], tok["client_id"], dict(tok["grants"] or {}))
                    if checked_scope not in scopes:
                        return permission_required(checked_scope)

            return response

        return _apply_mcp_cors(request, await run_in_threadpool(dispatch))
