"""Dedicated FastAPI M09 administration entry, invitation, and TOTP MFA routes."""

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, FastAPI, Header, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy.engine import Engine

from fixture.adoption import Adoption, AdoptionRequest, resolve_adoption_from_db
from fixture.admin_audit import (
    AuditOptions, AuditOutcome, AuditPage, list_admin_audit, list_admin_audit_options,
)
from fixture.admin_auth import (
    AdminEntry, AdminInvite, AdminInviteCheck, AdminInviteInput, AdminInviteRedeem, AdminProblem,
    Enrollment, EnrollmentVerify, RecoveryCodes, RecoveryRedeem, SecondFactor, StaffChange, StaffPage,
    StaffPrincipal, admin_auth_tx, check_admin_invite, create_admin_invite, enforce_rate_limit,
    get_admin_entry, list_staff, put_staff_access, recover_admin_mfa, redeem_admin_invite,
    require_admin_context, reset_staff_mfa, start_admin_enrollment, verified_admin_clerk,
    verify_admin_enrollment, verify_admin_totp,
)
from fixture.admin_metrics import (
    Health, HealthWindow, admin_metrics_tx, get_release_readiness, get_service_health,
)
from fixture.admin_support import (
    ResendSupportMessenger, SupportAccount, SupportLifecycle, SupportLookup, SupportMessage, SupportMessageStatus,
    _dispatch_clerk_support_message, commit_account_lifecycle, fail_account_lifecycle,
    finalize_support_message, lookup_supported_account, prepare_account_lifecycle,
    prepare_support_message, sync_clerk_lifecycle,
)


@dataclass(frozen=True)
class AdminEngines:
    auth: Engine
    support: Engine | None = None
    metrics: Engine | None = None


