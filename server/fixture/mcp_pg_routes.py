"""FastAPI Streamable HTTP /mcp on PostgreSQL, wiring the OAuth and driver REST route modules."""

import json

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.engine import Engine
from starlette.concurrency import run_in_threadpool

from fixture.mcp_pg_driver_api import register_driver_api_routes
from fixture.mcp_pg_oauth import (
    READ, apply_mcp_cors, current_scopes, digest, limited_body, register_oauth_routes, request_origin,
)
from fixture.mcp_pg_reads import READ_TOOLS, call_read, cursor_secret_bytes
from fixture.mcp_pg_reports import AUTHOR, REPORT_TOOLS, call_report

SUPPORTED_VERSIONS = ("2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26")
DEFAULT_REVISION = "2026-07-28"
TOOLS = READ_TOOLS | REPORT_TOOLS
TOOL_SCOPES = dict.fromkeys(READ_TOOLS, READ) | dict.fromkeys(REPORT_TOOLS, AUTHOR)


def _rpc_error(identifier, code: int, message: str, status: int, *, headers=None, data=None) -> JSONResponse:
    error: dict = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return JSONResponse({"jsonrpc": "2.0", "id": identifier, "error": error}, status_code=status, headers=headers)


def register_mcp_routes(app: FastAPI, *, engine: Engine, settings, verify_driver,
                        account_access, require_conditions, unavailable_problem, problem_factory):
    cursor_key = cursor_secret_bytes(settings.secret_key)
    local_fixture = settings.local_fixture
    registry_path = settings.benchmark_registry

    def _apply_mcp_cors(request: Request, response: Response) -> Response:
        return apply_mcp_cors(settings, request, response)

    register_oauth_routes(app, engine=engine, settings=settings)

    # Clerk-authenticated Driver REST API for D23, D24, D17, D18
    register_driver_api_routes(
        app, engine=engine, settings=settings, verify_driver=verify_driver,
        account_access=account_access, require_conditions=require_conditions,
        unavailable_problem=unavailable_problem, problem_factory=problem_factory, cursor_key=cursor_key,
    )

    # Streamable HTTP /mcp endpoint

    @app.api_route("/mcp", methods=["GET", "DELETE"])
    def unsupported_mcp_transport(request: Request):
        return _apply_mcp_cors(request, Response(status_code=405, headers={"Allow": "POST"}))

    @app.post("/mcp")
    async def mcp_rpc(request: Request):
        origin = request_origin(request, settings)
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
            body = json.loads(await limited_body(request, 65_536))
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
                        "hash": digest(token_raw), "issuer": origin, "resource": expected_resource,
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
            token_hash = digest(token_raw)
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
                scopes = current_scopes(connection, tok["driver_id"], tok["client_id"], dict(tok["grants"] or {}))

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
                    scopes = current_scopes(connection, tok["driver_id"], tok["client_id"], dict(tok["grants"] or {}))
                    if checked_scope not in scopes:
                        return permission_required(checked_scope)

            return response

        return _apply_mcp_cors(request, await run_in_threadpool(dispatch))
