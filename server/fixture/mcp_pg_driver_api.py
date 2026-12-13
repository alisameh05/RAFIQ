"""Clerk-authenticated driver REST routes for D23 connections, D24 consent, and D17/D18 reports."""

from contextlib import contextmanager
from datetime import UTC
from hmac import compare_digest
import json
import re
from secrets import token_urlsafe
from typing import Annotated, Literal
from urllib.parse import urlencode, urlsplit
from uuid import UUID

from fastapi import FastAPI, Header, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text
from sqlalchemy.engine import Engine

from fixture.database import MCP_LIVE_SCHEMA_REVISIONS
from fixture.mcp_pg_exports import download_export, read_export, request_export
from fixture.mcp_pg_oauth import SCOPES, current_scopes, digest
from fixture.mcp_pg_reads import ReadProblem
from fixture.mcp_pg_reports import owner_job, owner_reports, owner_snapshot

TICKET_RE = re.compile(r"[A-Za-z0-9_-]{16,128}")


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


def _review_marker(session_id: str) -> str:
    return digest("report-review:" + session_id)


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


def register_driver_api_routes(app: FastAPI, *, engine: Engine, settings, verify_driver,
                               account_access, require_conditions, unavailable_problem, problem_factory,
                               cursor_key: bytes) -> None:
    local_fixture = settings.local_fixture
    registry_path = settings.benchmark_registry

    @contextmanager
    def driver_mcp_access(request: Request, authorization: str | None, *, exclusive: bool = False):
        identity = verify_driver(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings, exclusive=exclusive,
                            supported_revisions=MCP_LIVE_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_conditions(row, conditions)
            yield identity, connection, row["id"]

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
                current = current_scopes(connection, owner, row["client_id"], confirmed)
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
                "code_hash": digest(code_raw) if code_raw else None,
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
                current = current_scopes(connection, owner, row["client_id"], confirmed)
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