def register_admin_routes(
    app: FastAPI,
    *,
    settings,
    admin_engines: AdminEngines | None,
    on_lifecycle_change: Callable[[UUID, str, Literal["suspend", "reinstate"]], None] | None = None,
    support_messenger: ResendSupportMessenger | None = None,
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

    authorize = partial(require_admin_context, password_only=settings.admin_password_only)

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
            return get_admin_entry(conn, identity, password_only=settings.admin_password_only)

    @router.get("/session", operation_id="getAdminSessionContext")
    def get_session_context(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            ctx = authorize(conn, identity, request_id=request.state.request_id)
            return {
                "adminId": str(ctx.admin_id),
                "role": ctx.role,
                "permissions": sorted(ctx.effective_permissions),
                "freshMfa": ctx.fresh_mfa and not settings.admin_password_only,
                **({"passwordOnly": True} if settings.admin_password_only else {}),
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
            actor = authorize(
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
            authorize(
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
            actor = authorize(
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
            actor = authorize(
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
            authorize(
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
            authorize(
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

    def require_support_engine():
        engines = require_engines()
        if engines.support is None:
            raise AdminProblem(503, "admin_unavailable", "Account support service is unavailable")
        return engines

    @router.post("/support/accounts/lookup", operation_id="lookupSupportedAccount", response_model=SupportAccount)
    def post_lookup_supported_account(
        payload: SupportLookup,
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_support_engine()
        with admin_auth_tx(engines.auth) as conn:
            actor = authorize(
                conn,
                identity,
                required_permissions=("accountSupport",),
                request_id=request.state.request_id,
                audit_denied_action="admin_support_lookup",
            )
            return lookup_supported_account(
                conn,
                engines.support,
                actor,
                payload,
                request_id=request.state.request_id,
            )

    @router.post(
        "/support/accounts/{account_id}/messages",
        operation_id="sendSupportMessage",
        response_model=SupportMessageStatus,
        status_code=202,
    )
    def post_send_support_message(
        account_id: UUID,
        payload: SupportMessage,
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_support_engine()
        with admin_auth_tx(engines.auth) as conn:
            actor = authorize(
                conn,
                identity,
                required_permissions=("accountSupport",),
                request_id=request.state.request_id,
                audit_denied_action="admin_support_message",
            )
            # local-live sends real email, so it fails closed before recording intent without
            # an approved Resend sender and recipient allowlist.
            if settings.local_live and (support_messenger is None or not support_messenger.configured):
                raise AdminProblem(503, "support_messaging_unavailable", "Support email is not configured")
            registered_email, already_accepted = prepare_support_message(
                conn,
                engines.support,
                actor,
                account_id=account_id,
                kind=payload.kind,
                idempotency_key=idempotency_key,
                request_id=request.state.request_id,
            )
        if already_accepted:
            return SupportMessageStatus(state="accepted")
        assert registered_email is not None
        assert idempotency_key is not None
        succeeded = False
        try:
            if settings.local_live:
                assert support_messenger is not None
                support_messenger.send(
                    registered_email=registered_email,
                    kind=payload.kind,
                    provider_key=f"support/{actor.admin_id}/{idempotency_key}",
                )
            else:
                _dispatch_clerk_support_message(
                    request.app.state.clerk,
                    secret_key=settings.secret_key,
                    registered_email=registered_email,
                    kind=payload.kind,
                    idempotency_key=idempotency_key,
                )
            succeeded = True
        finally:
            with admin_auth_tx(engines.auth) as conn:
                finalize_support_message(
                    conn,
                    actor,
                    account_id=account_id,
                    kind=payload.kind,
                    idempotency_key=idempotency_key,
                    request_id=request.state.request_id,
                    succeeded=succeeded,
                )
        return SupportMessageStatus(state="accepted")

    @router.put(
        "/support/accounts/{account_id}/status",
        operation_id="changeAccountLifecycle",
        response_model=SupportAccount,
    )
    def put_account_lifecycle(
        account_id: UUID,
        payload: SupportLifecycle,
        request: Request,
        authorization: Annotated[str | None, Header()] = None,
        idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        denied_action = "admin_support_suspend" if payload.action == "suspend" else "admin_support_reinstate"
        with admin_auth_tx(engines.auth) as conn:
            actor = authorize(
                conn,
                identity,
                required_permissions=("accountSupport", "suspension"),
                require_fresh_mfa=True,
                request_id=request.state.request_id,
                audit_denied_action=denied_action,
            )
            clerk_subject, cached_account = prepare_account_lifecycle(
                conn,
                actor,
                account_id=account_id,
                payload=payload,
                idempotency_key=idempotency_key,
                request_id=request.state.request_id,
            )
        if cached_account is not None:
            return cached_account
        assert clerk_subject is not None
        try:
            provider_revision = sync_clerk_lifecycle(
                request.app.state.clerk,
                secret_key=settings.secret_key,
                clerk_subject=clerk_subject,
                action=payload.action,
            )
        except AdminProblem as err:
            with admin_auth_tx(engines.auth) as conn:
                fail_account_lifecycle(
                    conn,
                    actor,
                    account_id=account_id,
                    action=payload.action,
                    reason_code="not_found" if err.status == 404 else payload.reasonCode,
                    idempotency_key=idempotency_key,
                    request_id=request.state.request_id,
                )
            raise
        with admin_auth_tx(engines.auth) as conn:
            updated_account, subject = commit_account_lifecycle(
                conn,
                actor,
                account_id=account_id,
                payload=payload,
                provider_revision=provider_revision,
                idempotency_key=idempotency_key,
                request_id=request.state.request_id,
            )
        if on_lifecycle_change is not None:
            on_lifecycle_change(account_id, subject, payload.action)
        return updated_account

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
            authorize(
                conn,
                identity,
                required_permissions=("viewMetrics",),
                request_id=request.state.request_id,
                audit_denied_action="admin_adoption_read",
            )
            result = resolve_adoption_from_db(conn, payload)
        response.headers["Cache-Control"] = "private, no-store"
        return result

    @router.get("/audit", operation_id="listAdminAudit", response_model=AuditPage)
    def get_admin_audit(
        request: Request,
        response: Response,
        cursor: Annotated[str | None, Query(min_length=1, max_length=512)] = None,
        limit: Annotated[int, Query(ge=1, le=100)] = 25,
        from_at: Annotated[datetime | None, Query(alias="from")] = None,
        before_at: Annotated[datetime | None, Query(alias="before")] = None,
        actorId: Annotated[UUID | None, Query()] = None,
        action: Annotated[str | None, Query(min_length=1, max_length=80)] = None,
        outcome: Annotated[AuditOutcome | None, Query()] = None,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            actor = authorize(
                conn,
                identity,
                owner_only=True,
                request_id=request.state.request_id,
                audit_denied_action="admin_audit_read",
            )
            enforce_rate_limit(
                conn,
                f"audit-read:actor:{actor.admin_id}",
                now=datetime.now(timezone.utc),
                max_attempts=120,
            )
            page = list_admin_audit(
                conn,
                actor.admin_id,
                cursor=cursor,
                limit=limit,
                from_at=from_at,
                before_at=before_at,
                actor_id=actorId,
                action=action,
                outcome=outcome,
            )
        response.headers["Cache-Control"] = "private, no-store"
        return page

    @router.get("/audit/options", operation_id="getAdminAuditOptions", response_model=AuditOptions)
    def get_admin_audit_options(
        request: Request,
        response: Response,
        authorization: Annotated[str | None, Header()] = None,
    ):
        identity = verify_clerk(request, authorization)
        engines = require_engines()
        with admin_auth_tx(engines.auth) as conn:
            actor = authorize(
                conn,
                identity,
                owner_only=True,
                request_id=request.state.request_id,
                audit_denied_action="admin_audit_read",
            )
            enforce_rate_limit(
                conn,
                f"audit-read:actor:{actor.admin_id}",
                now=datetime.now(timezone.utc),
                max_attempts=120,
            )
            options = list_admin_audit_options(conn)
        response.headers["Cache-Control"] = "private, no-store"
        return options

    app.include_router(router)
