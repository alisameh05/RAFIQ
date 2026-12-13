"""OAuth discovery, Inspector CORS, dynamic client registration, authorize and token routes on PostgreSQL."""

from base64 import urlsafe_b64encode
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from hmac import compare_digest
import html
import json
import re
from secrets import token_urlsafe
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Engine
from starlette.concurrency import run_in_threadpool

from fixture.mcp_pg_reports import AUTHOR

READ = "driving:read"
SCOPES = (READ, AUTHOR)
REQUEST_LIFETIME_SECONDS = 600
ACCESS_LIFETIME_SECONDS = 900
REFRESH_LIFETIME_SECONDS = 86400
PKCE_RE = re.compile(r"[A-Za-z0-9._~-]{43,128}")
CHALLENGE_RE = re.compile(r"[A-Za-z0-9_-]{43}")
INSPECTOR_ORIGINS = frozenset(("http://127.0.0.1:6274", "http://localhost:6274"))
TRUSTED_HTTPS_CALLBACK_HOSTS = frozenset(("claude.ai", "claude.com", "cursor.com"))


class DynamicClientRegistration(BaseModel):
    model_config = ConfigDict(extra="allow")

    client_name: str = Field(default="Local MCP Client", min_length=1, max_length=160)
    redirect_uris: list[str] = Field(min_length=1, max_length=10)
    token_endpoint_auth_method: str = "none"


def digest(value: str) -> str:
    return sha256(value.encode("utf-8")).hexdigest()


def _proof(verifier: str) -> str:
    return urlsafe_b64encode(sha256(verifier.encode("utf-8")).digest()).decode("ascii").rstrip("=")


def _oauth_error(code: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status)


async def limited_body(request: Request, limit: int = 32_768) -> bytes:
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
        return parse_qs((await limited_body(request, 16_384)).decode("utf-8"), max_num_fields=20)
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


def request_origin(request: Request, settings) -> str:
    forwarded_host = request.headers.get("x-forwarded-host", "").split(",")[0].strip()
    host = forwarded_host or request.headers.get("host", "").strip()
    if settings.mcp_public_origin and host == urlsplit(settings.mcp_public_origin).netloc:
        return settings.mcp_public_origin
    base = urlsplit(str(request.base_url))
    if (settings.local_fixture or settings.local_live) and base.scheme == "http" and base.hostname == "127.0.0.1":
        return f"http://{base.netloc}"
    return settings.api_origin


def apply_mcp_cors(settings, request: Request, response: Response) -> Response:
    origin = request.headers.get("origin", "")
    if (settings.local_fixture or settings.local_live) and origin in INSPECTOR_ORIGINS:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = (
            "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name"
        )
        response.headers["Vary"] = "Origin"
    return response


def current_scopes(connection, driver_id: UUID, client_id: str, token_grants: dict) -> dict[str, UUID]:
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
        "access_hash": digest(access_raw),
        "access_expires": now + timedelta(seconds=ACCESS_LIFETIME_SECONDS),
        "refresh_hash": digest(refresh_raw),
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


def _authorize_error_html(message: str) -> HTMLResponse:
    return HTMLResponse(
        f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MCP authorization · RAFIQ</title></head>
<body><main><h1>MCP authorization</h1><p role="alert">{html.escape(message)}</p></main></body></html>""",
        status_code=400,
    )


def register_oauth_routes(app: FastAPI, *, engine: Engine, settings) -> None:
    def _apply_mcp_cors(request: Request, response: Response) -> Response:
        return apply_mcp_cors(settings, request, response)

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
        origin = request_origin(request, settings)
        return _apply_mcp_cors(request, JSONResponse({
            "resource": origin + "/mcp",
            "authorization_servers": [origin],
            "scopes_supported": list(SCOPES),
            "bearer_methods_supported": ["header"],
        }))

    @app.get("/.well-known/oauth-authorization-server")
    def authorization_server(request: Request):
        origin = request_origin(request, settings)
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
            raw = json.loads(await limited_body(request, 16_384))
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
        origin = request_origin(request, settings)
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
        origin = request_origin(request, settings)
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
                        "code_hash": digest(code),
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
                    grants = current_scopes(connection, row["driver_id"], client_id, confirmed)
                    if not grants or grants.keys() != confirmed.keys():
                        return _oauth_error("invalid_grant")
                    return JSONResponse(_issue_tokens(
                        connection, row["driver_id"], client_id, origin, expected_resource, grants,
                    ))

                if grant_type == "refresh_token":
                    refresh_raw = _scalar(fields, "refresh_token")
                    if not refresh_raw:
                        return _oauth_error("invalid_grant")
                    refresh_hash = digest(refresh_raw)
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
                    grants = current_scopes(connection, row["driver_id"], client_id, dict(row["grants"] or {}))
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
