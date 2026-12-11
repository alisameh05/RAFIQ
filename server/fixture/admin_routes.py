"""Dedicated FastAPI M09 administration entry, invitation, and TOTP MFA routes."""

from dataclasses import dataclass
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, FastAPI, Header, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy.engine import Engine

from fixture.adoption import Adoption, AdoptionRequest, resolve_adoption_from_db
from fixture.admin_auth import (
    AdminEntry, AdminInvite, AdminInviteCheck, AdminInviteInput, AdminInviteRedeem, AdminProblem,
    Enrollment, EnrollmentVerify, RecoveryCodes, RecoveryRedeem, SecondFactor, StaffChange, StaffPage,
    StaffPrincipal, admin_auth_tx, check_admin_invite, create_admin_invite, get_admin_entry, list_staff,
    put_staff_access, recover_admin_mfa, redeem_admin_invite, require_admin_context, reset_staff_mfa,
    start_admin_enrollment, verified_admin_clerk, verify_admin_enrollment, verify_admin_totp,
)
from fixture.admin_metrics import (
    Health, HealthWindow, admin_metrics_tx, get_release_readiness, get_service_health,
)


@dataclass(frozen=True)
class AdminEngines:
    auth: Engine
    metrics: Engine | None = None


def register_admin_routes(
    app: FastAPI,
    *,
    settings,
    admin_engines: AdminEngines | None,
) -> None:
    @app.exception_handler(AdminProblem)
    async def admin_problem_handler(request: Request, error: AdminProblem):
        payload = {
            "type": f"urn:rafiq:problem:{error.code}",
            "title": error.title,
            "status": error.status,
            "code": error.code,
            "requestId": request.state.request_id,
        }
        if error.field_errors:
            payload["errors"] = error.field_errors
        if error.extra:
            payload.update(error.extra)
        headers = {
            "Cache-Control": "private, no-store",
            "X-Request-Id": request.state.request_id,
        }
        if error.status == 401:
            headers["WWW-Authenticate"] = "Bearer"
        if error.headers:
            headers.update(error.headers)
        return JSONResponse(payload, status_code=error.status, media_type="application/problem+json", headers=headers)

    def require_engines() -> AdminEngines:
        if admin_engines is None:
            raise AdminProblem(503, "admin_unavailable", "Administration service is unavailable")
        return admin_engines

    def verify_clerk(request: Request, authorization: str | None):
        return verified_admin_clerk(
            authorization,
            web_origin=settings.web_origin,
            issuer=settings.issuer,
            jwt_key=settings.jwt_key,
            secret_key=settings.secret_key,
            provider=request.app.state.clerk,
        )

    router = APIRouter(prefix="/api/v1/admin", tags=["M09"])

    @router.get("/entry", operation_id="getAdminEntry", response_model=AdminEntry)
    def get_entry(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            return get_admin_entry(conn, identity)

    @router.get("/session", operation_id="getAdminSessionContext")
    def get_session_context(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            ctx = require_admin_context(conn, identity, request_id=request.state.request_id)
            return {
                "adminId": str(ctx.admin_id),
                "role": ctx.role,
                "permissions": sorted(ctx.effective_permissions),
                "freshMfa": ctx.fresh_mfa,
            }

    @router.post("/invitations/check", operation_id="checkAdminInvite", response_model=AdminInviteCheck)
    def post_check_invite(payload: AdminInviteRedeem, request: Request,
                          authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            return check_admin_invite(conn, identity, payload.invitationToken)

    @router.post("/invitations", operation_id="createAdminInvite", response_model=AdminInvite, status_code=201)
    def post_invite(payload: AdminInviteInput, request: Request,
                    authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            actor = require_admin_context(
                conn, identity, owner_only=True, require_fresh_mfa=True,
                request_id=request.state.request_id, audit_denied_action="admin_invite_create",
            )
            return create_admin_invite(conn, actor, payload, request_id=request.state.request_id)

    @router.post("/invitations/redemption", operation_id="redeemAdminInvite", response_model=AdminEntry)
    def post_redeem_invite(payload: AdminInviteRedeem, request: Request,
                           authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            return redeem_admin_invite(conn, identity, payload.invitationToken, request_id=request.state.request_id)

    @router.post("/mfa/enrollment", operation_id="startAdminEnrollment", response_model=Enrollment, status_code=201)
    def post_start_enrollment(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            return start_admin_enrollment(conn, identity, request_id=request.state.request_id)

    @router.post("/mfa/enrollment/verification", operation_id="verifyAdminEnrollment", response_model=RecoveryCodes)
    def post_verify_enrollment(payload: EnrollmentVerify, request: Request,
                               authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            return verify_admin_enrollment(
                conn, identity, payload.enrollmentId, payload.code, request_id=request.state.request_id,
            )

    @router.post("/mfa/verification", operation_id="verifyAdminTotp", status_code=204)
    def post_verify_totp(payload: SecondFactor, request: Request,
                         authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            verify_admin_totp(conn, identity, payload.code, request_id=request.state.request_id)
        return Response(status_code=204)

    def require_metrics_engine() -> Engine:
        engines = require_engines()
        if engines.metrics is None:
            raise AdminProblem(503, "admin_unavailable", "Administration metrics are unavailable")
        return engines.metrics

    @router.post("/mfa/recovery", operation_id="recoverAdminMfa", response_model=AdminEntry)
    def post_recover_mfa(payload: RecoveryRedeem, request: Request,
                         authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            return recover_admin_mfa(conn, identity, payload.code, request_id=request.state.request_id)

    @router.get("/staff", operation_id="listStaff", response_model=StaffPage)
    def get_staff(
        request: Request,
        cursor: Annotated[str | None, Query(min_length=1, max_length=512)] = None,
        limit: Annotated[int, Query(ge=1, le=100)] = 20,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            require_admin_context(
                conn, identity, owner_only=True,
                request_id=request.state.request_id, audit_denied_action="admin_staff_access_update",
            )
            return list_staff(conn, cursor=cursor, limit=limit)

    @router.put("/staff/{adminId}/access", operation_id="putStaffAccess", response_model=StaffPrincipal)
    def put_staff(
        adminId: UUID,
        payload: StaffChange,
        request: Request,
        if_match: Annotated[str | None, Header()] = None,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        expected_version: int | None = None
        if if_match:
            cleaned = if_match.strip().strip('"')
            if cleaned.startswith("v") and cleaned[1:].isdigit():
                expected_version = int(cleaned[1:])
            elif cleaned.isdigit():
                expected_version = int(cleaned)
        with admin_auth_tx(engines.auth) as conn:
            actor = require_admin_context(
                conn, identity, owner_only=True, require_fresh_mfa=True,
                request_id=request.state.request_id, audit_denied_action="admin_staff_access_update",
            )
            return put_staff_access(
                conn, actor, adminId, payload,
                expected_version=expected_version,
                request_id=request.state.request_id,
            )

    @router.post("/staff/{adminId}/mfa/reset", operation_id="resetStaffMfa", status_code=204)
    def post_reset_staff_mfa(
        adminId: UUID,
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            actor = require_admin_context(
                conn, identity, owner_only=True, require_fresh_mfa=True,
                request_id=request.state.request_id, audit_denied_action="admin_staff_mfa_reset",
            )
            reset_staff_mfa(conn, actor, adminId, request_id=request.state.request_id)
        return Response(status_code=204)

    @router.get("/health", operation_id="getServiceHealth", response_model=Health)
    def get_health(
        request: Request,
        window: Annotated[HealthWindow, Query()] = "24h",
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as auth_conn:
            require_admin_context(
                auth_conn,
                identity,
                required_permissions={"viewMetrics"},
                request_id=request.state.request_id,
                audit_denied_action="admin_access_denied",
            )
        metrics_engine = require_metrics_engine()
        with admin_metrics_tx(metrics_engine) as metrics_conn:
            return get_service_health(metrics_conn, window=window)

    @router.get("/release-readiness", operation_id="getReleaseReadiness")
    def get_readiness(
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as auth_conn:
            require_admin_context(
                auth_conn,
                identity,
                required_permissions={"viewMetrics"},
                request_id=request.state.request_id,
                audit_denied_action="admin_access_denied",
            )
        metrics_engine = require_metrics_engine()
        with admin_metrics_tx(metrics_engine) as metrics_conn:
            readiness = get_release_readiness(metrics_conn)
        return {
            "gates": [
                gate.model_dump(exclude={"supportingDetail"} if gate.supportingDetail is None else set())
                for gate in readiness.gates
            ]
        }

    @router.post("/adoption", operation_id="resolveAdoption", response_model=Adoption)
    def post_resolve_adoption(
        payload: AdoptionRequest,
        request: Request,
        response: Response,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            require_admin_context(
                conn,
                identity,
                required_permissions=("viewMetrics",),
                request_id=request.state.request_id,
                audit_denied_action="admin_adoption_read",
            )
            result = resolve_adoption_from_db(conn, payload)
        response.headers["Cache-Control"] = "private, no-store"
        return result

    app.include_router(router)
