"""Phase 1 account entry. Clerk owns credentials, verification and session state."""

from collections.abc import Callable, Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import logging
import os
import re
from typing import Annotated, Literal
from uuid import UUID, uuid4

import httpx
from fastapi import FastAPI, Header, Query, Request, Response
from starlette.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import SQLAlchemyError

from fixture.account_lifecycle import (
    SUBJECT, ClerkCallback, LifecycleUnavailable, identity_lifecycle, lock_identity, valid_revision,
)
from fixture.admin_auth import AdminInviteInput, AdminInviteRedeem, EnrollmentVerify, SecondFactor
from fixture.admin_routes import AdminEngines, register_admin_routes
from fixture.admin_support import ResendSupportMessenger, SupportLifecycle, SupportLookup, SupportMessage
from fixture.analytics import analytics_status
from fixture.analytics_jobs import (
    AnalyticsStart, MAX_START_BYTES, read_analysis, resolve_analytics_states, start_analysis,
)
from fixture.dashboard import dashboard
from fixture.dataset_export import export_session_csv
from fixture.personal_overview import PATH as OVERVIEW_PATH, OverviewRequest, overview
from fixture import benchmark_publication, emergency_dispatch, emergency_dispatch_routes, what_if_routes
from fixture.study_routes import register as register_study_routes
from fixture.emergency_receipts import ResendChannel, SyntheticReceipts
from fixture.resend_alert import ResendAlert
from fixture.storage import StorageDenied, StorageUnavailable, SupabaseClipStorage
from fixture.disposition import reaching_disposition
from fixture.callback import InvalidCallback
from fixture.clip_playback import get_playback_metadata, list_clips, read_clip_content
from fixture.clips import (
    MAX_CLIP_BYTES, ClipProblem, ClipRegister, delete_clip, get_clip, register_clip, register_incident,
    upload_clip,
)
from fixture.chat_adapters import (
    PROVIDERS, ChatProviderAdapter, ChatProviderError, LocalTestChatAdapter, resolve_chat_adapter,
)
from fixture.chat_connections import (
    ChatConnection, ChatConnections, ChatConsentInput, ChatLinkCompletion, ChatProblem, LinkStart,
    clear_owner_chat_records, complete_chat_link, derive_credential_key, disconnect_chat_local,
    expire_chat_connection, list_chat_connections, parse_provider, put_chat_consent, start_chat_link,
)
from fixture.chat_conversations import (
    ChatReply, ChatSend, VolatileChatStore, dispatch_to_provider, finalize_chat_turn, prepare_chat_turn,
)
from fixture.admin_audit import scrub_admin_audit_driver
from fixture.adoption import (
    record_adoption_signup, record_adoption_verification, scrub_adoption_driver,
)
from fixture import database as fixture_database
from fixture.database import (
    ACCOUNT_SCHEMA_REVISIONS, ADMIN_AUDIT_SCHEMA_REVISIONS, ADMIN_SUPPORT_SCHEMA_REVISIONS,
    ADOPTION_SCHEMA_REVISIONS, ANALYTICS_SCHEMA_REVISIONS, CHAT_CONNECTIONS_SCHEMA_REVISIONS,
    DATA_LIFECYCLE_SCHEMA_REVISIONS,
    EMERGENCY_OUTCOMES_SCHEMA_REVISIONS,
    EMERGENCY_SCHEMA_REVISIONS,
    MCP_LIVE_SCHEMA_REVISIONS,
    PREFERENCES_SCHEMA_REVISIONS, PROFILE_SCHEMA_REVISIONS,
    RECORDING_SCHEMA_REVISIONS, RESEND_SCHEMA_REVISIONS, SESSION_SCHEMA_REVISIONS, SYNC_SCHEMA_REVISIONS,
    OVERVIEW_SCHEMA_REVISIONS, STUDY_SCHEMA_REVISIONS, engine_for, schema_revision,
)
from fixture.mcp_pg_routes import register_mcp_routes
from fixture.data_lifecycle import RECOVERY_LOCK, record_denial, recovery_open, terminal_receipt, withdraw_registered_email
from fixture.emergency_contacts import (
    Contact, ContactCapacity, ContactInput, ContactUnavailable, EmergencySettings, LocationConsent,
    OrderContacts, StaleContactOrder, emergency_settings, remove_contact, reorder_contacts,
    save_contact, set_location_consent,
)
from fixture.identity import https_origin, session_claims, verification_key
from fixture.recording_consent import (
    RecordingCategoryUnavailable, RecordingChange, RecordingConflict, RecordingConsent, recording_consent,
)
from fixture.sessions import (
    Finalization, SessionContext, SessionProblem, StartSession, admit_session, delete_session, finalize_session,
    list_sessions, owned_session, session_context, session_response,
)
from fixture.sync import (
    KeyUnwrap, SyncBatch, WrappedKey, device_key, session_sync_state, store_device_key,
    sync_items, unwrap_device_key,
)

SESSION = re.compile(r"sess_[A-Za-z0-9]{1,128}")
CLERK_API = "https://api.clerk.com/v1/"
PUBLICATION_LOCK = 27001


@dataclass(frozen=True)
class AccountSettings:
    web_origin: str
    issuer: str
    jwt_key: str
    secret_key: str = field(repr=False)
    required_version: str
    support_contact: str | None = None
    local_fixture: bool = False
    benchmark_registry: str | None = None
    local_live: bool = False
    api_origin: str = "http://127.0.0.1:8000"
    mcp_public_origin: str | None = None
    admin_password_only: bool = False

    @property
    def monitoring_enabled(self) -> bool:
        return self.local_fixture or self.local_live

    @classmethod
    def from_environment(cls, env: Mapping[str, str]):
        mode = env.get("RAFIQ_MODE")
        local_fixture = mode == "local-fixture"
        local_live = mode == "local-live"
        local_mode = local_fixture or local_live
        web_origin = env.get("RAFIQ_WEB_ORIGIN", "")
        if web_origin != "http://127.0.0.1:3000" or not local_mode:
            web_origin = https_origin(web_origin)
        raw_api_origin = (env.get("RAFIQ_ACCOUNT_API_ORIGIN") or "").strip()
        if not raw_api_origin:
            api_origin = "http://127.0.0.1:8000" if local_mode else "https://api.rafiq.example"
        elif local_mode and raw_api_origin == "http://127.0.0.1:8000":
            api_origin = raw_api_origin
        else:
            api_origin = https_origin(raw_api_origin)
        raw_public_mcp = (env.get("RAFIQ_MCP_PUBLIC_ORIGIN") or "").strip()
        mcp_public_origin = https_origin(raw_public_mcp) if raw_public_mcp else None
        # Owner-approved local exception to admin MFA. Refuse to start anywhere it could be reached remotely.
        admin_password_only = env.get("RAFIQ_ADMIN_PASSWORD_ONLY", "").strip().lower() == "true"
        if admin_password_only and not (
            local_live
            and web_origin == "http://127.0.0.1:3000"
            and api_origin == "http://127.0.0.1:8000"
            and mcp_public_origin is None
        ):
            raise ValueError("RAFIQ_ADMIN_PASSWORD_ONLY requires local-live on 127.0.0.1 without a public MCP origin")
        issuer = https_origin(env.get("CLERK_ISSUER", ""))
        secret = env.get("CLERK_SECRET_KEY", "")
        required_version = env.get("RAFIQ_CONTROLLED_USE_VERSION", "")
        if not secret.startswith(("sk_test_", "sk_live_")) or not 1 <= len(required_version) <= 64:
            raise ValueError("Account entry requires Clerk credentials and the controlled-use version")
        if local_mode and not secret.startswith("sk_test_"):
            raise ValueError("Local account entry requires a Clerk development instance")
        support_contact = env.get("RAFIQ_SUPPORT_CONTACT") or None
        if support_contact and not re.fullmatch(r"[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,189}", support_contact):
            raise ValueError("The support contact must be an email address")
        benchmark_registry = env.get("RAFIQ_BENCHMARK_REGISTRY") or None
        return cls(web_origin, issuer, verification_key(env.get("CLERK_JWT_KEY", "")), secret,
                   required_version, support_contact, local_fixture=local_fixture,
                   benchmark_registry=benchmark_registry, local_live=local_live,
                   api_origin=api_origin, mcp_public_origin=mcp_public_origin,
                   admin_password_only=admin_password_only)


class Account(BaseModel):
    accountId: UUID
    status: str
    displayName: str | None
    registeredEmail: str
    verified: bool
    acceptedVersion: str | None
    requiredVersion: str
    supportContact: str | None = None


class AccountPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    displayName: str = Field(min_length=1, max_length=100)

    @field_validator("displayName")
    @classmethod
    def valid_display_name(cls, value: str) -> str:
        value = value.strip()
        if not value or re.search(r"[\x00\ud800-\udfff]", value):
            raise ValueError("Invalid display name")
        return value


class Preferences(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    cameraDeviceId: Annotated[str, Field(min_length=1, max_length=128)] | None
    warningAudio: bool
    warningVisibility: Literal["default", "enhanced"]

    @field_validator("cameraDeviceId")
    @classmethod
    def valid_camera_device_id(cls, value: str | None) -> str | None:
        if value is not None and re.search(r"[\x00\ud800-\udfff]", value):
            raise ValueError("Invalid camera device ID")
        return value


class Conditions(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    version: str = Field(min_length=1, max_length=64)
    stationary: str = Field(min_length=1, max_length=1000)
    supervised: str = Field(min_length=1, max_length=1000)
    camera: str = Field(min_length=1, max_length=1000)
    recording: str = Field(min_length=1, max_length=1000)


class Acceptance(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: str = Field(min_length=1, max_length=64)
    accepted: StrictBool


class DriverEntryContext(BaseModel):
    destination: Literal["dashboard", "readiness"]
    accountId: UUID
    acceptedVersion: str


class WorkspaceLinkContext(DriverEntryContext):
    expiresInMs: int = Field(ge=0)


class AccountProblem(Exception):
    def __init__(self, status: int, code: str, title: str, support_contact: str | None = None,
                 *, field_errors: list[dict[str, str]] | None = None):
        self.status = status
        self.code = code
        self.title = title
        self.support_contact = support_contact
        self.field_errors = field_errors


def sign_in_required() -> AccountProblem:
    return AccountProblem(401, "authentication_required", "Sign in to continue")


def unavailable() -> AccountProblem:
    return AccountProblem(503, "account_unavailable", "Account status is temporarily unavailable")


def restricted(settings: AccountSettings) -> AccountProblem:
    return AccountProblem(403, "account_restricted", "Account access restricted", settings.support_contact)


def clerk_record(provider: httpx.Client, settings: AccountSettings, path: str, *, allow_missing=False) -> dict | None:
    try:
        response = provider.get(path, headers={"Authorization": f"Bearer {settings.secret_key}"})
        if response.status_code == 404:
            if allow_missing:
                return None
            raise sign_in_required()
        response.raise_for_status()
        record = response.json()
    except httpx.HTTPStatusError as exc:
        logging.getLogger(__name__).warning("Clerk GET %s failed with HTTP %s", path.split("/")[0], exc.response.status_code)
        raise unavailable() from None
    except (httpx.HTTPError, ValueError) as exc:
        logging.getLogger(__name__).warning("Clerk GET %s failed with %s", path.split("/")[0], type(exc).__name__)
        raise unavailable() from None
    if not isinstance(record, dict):
        raise unavailable()
    return record


@dataclass(frozen=True)
class DriverIdentity:
    subject: str
    email: str
    session_created_at: int
    session_id: str = field(repr=False)


def verified_identity(authorization: str | None, settings: AccountSettings,
                      provider: httpx.Client) -> DriverIdentity:
    claims = session_claims(authorization, settings.web_origin, settings.issuer, settings.jwt_key)
    if (claims is None or claims.get("azp") != settings.web_origin
            or claims.get("sts") not in (None, "active") or claims.get("act") is not None):
        raise sign_in_required()
    subject, sid = claims.get("sub"), claims["sid"]
    if not isinstance(subject, str) or not SUBJECT.fullmatch(subject) or not SESSION.fullmatch(sid):
        raise sign_in_required()

    with ThreadPoolExecutor(max_workers=2) as pool:
        session_future = pool.submit(clerk_record, provider, settings, f"sessions/{sid}")
        user_future = pool.submit(clerk_record, provider, settings, f"users/{subject}")
        session = session_future.result()
        if session.get("id") != sid or session.get("user_id") != subject:
            raise sign_in_required()
        user = user_future.result()
    if user.get("id") != subject:
        raise sign_in_required()
    if user.get("banned") or user.get("locked"):
        raise restricted(settings)
    if session.get("status") != "active":
        raise sign_in_required()
    created_at = session.get("created_at")
    primary_id, addresses = user.get("primary_email_address_id"), user.get("email_addresses")
    if isinstance(primary_id, str) and isinstance(addresses, list):
        for address in addresses:
            if not isinstance(address, dict) or address.get("id") != primary_id:
                continue
            email, verification = address.get("email_address"), address.get("verification")
            if (isinstance(email, str) and "@" in email and isinstance(verification, dict)
                    and verification.get("status") == "verified"):
                return DriverIdentity(subject, email, created_at if valid_revision(created_at) else 0, sid)
    raise AccountProblem(403, "verification_required", "Verify your email to continue")


@contextmanager
def account_access(engine: Engine, identity: DriverIdentity, settings: AccountSettings, *,
                   supported_revisions=ACCOUNT_SCHEMA_REVISIONS, exclusive=False, allow_deletion_receipt=False):
    subject = identity.subject
    normalized_email = identity.email.strip().lower()
    role = fixture_database.database_role(os.environ.get("RAFIQ_MODE"), "api")
    lock_fn = "pg_advisory_xact_lock" if exclusive else "pg_advisory_xact_lock_shared"
    try:
        with engine.begin() as connection:
            revision = connection.execute(text("""
                WITH _setup AS MATERIALIZED (
                    SELECT pg_advisory_xact_lock_shared(:recovery_lock) AS _rlock,
                           set_config('rafiq.driver_subject', :subject, true) AS _cfg
                )
                SELECT (SELECT version_num FROM rafiq_fixture.alembic_version WHERE current_user = :role) AS revision
                FROM _setup
            """), {"recovery_lock": RECOVERY_LOCK, "subject": subject, "role": role}).scalar_one_or_none()
            if revision not in DATA_LIFECYCLE_SCHEMA_REVISIONS or revision not in supported_revisions:
                logging.getLogger(__name__).warning("account_access unavailable due to schema revision %s", revision)
                raise unavailable()
            has_support = revision in ADMIN_SUPPORT_SCHEMA_REVISIONS
            has_adoption = revision in ADOPTION_SCHEMA_REVISIONS
            adoption_select = (
                "EXISTS (SELECT 1 FROM rafiq_fixture.adoption_facts af WHERE af.driver_key = a.id::text)"
                " AS adoption_recorded,"
                if has_adoption else ""
            )
            # Lock order: RECOVERY_LOCK (above) -> driver identity lock -> PUBLICATION_LOCK.
            # rafiq_api has UPDATE (not SELECT) on registered_email/email_verified, so only select readable columns.
            state = connection.execute(text(f"""
                WITH _id_lock AS MATERIALIZED (
                    SELECT {lock_fn}(hashtextextended(:subject, 6140)) AS _ilock
                ),
                _pub_lock AS MATERIALIZED (
                    SELECT pg_advisory_xact_lock_shared(:pub_lock) AS _plock FROM _id_lock
                )
                SELECT
                    (SELECT NOT closed FROM rafiq_fixture.lifecycle_recovery WHERE singleton) AS recovery_is_open,
                    (SELECT coalesce(reason, 'expired') FROM rafiq_fixture.lifecycle_events
                     WHERE reference = :subject AND kind = 'account'
                       AND actor = current_setting('rafiq.driver_subject', true)
                     ORDER BY (reason = 'deleted') DESC NULLS LAST LIMIT 1) AS receipt,
                    l.state AS lifecycle_state,
                    l.fresh_session_after AS lifecycle_fresh_session_after,
                    a.id AS account_id,
                    a.restricted AS account_restricted,
                    a.display_name AS account_display_name,
                    a.accepted_version AS account_accepted_version,
                    {adoption_select}
                    p.version AS pub_version,
                    p.conditions AS pub_conditions
                FROM _pub_lock
                LEFT JOIN rafiq_fixture.driver_identity_lifecycle l ON l.clerk_subject = :subject
                LEFT JOIN rafiq_fixture.driver_accounts a ON a.clerk_subject = :subject
                LEFT JOIN rafiq_fixture.controlled_use_publication p ON p.singleton
            """), {"subject": subject, "pub_lock": PUBLICATION_LOCK}).mappings().one()
            if state["recovery_is_open"] is not True:
                logging.getLogger(__name__).warning("account_access unavailable because lifecycle recovery is closed")
                raise unavailable()
            if state["receipt"]:
                if not allow_deletion_receipt:
                    raise sign_in_required()
                yield connection, None, None
                return
            if state["lifecycle_state"]:
                if state["lifecycle_state"] == "deleted":
                    raise sign_in_required()
                if state["lifecycle_state"] == "restricted":
                    raise restricted(settings)
                if (state["lifecycle_fresh_session_after"]
                        and identity.session_created_at <= state["lifecycle_fresh_session_after"]):
                    raise sign_in_required()
            if state["account_id"] is None:
                connection.execute(text("""
                    INSERT INTO rafiq_fixture.driver_accounts (clerk_subject) VALUES (:subject)
                    ON CONFLICT (clerk_subject) DO NOTHING
                """), {"subject": subject})
                if has_support:
                    connection.execute(text("""
                        UPDATE rafiq_fixture.driver_accounts
                        SET registered_email = :email, email_verified = true
                        WHERE clerk_subject = :subject
                    """), {"subject": subject, "email": normalized_email})
                row = connection.execute(text("""
                    SELECT id, restricted, display_name, accepted_version FROM rafiq_fixture.driver_accounts
                    WHERE clerk_subject = :subject
                """), {"subject": subject}).mappings().one()
                adoption_recorded = False
            else:
                if has_support:
                    connection.execute(text("""
                        UPDATE rafiq_fixture.driver_accounts
                        SET registered_email = :email, email_verified = true
                        WHERE clerk_subject = :subject
                    """), {"subject": subject, "email": normalized_email})
                row = {
                    "id": state["account_id"],
                    "restricted": state["account_restricted"],
                    "display_name": state["account_display_name"],
                    "accepted_version": state["account_accepted_version"],
                }
                adoption_recorded = bool(state.get("adoption_recorded"))
            if row["restricted"]:
                raise restricted(settings)
            if has_adoption and (not adoption_recorded or getattr(identity, "email_verified", False) is True):
                created_at = datetime.now(timezone.utc)
                if not adoption_recorded:
                    record_adoption_signup(connection, row["id"], created_at)
                if getattr(identity, "email_verified", False) is True:
                    record_adoption_verification(connection, row["id"], created_at)
            conditions = Conditions.model_validate({
                **state["pub_conditions"], "version": state["pub_version"],
            }) if state["pub_version"] is not None else None
            yield connection, row, conditions
    except (SQLAlchemyError, ValidationError) as exc:
        sqlstate = getattr(getattr(exc, "orig", None), "sqlstate", None)
        logging.getLogger(__name__).warning("account_access unavailable due to %s (%s)", type(exc).__name__, sqlstate)
        raise unavailable() from None


def account_response(row, email: str, required_version: str, *, published: bool = True) -> Account:
    accepted = row["accepted_version"]
    return Account(
        accountId=row["id"],
        status="active" if published and accepted == required_version else "onboardingRequired",
        displayName=row["display_name"], registeredEmail=email, verified=True,
        acceptedVersion=accepted, requiredVersion=required_version,
    )


def require_account_conditions(row, conditions: Conditions | None) -> Conditions:
    if conditions is None:
        raise unavailable()
    if row["accepted_version"] != conditions.version:
        raise AccountProblem(403, "controlled_use_required", "Accept current controlled-use conditions")
    return conditions


def create_account_app(settings: AccountSettings, engine: Engine, provider: httpx.Client | None = None,
                       *, callback: ClerkCallback | None = None,
                       synthetic_recipient: emergency_dispatch.SyntheticRecipient | None = None,
                       synthetic_receipts: SyntheticReceipts | None = None,
                       resend_channel: ResendChannel | None = None,
                       resend_alert: ResendAlert | None = None,
                       live_recipient: emergency_dispatch.SyntheticRecipient | None = None,
                       clip_storage: SupabaseClipStorage | None = None,
                       chat_adapter: ChatProviderAdapter | None = None,
                       admin_engines: AdminEngines | None = None,
                       managed_clients: tuple[httpx.Client, ...] = (),
                       on_admin_lifecycle_change: Callable[[UUID, str, Literal["suspend", "reinstate"]], None] | None = None,
                       support_messenger: ResendSupportMessenger | None = None):
    dispatch_recipient = (
        synthetic_recipient if settings.local_fixture
        else (live_recipient if settings.local_live else None)
    )
    active_resend_alert = resend_channel.alert if resend_channel is not None else resend_alert
    dispatch_revisions = (RESEND_SCHEMA_REVISIONS if active_resend_alert is not None
                          else EMERGENCY_OUTCOMES_SCHEMA_REVISIONS)
    resolved_chat_adapter = resolve_chat_adapter(chat_adapter, local_fixture=settings.local_fixture)
    chat_credential_key = derive_credential_key(
        os.environ.get("RAFIQ_CHAT_CREDENTIAL_SECRET") or settings.secret_key
    )
    chat_store = VolatileChatStore()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        try:
            if provider is not None:
                app.state.clerk = provider
                yield
            else:
                clerk_timeout = 8.0 if settings.local_live else 4.0
                with httpx.Client(base_url=CLERK_API, timeout=clerk_timeout, trust_env=False) as clerk:
                    app.state.clerk = clerk
                    yield
        finally:
            for client in managed_clients:
                client.close()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(CORSMiddleware, allow_origins=[settings.web_origin], allow_methods=["GET", "PATCH", "PUT", "POST", "DELETE"],
                       allow_headers=["Authorization", "Content-Type", "Idempotency-Key", "Range", "X-RAFIQ-Review"],
                       expose_headers=["X-Request-Id", "Retry-After", "Accept-Ranges", "Content-Range", "X-RAFIQ-Review", "Content-Disposition"])

    @app.middleware("http")
    async def prevent_caching(request: Request, call_next):
        request.state.request_id = str(uuid4())
        response = await call_next(request)
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["X-Request-Id"] = request.state.request_id
        return response

    @app.exception_handler(AccountProblem)
    async def account_problem(request: Request, error: AccountProblem):
        payload = {"type": f"urn:rafiq:problem:{error.code}", "title": error.title, "status": error.status,
                   "code": error.code, "requestId": request.state.request_id}
        if error.field_errors:
            payload["errors"] = error.field_errors
        if error.support_contact:
            payload["supportContact"] = error.support_contact
        return JSONResponse(
            payload,
            status_code=error.status, media_type="application/problem+json",
            headers={"WWW-Authenticate": "Bearer"} if error.status == 401 else None,
        )

    @app.exception_handler(SessionProblem)
    async def session_problem(request: Request, error: SessionProblem):
        return await account_problem(request, AccountProblem(
            error.status, error.code, error.title, field_errors=error.field_errors,
        ))

    @app.exception_handler(ClipProblem)
    async def clip_problem(request: Request, error: ClipProblem):
        response = await account_problem(request, AccountProblem(error.status, error.code, error.title))
        if error.headers:
            response.headers.update(error.headers)
        return response

    @app.exception_handler(ChatProblem)
    async def chat_problem(request: Request, error: ChatProblem):
        response = await account_problem(request, AccountProblem(error.status, error.code, error.title))
        if error.headers:
            response.headers.update(error.headers)
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, error: RequestValidationError):
        errors = error.errors()
        if any(entry["type"] == "json_invalid" for entry in errors):
            return await account_problem(request, AccountProblem(400, "malformed_request", "Malformed request"))
        profile = request.method == "PATCH" and request.url.path == "/api/v1/account"
        if request.url.path == "/api/v1/account/preferences":
            allowed_fields = set(Preferences.model_fields)
            title = "Check the monitoring preferences"
        elif request.url.path == "/api/v1/recording-consent":
            allowed_fields = set(RecordingChange.model_fields)
            title = "Check the recording consent settings"
        elif request.url.path.startswith("/api/v1/emergency/"):
            allowed_fields = set(ContactInput.model_fields) | {"contactIds", "sharePreciseLocation"}
            title = "Check the emergency settings"
        elif request.url.path.startswith("/api/v1/sessions"):
            allowed_fields = set(StartSession.model_fields) | set(Finalization.model_fields) | set(SyncBatch.model_fields)
            title = "Check the session fields"
        elif request.url.path.startswith("/api/v1/clips"):
            allowed_fields = set(ClipRegister.model_fields)
            title = "Check the clip registration"
        elif request.url.path.startswith("/api/v1/device-keys"):
            allowed_fields = set(WrappedKey.model_fields) | set(KeyUnwrap.model_fields)
            title = "Check the device key fields"
        elif request.url.path.startswith("/api/v1/connections/chat"):
            allowed_fields = (
                set(ChatLinkCompletion.model_fields)
                | set(ChatConsentInput.model_fields)
                | set(ChatSend.model_fields)
            )
            title = "Check the chat request"
        elif request.url.path.startswith("/api/v1/admin/"):
            allowed_fields = (
                set(AdminInviteInput.model_fields)
                | set(AdminInviteRedeem.model_fields)
                | set(EnrollmentVerify.model_fields)
                | set(SecondFactor.model_fields)
                | set(SupportLookup.model_fields)
                | set(SupportMessage.model_fields)
                | set(SupportLifecycle.model_fields)
                | {"cursor", "limit", "from", "before", "actorId", "action", "outcome"}
            )
            title = "Check the administration request"
        elif request.url.path.startswith("/api/v1/mcp/"):
            allowed_fields = {"decision", "attempt", "scopes"}
            title = "Check the MCP authorization request"
        elif request.url.path.startswith("/api/v1/reports"):
            allowed_fields = {"format"}
            title = "Check the report export request"
        elif profile:
            allowed_fields = {"displayName"}
            title = "Check the display name"
        else:
            allowed_fields = {"version", "accepted"}
            title = "Check the acceptance fields"
        fields = {
            ("/" + entry["loc"][1], "required" if entry["type"] == "missing" else "invalid")
            for entry in errors
            if len(entry["loc"]) > 1
            and (
                entry["loc"][0] == "body"
                or (request.url.path.startswith("/api/v1/admin/") and entry["loc"][0] == "query")
            )
            and entry["loc"][1] in allowed_fields
        }
        return await account_problem(request, AccountProblem(
            422, "validation_failed", title,
            field_errors=[{"pointer": pointer, "code": code} for pointer, code in sorted(fields)],
        ))

    @app.get("/internal/livez")
    def live():
        return {"status": "live"}

    @app.get("/internal/readyz")
    def ready():
        try:
            with engine.connect() as connection:
                revision = schema_revision(connection, "api")
                if revision not in DATA_LIFECYCLE_SCHEMA_REVISIONS:
                    raise unavailable()
                if not recovery_open(connection):
                    raise unavailable()
            if callback is not None:
                with callback.engine.connect() as connection:
                    if schema_revision(connection, "callback") not in DATA_LIFECYCLE_SCHEMA_REVISIONS:
                        raise unavailable()
            return {"status": "ready"}
        except SQLAlchemyError:
            pass
        raise unavailable()

    @app.get("/api/v1/account", operation_id="getAccount", response_model=Account)
    def get_account(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings) as (_, row, conditions):
            required = conditions.version if conditions else settings.required_version
            return account_response(row, identity.email, required, published=conditions is not None)

    @app.delete("/api/v1/account", operation_id="deleteAccount", status_code=202)
    def remove_account(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings, supported_revisions=DATA_LIFECYCLE_SCHEMA_REVISIONS,
                            exclusive=True, allow_deletion_receipt=True) as (connection, row, _):
            if row is not None:
                record_denial(connection, "account", identity.subject, row["id"])
                if schema_revision(connection, "api") in ADMIN_SUPPORT_SCHEMA_REVISIONS:
                    withdraw_registered_email(connection, row["id"])
                if schema_revision(connection, "api") in CHAT_CONNECTIONS_SCHEMA_REVISIONS:
                    clear_owner_chat_records(connection, row["id"])
                if schema_revision(connection, "api") in ADOPTION_SCHEMA_REVISIONS:
                    scrub_adoption_driver(connection, row["id"])
                if schema_revision(connection, "api") in ADMIN_AUDIT_SCHEMA_REVISIONS:
                    scrub_admin_audit_driver(connection, row["id"])
                if schema_revision(connection, "api") in MCP_LIVE_SCHEMA_REVISIONS:
                    connection.execute(text("SELECT rafiq_fixture.mcp_clear_driver_state(:owner)"), {"owner": row["id"]})
                chat_store.clear_owner(owner_id=row["id"])
            else:
                chat_store.clear_subject(subject=identity.subject)
        return {"state": "accessRevoked"}

    @app.get("/api/v1/account/deletion", operation_id="getAccountDeletion")
    def get_account_deletion(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings, supported_revisions=DATA_LIFECYCLE_SCHEMA_REVISIONS,
                            allow_deletion_receipt=True) as (_, row, _):
            return {"state": "active" if row is not None else "accessRevoked"}

    @app.patch("/api/v1/account", operation_id="updateAccount", response_model=Account)
    def update_account(patch: AccountPatch, request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=PROFILE_SCHEMA_REVISIONS) as (connection, row, conditions):
            current = require_account_conditions(row, conditions)
            updated = connection.execute(text("""
                UPDATE rafiq_fixture.driver_accounts SET display_name = :display_name
                WHERE clerk_subject = :subject AND NOT restricted
                RETURNING id, display_name, accepted_version
            """), {"subject": identity.subject, "display_name": patch.displayName}).mappings().one_or_none()
            if updated is None:
                raise restricted(settings)
            return account_response(updated, identity.email, current.version)

    def account_preferences(request: Request, authorization: str | None, preferences: Preferences | None = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=PREFERENCES_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            parameters = {"subject": identity.subject}
            if preferences is None:
                statement = """
                    SELECT camera_device_id AS "cameraDeviceId", warning_audio AS "warningAudio",
                           warning_visibility AS "warningVisibility"
                    FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :subject AND NOT restricted
                """
            else:
                statement = """
                    UPDATE rafiq_fixture.driver_accounts
                    SET camera_device_id = :cameraDeviceId, warning_audio = :warningAudio,
                        warning_visibility = :warningVisibility
                    WHERE clerk_subject = :subject AND NOT restricted
                    RETURNING camera_device_id AS "cameraDeviceId", warning_audio AS "warningAudio",
                              warning_visibility AS "warningVisibility"
                """
                parameters.update(preferences.model_dump())
            result = connection.execute(text(statement), parameters).mappings().one_or_none()
            if result is None:
                raise restricted(settings)
            return Preferences.model_validate(dict(result))

    @app.get("/api/v1/account/preferences", operation_id="getPreferences", response_model=Preferences)
    def get_preferences(request: Request, authorization: Annotated[str | None, Header()] = None):
        return account_preferences(request, authorization)

    @app.put("/api/v1/account/preferences", operation_id="putPreferences", response_model=Preferences)
    def put_preferences(preferences: Preferences, request: Request, authorization: Annotated[str | None, Header()] = None):
        return account_preferences(request, authorization, preferences)

    def owned_recording_consent(request: Request, authorization: str | None, change: RecordingChange | None = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=RECORDING_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            try:
                return recording_consent(connection, row["id"], change)
            except RecordingConflict:
                raise AccountProblem(409, "recording_consent_changed", "Recording consent changed") from None
            except RecordingCategoryUnavailable:
                raise AccountProblem(
                    422, "validation_failed", "Check the recording categories",
                    field_errors=[{"pointer": "/settings/behaviors", "code": "invalid"}],
                ) from None

    @app.get("/api/v1/recording-consent", operation_id="getRecordingConsent", response_model=RecordingConsent)
    def get_recording_consent(request: Request, authorization: Annotated[str | None, Header()] = None):
        return owned_recording_consent(request, authorization)

    @app.put("/api/v1/recording-consent", operation_id="putRecordingConsent", response_model=RecordingConsent)
    def put_recording_consent(change: RecordingChange, request: Request,
                              authorization: Annotated[str | None, Header()] = None):
        return owned_recording_consent(request, authorization, change)

    @contextmanager
    def emergency_access(request: Request, authorization: str | None, *, write: bool = False):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings, supported_revisions=EMERGENCY_SCHEMA_REVISIONS,
                            exclusive=write) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            try:
                yield connection, row["id"]
            except ContactUnavailable:
                raise AccountProblem(404, "contact_unavailable", "Contact unavailable") from None
            except ContactCapacity:
                raise AccountProblem(409, "contact_capacity", "Two emergency contacts are already saved") from None
            except StaleContactOrder:
                raise AccountProblem(409, "contact_order_changed", "The emergency contact set changed") from None

    @app.get("/api/v1/emergency/settings", operation_id="getEmergencySettings", response_model=EmergencySettings)
    def get_emergency_settings(request: Request, authorization: Annotated[str | None, Header()] = None):
        with emergency_access(request, authorization) as (connection, owner):
            return emergency_settings(connection, owner)

    @app.put("/api/v1/emergency/contacts/{contact_id}", operation_id="putEmergencyContact", response_model=Contact)
    def put_emergency_contact(contact_id: UUID, draft: ContactInput, request: Request, response: Response,
                              authorization: Annotated[str | None, Header()] = None):
        with emergency_access(request, authorization, write=True) as (connection, owner):
            saved, created = save_contact(connection, owner, contact_id, draft)
        response.status_code = 201 if created else 200
        return saved

    @app.delete("/api/v1/emergency/contacts/{contact_id}", operation_id="deleteEmergencyContact", status_code=204)
    def delete_emergency_contact(contact_id: UUID, request: Request,
                                 authorization: Annotated[str | None, Header()] = None):
        with emergency_access(request, authorization, write=True) as (connection, owner):
            remove_contact(connection, owner, contact_id)
        return Response(status_code=204)

    @app.put("/api/v1/emergency/contact-order", operation_id="putEmergencyContactOrder",
             response_model=EmergencySettings)
    def put_emergency_contact_order(order: OrderContacts, request: Request,
                                    authorization: Annotated[str | None, Header()] = None):
        with emergency_access(request, authorization, write=True) as (connection, owner):
            return reorder_contacts(connection, owner, order)

    @app.put("/api/v1/emergency/location-consent", operation_id="putLocationConsent", response_model=LocationConsent)
    def put_emergency_location_consent(consent: LocationConsent, request: Request,
                                       authorization: Annotated[str | None, Header()] = None):
        with emergency_access(request, authorization, write=True) as (connection, owner):
            return set_location_consent(connection, owner, consent)

    def session_reference(value: str) -> UUID:
        try:
            return UUID(value)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Session unavailable") from None

    def require_monitoring() -> None:
        if not settings.monitoring_enabled:
            raise AccountProblem(503, "monitoring_unavailable", "Monitoring is currently unavailable")

    if dispatch_recipient is not None:
        @contextmanager
        def dispatch_access(request: Request, authorization: str | None, session_id: str,
                            tab_id: UUID | None = None):
            identity = verified_identity(authorization, settings, request.app.state.clerk)
            with account_access(engine, identity, settings, exclusive=tab_id is not None,
                                supported_revisions=dispatch_revisions) as (connection, row, conditions):
                require_account_conditions(row, conditions)
                reference = session_reference(session_id)
                if not dispatch_recipient.allows_driver(row["id"]):
                    raise emergency_dispatch.missing()
                if tab_id is None:
                    owned_session(connection, row["id"], reference)
                else:
                    emergency_dispatch.require_active_tab(connection, row["id"], reference, identity.session_id, tab_id)
                yield connection, row, reference

        emergency_dispatch_routes.register(
            app, dispatch_access, dispatch_recipient, synthetic_receipts, resend_channel,
            resend_alert=active_resend_alert,
        )

    @app.put("/api/v1/sessions/{session_id}", operation_id="startSession")
    def put_session(session_id: str, start: StartSession, request: Request,
                    authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            reference = session_reference(session_id)
            require_monitoring()
            session, created = admit_session(connection, row["id"], reference, start)
            if (created and dispatch_recipient and dispatch_recipient.allows_driver(row["id"])
                    and start.readiness.operatingMode == "supervised"
                    and schema_revision(connection, "api") in dispatch_revisions):
                emergency_dispatch.admit_dispatch(connection, reference, identity.session_id)
        return JSONResponse(session, status_code=201 if created else 200)

    @app.get("/api/v1/sessions/{session_id}", operation_id="getSession")
    def get_session(session_id: str, request: Request,
                    authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            session = owned_session(connection, row["id"], session_reference(session_id))
            record = session_response(session)
            if settings.monitoring_enabled and schema_revision(connection, "api") in ANALYTICS_SCHEMA_REVISIONS:
                record["analyticsState"], = resolve_analytics_states(connection, row["id"], [session])
            return record

    @app.delete("/api/v1/sessions/{session_id}", operation_id="deleteSession", status_code=204)
    def remove_session(session_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        reference = session_reference(session_id)
        owner_id: UUID | None = None
        clip_ids: list[UUID] = []
        with account_access(engine, identity, settings, supported_revisions=DATA_LIFECYCLE_SCHEMA_REVISIONS,
                            exclusive=True) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            owner_id = row["id"]
            if clip_storage is not None:
                clip_ids = list(connection.execute(text("""
                    SELECT id FROM rafiq_fixture.clips
                    WHERE driver_id = :owner AND session_id = :session_id AND deleted_at IS NULL
                """), {"owner": owner_id, "session_id": reference}).scalars().all())
            delete_session(connection, owner_id, reference)
        if clip_storage is not None and owner_id is not None:
            for clip_ref in clip_ids:
                try:
                    clip_storage.delete_clip(owner_id, reference, clip_ref)
                except (StorageDenied, StorageUnavailable):
                    logging.getLogger(__name__).warning("Deferred storage purge for deleted session clip %s", clip_ref)
        return Response(status_code=204)

    @app.get("/api/v1/sessions/{session_id}/deletion", operation_id="getSessionDeletion")
    def get_session_deletion(session_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        reference = session_reference(session_id)
        with playback_access(request, authorization) as (connection, owner):
            if terminal_receipt(connection, "session", reference) == "deleted":
                return {"state": "deleted"}
            owned_session(connection, owner, reference)
            return {"state": "active"}

    @app.put("/api/v1/sessions/{session_id}/finalization", operation_id="finalizeSession")
    def put_finalization(session_id: str, end: Finalization, request: Request,
                         authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            return finalize_session(connection, row["id"], session_reference(session_id), end)

    def key_reference(value: str) -> UUID:
        try:
            return UUID(value)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Device key unavailable") from None

    def require_key_access(connection: Connection, owner: UUID, key_id: UUID,
                           *, device_id: UUID | None = None) -> None:
        if settings.monitoring_enabled:
            return
        # Preserve neutral ownership errors without loading wrapped key material.
        bound_device = connection.execute(text("""
            SELECT device_id FROM rafiq_fixture.device_keys WHERE id = :id AND driver_id = :owner
        """), {"id": key_id, "owner": owner}).scalar_one_or_none()
        if bound_device is None or (device_id is not None and bound_device != device_id):
            raise AccountProblem(404, "resource_unavailable", "Device key unavailable")
        require_monitoring()

    def store_bound_key(wrapped: WrappedKey, request: Request, authorization: str | None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, _):
            require_monitoring()
            return store_device_key(connection, row["id"], wrapped)

    def unwrap_bound_key(unwrap: KeyUnwrap, request: Request, authorization: str | None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            require_key_access(connection, row["id"], unwrap.keyId, device_id=unwrap.deviceId)
            return unwrap_device_key(connection, row["id"], unwrap)

    def read_bound_key(key_id: str, request: Request, authorization: str | None, *, device_id: UUID | None = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, _):
            reference = key_reference(key_id)
            require_key_access(connection, row["id"], reference, device_id=device_id)
            stored = device_key(connection, row["id"], reference)
            if device_id is not None and stored["deviceId"] != str(device_id):
                raise AccountProblem(404, "resource_unavailable", "Device key unavailable")
            return stored

    @app.put("/api/v1/device-keys", operation_id="storeDeviceKey")
    def put_device_key(wrapped: WrappedKey, request: Request,
                       authorization: Annotated[str | None, Header()] = None):
        return store_bound_key(wrapped, request, authorization)

    @app.post("/api/v1/device-keys/unwrap", operation_id="unwrapDeviceKey")
    def post_device_key_unwrap(request: Request, unwrap: KeyUnwrap,
                               authorization: Annotated[str | None, Header()] = None):
        return unwrap_bound_key(unwrap, request, authorization)

    @app.get("/api/v1/device-keys/{key_id}", operation_id="getDeviceKey")
    def get_device_key(key_id: str, request: Request,
                       authorization: Annotated[str | None, Header()] = None):
        return read_bound_key(key_id, request, authorization)

    @app.put("/api/v1/devices/{device_id}/key", operation_id="storeDeviceBoundKey")
    def put_device_bound_key(device_id: str, wrapped: WrappedKey, request: Request,
                             authorization: Annotated[str | None, Header()] = None):
        if key_reference(device_id) != wrapped.deviceId:
            raise AccountProblem(404, "resource_unavailable", "Device key unavailable")
        return store_bound_key(wrapped, request, authorization)

    @app.post("/api/v1/devices/{device_id}/key/unwrap", operation_id="unwrapDeviceBoundKey")
    def post_device_bound_key_unwrap(device_id: str, unwrap: KeyUnwrap, request: Request,
                                     authorization: Annotated[str | None, Header()] = None):
        if key_reference(device_id) != unwrap.deviceId:
            raise AccountProblem(404, "resource_unavailable", "Device key unavailable")
        return unwrap_bound_key(unwrap, request, authorization)

    @app.get("/api/v1/devices/{device_id}/key/{key_id}", operation_id="getDeviceBoundKey")
    def get_device_bound_key(device_id: str, key_id: str, request: Request,
                             authorization: Annotated[str | None, Header()] = None):
        return read_bound_key(key_id, request, authorization, device_id=key_reference(device_id))

    @app.put("/api/v1/sessions/{session_id}/sync", operation_id="syncSessionItems")
    def put_session_sync(session_id: str, batch: SyncBatch, request: Request,
                         authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            return sync_items(connection, row["id"], session_reference(session_id), batch)

    @app.put("/api/v1/sessions/{session_id}/incidents/{incident_id}", operation_id="registerIncident")
    def put_incident(session_id: str, incident_id: str,
                     request: Request, authorization: Annotated[str | None, Header()] = None,
                     startMs: int | None = Query(None, ge=0, le=9_007_199_254_740_991)):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        try:
            session_reference = UUID(session_id)
            incident_reference = UUID(incident_id)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Incident unavailable") from None
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            behaviors = [entry for entry in request.query_params.get("behaviors", "").split(",") if entry]
            register_incident(connection, row["id"], session_reference, incident_reference, behaviors, startMs)
        return {"sessionId": session_id, "incidentId": incident_id, "state": "registered"}

    @contextmanager
    def playback_access(request: Request, authorization: str | None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=DATA_LIFECYCLE_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            yield connection, row["id"]

    benchmark_publication.register(app, playback_access, local_mode=settings.monitoring_enabled,
                                   registry_path=settings.benchmark_registry)
    what_if_routes.register(app, playback_access, local_mode=settings.monitoring_enabled, cursor_secret=settings.secret_key)

    @app.get("/api/v1/clips", operation_id="listClips")
    def list_owned_clips(request: Request, authorization: Annotated[str | None, Header()] = None,
                         limit: int = Query(25, ge=1, le=50), cursor: str | None = None,
                         behavior: str | None = None, sessionId: UUID | None = None,
                         from_utc: datetime | None = Query(None, alias="from"),
                         before: datetime | None = None):
        with playback_access(request, authorization) as (connection, owner):
            return list_clips(connection, owner, limit, cursor, behavior=behavior, session_id=sessionId,
                              start=from_utc, before=before)

    @app.get("/api/v1/sessions/{session_id}/incidents/{incident_id}/clip", operation_id="getIncidentClip")
    def get_incident_clip(session_id: str, incident_id: str, request: Request,
                          authorization: Annotated[str | None, Header()] = None):
        with playback_access(request, authorization) as (connection, owner):
            return get_playback_metadata(connection, owner, session_id=session_reference(session_id),
                                         incident_id=session_reference(incident_id))

    @app.get("/api/v1/clips/{clip_id}/playback", operation_id="getClipPlayback")
    def get_clip_playback(clip_id: str, request: Request,
                          authorization: Annotated[str | None, Header()] = None):
        with playback_access(request, authorization) as (connection, owner):
            return get_playback_metadata(connection, owner, clip_id=session_reference(clip_id))

    @app.get("/api/v1/clips/{clip_id}/content", operation_id="playClip")
    def play_clip(clip_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        with playback_access(request, authorization) as (connection, owner):
            ranges = request.headers.getlist("range")
            content, headers, status = read_clip_content(connection, owner, session_reference(clip_id),
                                                         ",".join(ranges) if ranges else None,
                                                         storage=clip_storage)
        return Response(content, headers=headers, status_code=status, media_type="video/webm")

    @app.put("/api/v1/clips/{clip_id}", operation_id="registerClip")
    def put_clip(clip_id: str, registration: ClipRegister, request: Request,
                 authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        try:
            reference = UUID(clip_id)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Clip unavailable") from None
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            require_monitoring()
            clip, created = register_clip(connection, row["id"], reference, registration)
        return JSONResponse(clip, status_code=201 if created else 200)

    @app.get("/api/v1/clips/{clip_id}", operation_id="getClip")
    def get_clip_status(clip_id: str, request: Request,
                        authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        try:
            reference = UUID(clip_id)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Clip unavailable") from None
        outcome = None
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            try:
                return get_clip(connection, row["id"], reference)
            except ClipProblem as error:
                if not error.committed_outcome:
                    raise
                outcome = error
        raise outcome

    @app.delete("/api/v1/clips/{clip_id}", operation_id="deleteClip", status_code=204)
    def remove_clip(clip_id: str, request: Request,
                    authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        try:
            reference = UUID(clip_id)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Clip unavailable") from None
        owner_id: UUID | None = None
        deleted_session_id: UUID | None = None
        with account_access(engine, identity, settings,
                            supported_revisions=DATA_LIFECYCLE_SCHEMA_REVISIONS, exclusive=True) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            owner_id = row["id"]
            deleted_session_id = delete_clip(connection, owner_id, reference)
        if clip_storage is not None and owner_id is not None and deleted_session_id is not None:
            try:
                clip_storage.delete_clip(owner_id, deleted_session_id, reference)
            except (StorageDenied, StorageUnavailable):
                logging.getLogger(__name__).warning("Deferred storage purge for deleted clip %s", reference)
        return Response(status_code=204)

    @app.get("/api/v1/clips/{clip_id}/deletion", operation_id="getClipDeletion")
    def get_clip_deletion(clip_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        reference = session_reference(clip_id)
        with playback_access(request, authorization) as (connection, owner):
            if terminal_receipt(connection, "clip", reference) == "deleted":
                return {"state": "deleted"}
            get_playback_metadata(connection, owner, clip_id=reference)
            return {"state": "active"}

    @app.put("/api/v1/clips/{clip_id}/content", operation_id="uploadClip")
    async def put_clip_content(clip_id: str, request: Request,
                               authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        try:
            reference = UUID(clip_id)
        except ValueError:
            raise AccountProblem(404, "resource_unavailable", "Clip unavailable") from None
        require_monitoring()
        data = bytearray()
        async for chunk in request.stream():
            data.extend(chunk)
            if len(data) > MAX_CLIP_BYTES:
                raise ClipProblem(413, "clip_too_large", "The clip exceeds 20 MB")
        outcome = None
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            try:
                return upload_clip(connection, row["id"], reference,
                                   request.headers.get("content-type", ""), bytes(data),
                                   storage=clip_storage)
            except ClipProblem as error:
                if not error.committed_outcome:
                    raise
                outcome = error
        raise outcome

    @app.get("/api/v1/sessions/{session_id}/sync", operation_id="getSessionSyncState")
    def get_session_sync(session_id: str, request: Request,
                         authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            return session_sync_state(connection, row["id"], session_reference(session_id))

    def analytics_response(value: dict, *, started=False):
        pending = value.get("state") == "pending" and value.get("job") is not None
        return JSONResponse(value, status_code=202 if started and pending else 200,
                            headers={"Retry-After": "2"} if pending else None)

    @app.get("/api/v1/sessions/{session_id}/export", operation_id="exportSessionDataset")
    def get_session_export(session_id: str, request: Request,
                           authorization: Annotated[str | None, Header()] = None):
        with playback_access(request, authorization) as (connection, owner):
            name, content = export_session_csv(connection, owner, session_reference(session_id))
        return Response(content, media_type="text/csv; charset=utf-8", headers={
            "Content-Disposition": f'attachment; filename="{name}"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        })

    @app.get("/api/v1/dashboard", operation_id="getDashboard")
    def get_dashboard(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            durable_jobs = settings.monitoring_enabled and schema_revision(connection, "api") in ANALYTICS_SCHEMA_REVISIONS
            return dashboard(connection, row["id"], durable_jobs=durable_jobs)

    def resolve_overview(request, authorization, overview_request):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        if not settings.monitoring_enabled:
            raise unavailable()
        with account_access(engine, identity, settings, exclusive=True,
                            supported_revisions=OVERVIEW_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            result = overview(connection, row["id"], overview_request.scope, retry_failed=overview_request.retryFailed)
            pending = result["state"] == "pending"
            return JSONResponse(result, status_code=202 if pending else 200,
                                headers={"Retry-After": "2"} if pending else None)

    @app.post(OVERVIEW_PATH, operation_id="resolvePersonalOverview")
    async def post_personal_overview(request: Request, authorization: Annotated[str | None, Header()] = None):
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_START_BYTES:
                raise SessionProblem(413, "analytics_request_too_large", "Analytics request exceeds 4 KiB")
            body.extend(chunk)
        try:
            overview_request = OverviewRequest.model_validate_json(body)
        except ValidationError:
            raise SessionProblem(422, "validation_failed", "Choose a valid overview scope") from None
        return await run_in_threadpool(resolve_overview, request, authorization, overview_request)

    @app.get("/api/v1/sessions/{session_id}/analytics", operation_id="getSessionAnalytics")
    def get_session_analytics(session_id: str, request: Request,
                              authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            reference = session_reference(session_id)
            if settings.monitoring_enabled and schema_revision(connection, "api") in ANALYTICS_SCHEMA_REVISIONS:
                return analytics_response(read_analysis(connection, row["id"], reference))
            return analytics_status(connection, row["id"], reference)

    if settings.monitoring_enabled:
        @contextmanager
        def study_access(request, authorization, *, exclusive=False):
            identity = verified_identity(authorization, settings, request.app.state.clerk)
            with account_access(engine, identity, settings, exclusive=exclusive,
                                supported_revisions=STUDY_SCHEMA_REVISIONS) as (connection, row, conditions):
                require_account_conditions(row, conditions)
                yield connection, row["id"]

        register_study_routes(app, study_access)

        def accept_analysis(request, authorization, session_id, key):
            identity = verified_identity(authorization, settings, request.app.state.clerk)
            with account_access(engine, identity, settings, exclusive=True,
                                supported_revisions=ANALYTICS_SCHEMA_REVISIONS) as (connection, row, conditions):
                require_account_conditions(row, conditions)
                reference = session_reference(session_id)
                if analytics_status(connection, row["id"], reference)["state"] == "ready":
                    raise SessionProblem(409, "analytics_already_reviewed", "Reviewed analytics already exist")
                return analytics_response(start_analysis(connection, row["id"], reference, key), started=True)

        @app.post("/api/v1/sessions/{session_id}/analytics", operation_id="startSessionAnalytics")
        async def post_session_analytics(session_id: str, request: Request,
                                         idempotency_key: Annotated[UUID, Header()],
                                         authorization: Annotated[str | None, Header()] = None):
            body = bytearray()
            async for chunk in request.stream():
                if len(body) + len(chunk) > MAX_START_BYTES:
                    raise SessionProblem(413, "analytics_request_too_large", "Analytics request exceeds 4 KiB")
                body.extend(chunk)
            try:
                AnalyticsStart.model_validate_json(body)
            except ValidationError:
                raise SessionProblem(422, "validation_failed", "Use analytics request schema version 1") from None
            return await run_in_threadpool(accept_analysis, request, authorization, session_id, idempotency_key)

    chat_clear_codes = (
        "authentication_required",
        "account_restricted",
        "verification_required",
        "controlled_use_required",
    )

    @contextmanager
    def chat_account_access(request: Request, authorization: str | None, *, exclusive: bool = False):
        try:
            identity = verified_identity(authorization, settings, request.app.state.clerk)
        except AccountProblem as error:
            if error.code in chat_clear_codes:
                claims = session_claims(authorization, settings.web_origin, settings.issuer, settings.jwt_key)
                subj = claims.get("sub") if claims else None
                if isinstance(subj, str):
                    chat_store.clear_subject(subject=subj)
            raise
        try:
            with account_access(engine, identity, settings, exclusive=exclusive,
                                supported_revisions=CHAT_CONNECTIONS_SCHEMA_REVISIONS) as (connection, row, conditions):
                require_account_conditions(row, conditions)
                chat_store.register_owner(subject=identity.subject, owner_id=row["id"])
                yield identity, connection, row
        except AccountProblem as error:
            if error.code in chat_clear_codes:
                chat_store.clear_subject(subject=identity.subject)
            raise

    @app.get("/api/v1/connections/chat", operation_id="getChatConnections", response_model=ChatConnections)
    def get_chat_connections(request: Request, authorization: Annotated[str | None, Header()] = None):
        with chat_account_access(request, authorization) as (_, connection, row):
            return list_chat_connections(
                connection, row["id"], resolved_chat_adapter, local_fixture=settings.local_fixture
            )

    @app.post("/api/v1/connections/chat/{provider}/link", operation_id="startChatLink", response_model=LinkStart)
    def post_chat_link_start(provider: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        with chat_account_access(request, authorization) as (identity, connection, row):
            return start_chat_link(
                connection, row["id"], identity.session_id, provider, resolved_chat_adapter,
                local_fixture=settings.local_fixture, web_origin=settings.web_origin,
            )

    @app.post("/api/v1/connections/chat/{provider}/link/completion", operation_id="completeChatLink",
              response_model=ChatConnection)
    def post_chat_link_completion(provider: str, completion: ChatLinkCompletion, request: Request,
                                  authorization: Annotated[str | None, Header()] = None):
        outcome = None
        with chat_account_access(request, authorization, exclusive=True) as (identity, connection, row):
            try:
                completed = complete_chat_link(
                    connection, row["id"], identity.session_id, provider, completion, resolved_chat_adapter,
                    local_fixture=settings.local_fixture, credential_key=chat_credential_key,
                )
                chat_store.invalidate_provider(owner_id=row["id"], provider=parse_provider(provider))
                return completed
            except ChatProblem as error:
                if not error.committed_outcome:
                    raise
                outcome = error
        raise outcome

    @app.put("/api/v1/connections/chat/{provider}/consent", operation_id="putChatConsent",
             response_model=ChatConnection)
    def put_chat_consent_route(provider: str, consent: ChatConsentInput, request: Request,
                               authorization: Annotated[str | None, Header()] = None):
        with chat_account_access(request, authorization, exclusive=True) as (_, connection, row):
            updated = put_chat_consent(
                connection, row["id"], provider, consent, resolved_chat_adapter,
                local_fixture=settings.local_fixture,
            )
            chat_store.invalidate_provider(owner_id=row["id"], provider=parse_provider(provider))
            return updated

    @app.post("/api/v1/connections/chat/{provider}/messages", operation_id="sendChatMessage",
              response_model=ChatReply)
    def post_chat_message(provider: str, message: ChatSend, request: Request,
                          authorization: Annotated[str | None, Header()] = None):
        with chat_account_access(request, authorization) as (_, connection, row):
            owner_id = row["id"]
            prepared = prepare_chat_turn(
                connection, owner_id, provider, message, resolved_chat_adapter, chat_store,
                local_fixture=settings.local_fixture, credential_key=chat_credential_key,
            )
        try:
            reply_text = dispatch_to_provider(resolved_chat_adapter, prepared, message)
        except ChatProblem as error:
            if error.code == "provider_connection_expired":
                try:
                    with chat_account_access(request, authorization, exclusive=True) as (_, connection, row):
                        expire_chat_connection(
                            connection, row["id"], prepared.scope.provider, prepared.scope.credential_version
                        )
                        chat_store.invalidate_provider(owner_id=row["id"], provider=prepared.scope.provider)
                except (AccountProblem, ChatProblem):
                    pass
            raise

        # Pre-release server recheck: confirm active Clerk session/user, active eligible account,
        # provider qualification, matching credential generation, current consent, and open conversation.
        with chat_account_access(request, authorization) as (_, connection, row):
            try:
                return finalize_chat_turn(
                    connection, row["id"], prepared, message, reply_text,
                    resolved_chat_adapter, chat_store, local_fixture=settings.local_fixture,
                )
            except ChatProblem as error:
                if error.code in (
                    "consent_revoked",
                    "connection_required",
                    "provider_connection_expired",
                    "conversation_invalidated",
                    "provider_not_qualified",
                ):
                    chat_store.invalidate_provider(owner_id=row["id"], provider=prepared.scope.provider)
                raise

    @app.delete("/api/v1/connections/chat/{provider}/conversations/{conversationId}",
                operation_id="closeChat", status_code=204)
    def delete_chat_conversation(provider: str, conversationId: UUID, request: Request,
                                 authorization: Annotated[str | None, Header()] = None):
        parsed_provider = parse_provider(provider)
        with chat_account_access(request, authorization) as (_, _, row):
            chat_store.close_conversation(
                owner_id=row["id"], provider=parsed_provider, conversation_id=conversationId
            )
        return Response(status_code=204)

    @app.delete("/api/v1/connections/chat/{provider}", operation_id="disconnectChat", status_code=204)
    def delete_chat_connection(provider: str, request: Request,
                               authorization: Annotated[str | None, Header()] = None):
        with chat_account_access(request, authorization, exclusive=True) as (_, connection, row):
            result = disconnect_chat_local(
                connection, row["id"], provider, resolved_chat_adapter,
                local_fixture=settings.local_fixture, credential_key=chat_credential_key,
            )
            chat_store.invalidate_provider(owner_id=row["id"], provider=result.provider)
        if result.should_disconnect:
            try:
                resolved_chat_adapter.disconnect(provider=result.provider, credentials=result.credentials)
            except ChatProviderError:
                pass
        return Response(status_code=204)

    @app.get("/api/v1/qualification/reaching", operation_id="getReachingDisposition")
    def get_reaching_disposition(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SYNC_SCHEMA_REVISIONS) as (_, row, conditions):
            require_account_conditions(row, conditions)
            return reaching_disposition()

    @app.get("/api/v1/sessions", operation_id="listSessions")
    def list_owned_sessions(request: Request, authorization: Annotated[str | None, Header()] = None,
                            limit: int = Query(25, ge=1, le=50), cursor: str | None = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            require_account_conditions(row, conditions)
            durable_jobs = settings.monitoring_enabled and schema_revision(connection, "api") in ANALYTICS_SCHEMA_REVISIONS
            items, next_cursor = list_sessions(
                connection, row["id"], limit, cursor,
                analytics_states=resolve_analytics_states if durable_jobs else None,
            )
            return {"items": items, "nextCursor": next_cursor}

    @app.get("/api/v1/account/session-context", operation_id="getSessionContext", response_model=SessionContext,
             response_model_exclude_none=True)
    def get_session_context(request: Request, authorization: Annotated[str | None, Header()] = None,
                            *, sessionId: str, destination: Literal["session", "summary"]):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings,
                            supported_revisions=SESSION_SCHEMA_REVISIONS) as (connection, row, conditions):
            accepted = require_account_conditions(row, conditions)
            context = session_context(connection, row["id"], accepted.version, session_reference(sessionId), destination)
            if (dispatch_recipient and dispatch_recipient.allows_driver(row["id"])
                    and schema_revision(connection, "api") in dispatch_revisions):
                if settings.local_fixture:
                    context.syntheticDispatch = True
                elif settings.local_live:
                    context.emergencyDispatch = True
            return context

    @app.get("/api/v1/account/controlled-use", operation_id="getControlledUse", response_model=Conditions)
    def get_conditions(request: Request, authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings) as (_, _, conditions):
            if conditions is None:
                raise unavailable()
            return conditions

    @app.put("/api/v1/account/controlled-use", operation_id="acceptControlledUse", response_model=Account)
    def accept_controlled_use(acceptance: Acceptance, request: Request,
                              authorization: Annotated[str | None, Header()] = None):
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        if not acceptance.accepted:
            raise AccountProblem(422, "explicit_acceptance_required", "Explicit acceptance is required",
                                 field_errors=[{"pointer": "/accepted", "code": "required"}])
        with account_access(engine, identity, settings) as (connection, row, conditions):
            if conditions is None:
                raise unavailable()
            if acceptance.version != conditions.version:
                raise AccountProblem(409, "controlled_use_changed", "Controlled-use conditions changed")
            updated = connection.execute(text("""
                UPDATE rafiq_fixture.driver_accounts SET accepted_version = :version
                WHERE clerk_subject = :subject AND NOT restricted AND accepted_version IS DISTINCT FROM :version
            """), {"subject": identity.subject, "version": conditions.version})
            if updated.rowcount == 0:
                current = connection.execute(text("""
                    SELECT restricted, accepted_version FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :subject
                """), {"subject": identity.subject}).mappings().one()
                if current["restricted"]:
                    raise restricted(settings)
                if current["accepted_version"] != conditions.version:
                    raise unavailable()
            return account_response({**row, "accepted_version": conditions.version}, identity.email, conditions.version)

    def private_context(request: Request, authorization: str | None,
                        destination: Literal["dashboard", "readiness"],
                        link_id: str | None = None) -> DriverEntryContext | WorkspaceLinkContext:
        identity = verified_identity(authorization, settings, request.app.state.clerk)
        with account_access(engine, identity, settings) as (connection, row, conditions):
            conditions = require_account_conditions(row, conditions)
            if link_id is not None:
                problem = AccountProblem(404, "resource_unavailable", "Resource unavailable")
                try:
                    reference = UUID(link_id)
                except ValueError:
                    raise problem from None
                expires_in_ms = connection.execute(text("""
                    SELECT floor(extract(epoch FROM expires_at - statement_timestamp()) * 1000)::bigint
                    FROM rafiq_fixture.workspace_links
                    WHERE id = :reference AND driver_id = :owner
                      AND deleted_at IS NULL AND expires_at > statement_timestamp()
                """), {"reference": reference, "owner": row["id"]}).scalar_one_or_none()
                if not expires_in_ms:
                    raise problem
                return WorkspaceLinkContext(
                    destination=destination, accountId=row["id"], acceptedVersion=conditions.version,
                    expiresInMs=expires_in_ms,
                )
            return DriverEntryContext(
                destination=destination, accountId=row["id"], acceptedVersion=conditions.version,
            )

    @app.get("/api/v1/account/workspace", operation_id="getDriverWorkspace", response_model=DriverEntryContext)
    def workspace(request: Request, authorization: Annotated[str | None, Header()] = None):
        return private_context(request, authorization, "dashboard")

    @app.post("/api/v1/account/readiness", operation_id="prepareReadinessHandoff", response_model=DriverEntryContext)
    def readiness(request: Request, authorization: Annotated[str | None, Header()] = None):
        return private_context(request, authorization, "readiness")

    @app.get("/api/v1/account/links/{link_id}", operation_id="resolveWorkspaceLink", response_model=WorkspaceLinkContext)
    def workspace_link(link_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        return private_context(request, authorization, "dashboard", link_id)

    @app.post("/webhooks/clerk", operation_id="receiveClerkEvent")
    async def receive_clerk_event(request: Request):
        if callback is None:
            raise unavailable()
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 256 * 1024:
                raise AccountProblem(400, "malformed_request", "Malformed request")
            body.extend(chunk)
        headers = {key: request.headers.get(key, "") for key in ("svix-id", "svix-timestamp", "svix-signature")}

        def lookup_user(subject: str):
            return clerk_record(request.app.state.clerk, settings, f"users/{subject}", allow_missing=True)

        try:
            await run_in_threadpool(callback.receive, bytes(body), headers, lookup_user)
        except InvalidCallback:
            raise AccountProblem(400, "invalid_callback", "Invalid callback") from None
        except (LifecycleUnavailable, SQLAlchemyError):
            raise unavailable() from None
        event = json.loads(body)
        event_type = event.get("type")
        subject = (event.get("data") or {}).get("id")
        if event_type in ("user.updated", "user.deleted") and isinstance(subject, str) and SUBJECT.fullmatch(subject):
            if event_type == "user.deleted":
                chat_store.clear_subject(subject=subject)
            else:
                try:
                    with engine.begin() as connection:
                        connection.execute(
                            text("SELECT set_config('rafiq.driver_subject', :subject, true)"), {"subject": subject}
                        )
                        lifecycle = identity_lifecycle(connection, subject)
                        if lifecycle and lifecycle["state"] in ("restricted", "deleted"):
                            chat_store.clear_subject(subject=subject)
                            account_id = connection.execute(text("""
                                SELECT id FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :subject
                            """), {"subject": subject}).scalar_one_or_none()
                            if account_id is not None:
                                chat_store.clear_owner(owner_id=account_id)
                except SQLAlchemyError:
                    raise unavailable() from None
        return Response(status_code=200)

    def handle_admin_lifecycle_change(account_id: UUID, clerk_subject: str, action: Literal["suspend", "reinstate"]) -> None:
        if action == "suspend":
            chat_store.clear_owner(owner_id=account_id)
            chat_store.clear_subject(subject=clerk_subject)
        if on_admin_lifecycle_change is not None:
            on_admin_lifecycle_change(account_id, clerk_subject, action)

    if settings.monitoring_enabled:
        register_mcp_routes(
            app,
            engine=engine,
            settings=settings,
            verify_driver=verified_identity,
            account_access=account_access,
            require_conditions=require_account_conditions,
            unavailable_problem=unavailable,
            problem_factory=AccountProblem,
        )

    register_admin_routes(
        app,
        settings=settings,
        admin_engines=admin_engines,
        on_lifecycle_change=handle_admin_lifecycle_change,
        support_messenger=support_messenger,
    )

    return app


def from_environment():
    settings = AccountSettings.from_environment(os.environ)
    instance = os.environ.get("CLERK_INSTANCE_ID") or None
    signing = os.environ.get("CLERK_WEBHOOK_SIGNING_SECRET") or None
    resend_signing = os.environ.get("RESEND_WEBHOOK_SIGNING_SECRET") or None
    callback_url = os.environ.get("RAFIQ_CALLBACK_DATABASE_URL") or None
    if any((instance, signing)) and not all((instance, signing, callback_url)):
        raise ValueError("Clerk callback requires an instance ID, signing secret and database connection")
    if resend_signing and not callback_url:
        raise ValueError("Resend callback requires a signing secret and callback database connection")
    if callback_url and not any((instance, signing, resend_signing)):
        raise ValueError("Callback database connection requires Clerk or Resend webhook configuration")
    callback_engine = engine_for("callback") if callback_url else None
    callback = ClerkCallback(callback_engine, instance, signing) if instance and signing and callback_engine else None
    clip_storage = None
    live_recipient = None
    resend_alert = None
    resend_channel = None
    support_messenger = None
    managed_clients: list[httpx.Client] = []
    if settings.local_live:
        storage_client = httpx.Client(timeout=15.0, follow_redirects=False, trust_env=False)
        try:
            clip_storage = SupabaseClipStorage.from_environment(os.environ, client=storage_client)
            if clip_storage is None:
                raise ValueError("local-live mode requires RAFIQ_SUPABASE_URL and RAFIQ_SUPABASE_SECRET_KEY")
        except Exception:
            storage_client.close()
            raise
        managed_clients.append(storage_client)
        resend_key = os.environ.get("RESEND_API_KEY", "").strip()
        if resend_key or resend_signing:
            resend_from = os.environ.get("RAFIQ_RESEND_FROM", "").strip()
            if not resend_key or not resend_from:
                for client in managed_clients:
                    client.close()
                raise ValueError("Live Resend dispatch requires RESEND_API_KEY and RAFIQ_RESEND_FROM")
            resend_subject = os.environ.get("RAFIQ_RESEND_SUBJECT", "RAFIQ drowsiness alert").strip()
            resend_client = httpx.Client(timeout=5.0, trust_env=False)
            managed_clients.append(resend_client)
            resend_alert = ResendAlert(resend_client, resend_key, resend_from, resend_subject or "RAFIQ drowsiness alert")
            live_recipient = emergency_dispatch.LiveEmergencyRecipient.from_environment(os.environ)
            support_messenger = ResendSupportMessenger(
                resend_alert, live_recipient.allowed_recipients, settings.web_origin,
            )
            if resend_signing and callback_engine is not None:
                resend_channel = ResendChannel(resend_alert, callback_engine, resend_signing)
    qualified = {
        item.strip()
        for item in os.environ.get("RAFIQ_LOCAL_CHAT_QUALIFIED", "").split(",")
        if item.strip() in PROVIDERS
    }
    chat_adapter = LocalTestChatAdapter(qualified_providers=qualified) if settings.local_fixture else None
    admin_engines = (
        AdminEngines(
            auth=engine_for("admin_auth"),
            support=engine_for("admin_support") if os.environ.get("RAFIQ_ADMIN_SUPPORT_DATABASE_URL") else None,
            metrics=engine_for("admin_metrics") if os.environ.get("RAFIQ_ADMIN_METRICS_DATABASE_URL") else None,
        )
        if os.environ.get("RAFIQ_ADMIN_AUTH_DATABASE_URL")
        else None
    )
    return create_account_app(settings, engine_for("api"), callback=callback, chat_adapter=chat_adapter,
                              admin_engines=admin_engines, clip_storage=clip_storage,
                              live_recipient=live_recipient, resend_alert=resend_alert,
                              resend_channel=resend_channel, managed_clients=tuple(managed_clients),
                              support_messenger=support_messenger)
