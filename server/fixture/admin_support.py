"""M09 Account Support: narrow M01 lookup and rate-limited, idempotent verification/recovery requests."""

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from html import escape
import json
import re
from typing import Literal
from uuid import UUID

import httpx
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from fixture.account_lifecycle import valid_revision
from fixture.admin_audit import record_audit_event, utc_iso
from fixture.admin_auth import (
    AdminContext, AdminProblem, EMAIL_RE, enforce_rate_limit, normalize_email,
)
from fixture.database import (
    ADMIN_LIFECYCLE_SCHEMA_REVISIONS, ADMIN_SUPPORT_SCHEMA_REVISIONS, schema_revision,
)
from fixture.resend_alert import EMAIL_STYLE, ResendAlert

IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
LOOKUP_ACTOR_MAX_ATTEMPTS = 20
MESSAGE_ACTOR_MAX_ATTEMPTS = 10
MESSAGE_TARGET_MAX_ATTEMPTS = 3
LIFECYCLE_ACTOR_MAX_ATTEMPTS = 30

LIFECYCLE_REASONS: dict[Literal["suspend", "reinstate"], dict[str, str]] = {
    "suspend": {
        "controlledUseEligibility": "Controlled-use conditions or eligibility breach",
        "safetyBoundaryViolation": "Supervised or safety operating boundary breach",
        "accountSecurityRisk": "Account security or unauthorized access risk",
        "misuseOrAbuse": "Service misuse or policy violation",
    },
    "reinstate": {
        "eligibilityVerified": "Controlled-use eligibility confirmed",
        "securityResolved": "Security review completed and cleared",
        "administrativeCorrection": "Administrative review or restriction lifted",
    },
}


class SupportLookup(BaseModel):
    model_config = ConfigDict(extra="forbid")

    accountId: UUID | None = None
    registeredEmail: str | None = Field(default=None, min_length=3, max_length=320)

    @model_validator(mode="after")
    def validate_one_of(self) -> "SupportLookup":
        has_id = self.accountId is not None
        has_email = self.registeredEmail is not None
        if has_id == has_email:
            raise ValueError("Provide exactly one of accountId or registeredEmail")
        if self.registeredEmail is not None:
            normalized = normalize_email(self.registeredEmail)
            if not EMAIL_RE.fullmatch(normalized):
                raise ValueError("Valid registeredEmail is required")
            self.registeredEmail = normalized
        return self


class SupportAccount(BaseModel):
    model_config = ConfigDict(extra="forbid")

    accountId: UUID
    registeredEmail: str
    verificationStatus: Literal["verified", "unverified"]
    accountStatus: Literal["active", "restricted"]
    signedUpAt: str


class SupportMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["verification", "recovery"]


class SupportMessageStatus(BaseModel):
    model_config = ConfigDict(extra="forbid")

    state: Literal["accepted"] = "accepted"


class SupportLifecycle(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["suspend", "reinstate"]
    reasonCode: str = Field(min_length=1, max_length=64)


@contextmanager
def admin_support_tx(engine: Engine):
    try:
        with engine.begin() as connection:
            if schema_revision(connection, "admin_support") not in ADMIN_SUPPORT_SCHEMA_REVISIONS:
                raise AdminProblem(503, "admin_unavailable", "Account support database schema unavailable")
            yield connection
    except AdminProblem:
        raise
    except SQLAlchemyError:
        raise AdminProblem(503, "admin_unavailable", "Account support service temporarily unavailable") from None


def _row_to_support_account(row) -> SupportAccount:
    signed_up = row["signed_up_at"]
    signed_up_str = utc_iso(signed_up) if isinstance(signed_up, datetime) else str(signed_up)
    return SupportAccount(
        accountId=row["account_id"],
        registeredEmail=row["registered_email"],
        verificationStatus=row["verification_status"],
        accountStatus=row["account_status"],
        signedUpAt=signed_up_str,
    )


def _fetch_support_account(
    support_conn: Connection,
    *,
    account_id: UUID | None = None,
    registered_email: str | None = None,
):
    if account_id is not None:
        return support_conn.execute(
            text("""
                SELECT account_id, registered_email, verification_status, account_status, signed_up_at
                FROM rafiq_fixture.m01_support_accounts
                WHERE account_id = :account_id
            """),
            {"account_id": account_id},
        ).mappings().one_or_none()
    return support_conn.execute(
        text("""
            SELECT account_id, registered_email, verification_status, account_status, signed_up_at
            FROM rafiq_fixture.m01_support_accounts
            WHERE lower(registered_email) = :registered_email
        """),
        {"registered_email": registered_email},
    ).mappings().one_or_none()


def lookup_supported_account(
    auth_conn: Connection,
    support_engine: Engine,
    actor: AdminContext,
    payload: SupportLookup,
    *,
    request_id: str,
    now: datetime | None = None,
) -> SupportAccount:
    current = now or datetime.now(timezone.utc)
    try:
        enforce_rate_limit(
            auth_conn,
            f"support-lookup:actor:{actor.admin_id}",
            now=current,
            max_attempts=LOOKUP_ACTOR_MAX_ATTEMPTS,
        )
    except AdminProblem as err:
        if err.status == 429:
            record_audit_event(
                auth_conn,
                actor_id=actor.admin_id,
                action="admin_support_lookup",
                outcome="failed",
                request_id=request_id,
                reason_code="rate_limited",
            )
        raise

    with admin_support_tx(support_engine) as support_conn:
        row = _fetch_support_account(
            support_conn,
            account_id=payload.accountId,
            registered_email=payload.registeredEmail,
        )

    if row is None or not row["registered_email"]:
        # Never persist unmatched submitted email strings in audit or logs.
        record_audit_event(
            auth_conn,
            actor_id=actor.admin_id,
            action="admin_support_lookup",
            outcome="failed",
            request_id=request_id,
            target_reference=f"account:{payload.accountId}" if payload.accountId else None,
            target_account_id=payload.accountId,
            reason_code="not_found",
        )
        raise AdminProblem(404, "account_not_found", "Account not found", committed_outcome=True)

    account = _row_to_support_account(row)
    record_audit_event(
        auth_conn,
        actor_id=actor.admin_id,
        action="admin_support_lookup",
        outcome="succeeded",
        request_id=request_id,
        target_reference=f"account:{account.accountId}",
        target_account_id=account.accountId,
    )
    return account


def _check_message_eligibility(account: SupportAccount, kind: Literal["verification", "recovery"]) -> None:
    if account.accountStatus != "active":
        raise AdminProblem(
            409,
            "message_not_eligible",
            "Account is not eligible for support messaging",
            committed_outcome=True,
        )
    if kind == "verification" and account.verificationStatus != "unverified":
        raise AdminProblem(
            409,
            "message_not_eligible",
            "Account is already verified",
            committed_outcome=True,
        )
    if kind == "recovery" and account.verificationStatus != "verified":
        raise AdminProblem(
            409,
            "message_not_eligible",
            "Account is not eligible for a recovery email",
            committed_outcome=True,
        )


def _dispatch_clerk_support_message(
    provider: httpx.Client,
    *,
    secret_key: str,
    registered_email: str,
    kind: Literal["verification", "recovery"],
    idempotency_key: str,
) -> None:
    try:
        response = provider.post(
            "identity_lifecycle/messages",
            headers={
                "Authorization": f"Bearer {secret_key}",
                "Idempotency-Key": idempotency_key,
            },
            json={"email_address": registered_email, "kind": kind},
        )
    except httpx.HTTPError:
        raise AdminProblem(503, "identity_lifecycle_unavailable", "Identity lifecycle service unavailable") from None
    if response.status_code == 429:
        retry_after = response.headers.get("Retry-After")
        headers = {"Retry-After": retry_after} if retry_after else None
        raise AdminProblem(429, "rate_limited", "Too many requests. Try again later.", headers=headers)
    if response.status_code >= 500:
        raise AdminProblem(502, "identity_lifecycle_error", "Identity lifecycle request failed")
    if response.status_code >= 400:
        raise AdminProblem(502, "identity_lifecycle_error", "Identity lifecycle rejected the request")


SUPPORT_EMAIL_SUBJECTS: dict[Literal["verification", "recovery"], str] = {
    "verification": "Verify your RAFIQ email",
    "recovery": "Recover access to RAFIQ",
}
SUPPORT_EMAIL_STEPS: dict[Literal["verification", "recovery"], tuple[str, str]] = {
    "verification": (
        "RAFIQ support received a request to help you verify the email address on your RAFIQ account.",
        "Sign in to RAFIQ and follow the prompt to verify your email. RAFIQ sends the verification code "
        "to this address.",
    ),
    "recovery": (
        "RAFIQ support received a request to help you recover access to your RAFIQ account.",
        "Open Recover access in RAFIQ and follow the steps to reset your password.",
    ),
}
SUPPORT_EMAIL_PATHS: dict[Literal["verification", "recovery"], str] = {
    "verification": "/sign-in",
    "recovery": "/sign-in/recover",
}
SUPPORT_EMAIL_NOTICE = (
    "RAFIQ support never asks for your password or codes. If you did not ask for help, you can ignore this email."
)


def support_email(kind: Literal["verification", "recovery"], web_origin: str) -> tuple[str, str, str]:
    """Return the subject, HTML and text of a support email. It carries no codes or tokens."""
    request_line, step = SUPPORT_EMAIL_STEPS[kind]
    link = f"{web_origin.rstrip('/')}{SUPPORT_EMAIL_PATHS[kind]}"
    label = "Sign in to RAFIQ" if kind == "verification" else "Recover access"
    html = (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'{EMAIL_STYLE}</head><body style="margin:0;background:#F9F9F6;color:#202522">'
        '<main style="box-sizing:border-box;max-width:512px;margin:0 auto;padding:16px;'
        'background:#F9F9F6;color:#202522;font:400 16px/1.5 Arimo,Arial,sans-serif;text-align:left;'
        'overflow-wrap:anywhere;word-wrap:break-word">'
        f'<p style="margin:0 0 9px">{escape(request_line)}</p>'
        f'<p style="margin:0 0 9px">{escape(step)}</p>'
        f'<p style="margin:0 0 9px"><a href="{escape(link, quote=True)}" '
        f'style="color:#174EA6;text-decoration:underline">{label}</a></p>'
        f'<p style="margin:0">{escape(SUPPORT_EMAIL_NOTICE)}</p></main></body></html>'
    )
    text_body = f"{request_line}\n\n{step}\n{label}: {link}\n\n{SUPPORT_EMAIL_NOTICE}"
    return SUPPORT_EMAIL_SUBJECTS[kind], html, text_body


@dataclass(frozen=True, repr=False)
class ResendSupportMessenger:
    """`local-live` A07 delivery through the Resend adapter, restricted to approved test recipients."""

    alert: ResendAlert
    allowed_recipients: frozenset[str]
    web_origin: str

    @property
    def configured(self) -> bool:
        return bool(self.allowed_recipients)

    def send(self, *, registered_email: str, kind: Literal["verification", "recovery"],
             provider_key: str) -> None:
        if normalize_email(registered_email) not in self.allowed_recipients:
            raise AdminProblem(409, "support_recipient_not_approved",
                               "The registered email is not an approved test recipient")
        subject, html, text_body = support_email(kind, self.web_origin)
        try:
            response = self.alert.deliver(
                idempotency_key=provider_key, destination=registered_email, subject=subject,
                html=html, text=text_body, tags={"rafiq_support": kind},
            )
        except httpx.HTTPError:
            raise AdminProblem(503, "support_messaging_unavailable", "Support email service unavailable") from None
        if response.status_code == 429:
            retry_after = response.headers.get("Retry-After")
            headers = {"Retry-After": retry_after} if retry_after else None
            raise AdminProblem(429, "rate_limited", "Too many requests. Try again later.", headers=headers)
        if response.status_code >= 400:
            raise AdminProblem(502, "support_message_failed", "Support email request failed")


def prepare_support_message(
    auth_conn: Connection,
    support_engine: Engine,
    actor: AdminContext,
    *,
    account_id: UUID,
    kind: Literal["verification", "recovery"],
    idempotency_key: str | None,
    request_id: str,
    now: datetime | None = None,
) -> tuple[str | None, bool]:
    """Validate eligibility, deduplicate, rate-limit, and record durable pending intent.

    Returns (registered_email, already_accepted).
    """
    if not idempotency_key or not IDEMPOTENCY_KEY_RE.fullmatch(idempotency_key):
        raise AdminProblem(400, "idempotency_key_required", "Valid Idempotency-Key header is required")

    current = now or datetime.now(timezone.utc)
    with admin_support_tx(support_engine) as support_conn:
        row = _fetch_support_account(support_conn, account_id=account_id)

    if row is None or not row["registered_email"]:
        record_audit_event(
            auth_conn,
            actor_id=actor.admin_id,
            action="admin_support_message",
            outcome="failed",
            request_id=request_id,
            target_reference=f"account:{account_id}",
            target_account_id=account_id,
            reason_code="not_found",
        )
        raise AdminProblem(404, "account_not_found", "Account not found", committed_outcome=True)

    account = _row_to_support_account(row)

    existing = auth_conn.execute(
        text("""
            SELECT id, account_id, kind, state
            FROM rafiq_fixture.admin_support_messages
            WHERE actor_id = :actor_id AND idempotency_key = :key
            FOR UPDATE
        """),
        {"actor_id": actor.admin_id, "key": idempotency_key},
    ).mappings().one_or_none()

    if existing is not None:
        if existing["account_id"] != account_id or existing["kind"] != kind:
            record_audit_event(
                auth_conn,
                actor_id=actor.admin_id,
                action="admin_support_message",
                outcome="failed",
                request_id=request_id,
                target_reference=f"account:{account_id}",
                target_account_id=account_id,
                reason_code="idempotency_conflict",
            )
            raise AdminProblem(
                409,
                "idempotency_conflict",
                "Idempotency-Key was already used for a different request",
                committed_outcome=True,
            )
        if existing["state"] == "accepted":
            return None, True
        if existing["state"] == "pending":
            raise AdminProblem(
                409,
                "idempotency_in_progress",
                "A matching support message request is already in progress",
            )
        # state == 'failed': retryable with original key; recheck eligibility and rate limits below.

    try:
        _check_message_eligibility(account, kind)
    except AdminProblem:
        record_audit_event(
            auth_conn,
            actor_id=actor.admin_id,
            action="admin_support_message",
            outcome="failed",
            request_id=request_id,
            target_reference=f"account:{account_id}",
            target_account_id=account_id,
            reason_code="not_eligible",
        )
        raise

    try:
        enforce_rate_limit(
            auth_conn,
            f"support-msg:actor:{actor.admin_id}",
            now=current,
            max_attempts=MESSAGE_ACTOR_MAX_ATTEMPTS,
        )
        enforce_rate_limit(
            auth_conn,
            f"support-msg:target:{account_id}:{kind}",
            now=current,
            max_attempts=MESSAGE_TARGET_MAX_ATTEMPTS,
        )
    except AdminProblem as err:
        if err.status == 429:
            record_audit_event(
                auth_conn,
                actor_id=actor.admin_id,
                action="admin_support_message",
                outcome="failed",
                request_id=request_id,
                target_reference=f"account:{account_id}",
                target_account_id=account_id,
                reason_code="rate_limited",
            )
        raise

    if existing is None:
        try:
            auth_conn.execute(
                text("""
                    INSERT INTO rafiq_fixture.admin_support_messages
                        (actor_id, account_id, kind, idempotency_key, state, request_id)
                    VALUES (:actor_id, :account_id, :kind, :idempotency_key, 'pending', :request_id)
                """),
                {
                    "actor_id": actor.admin_id,
                    "account_id": account_id,
                    "kind": kind,
                    "idempotency_key": idempotency_key,
                    "request_id": request_id[:128],
                },
            )
        except IntegrityError:
            raise AdminProblem(
                409,
                "idempotency_in_progress",
                "A matching support message request is already in progress",
            ) from None
    else:
        auth_conn.execute(
            text("""
                UPDATE rafiq_fixture.admin_support_messages
                SET state = 'pending', request_id = :request_id, updated_at = clock_timestamp()
                WHERE id = :id
            """),
            {"id": existing["id"], "request_id": request_id[:128]},
        )

    return account.registeredEmail, False


def finalize_support_message(
    auth_conn: Connection,
    actor: AdminContext,
    *,
    account_id: UUID,
    kind: Literal["verification", "recovery"],
    idempotency_key: str,
    request_id: str,
    succeeded: bool,
) -> None:
    next_state = "accepted" if succeeded else "failed"
    auth_conn.execute(
        text("""
            UPDATE rafiq_fixture.admin_support_messages
            SET state = :state, request_id = :request_id, updated_at = clock_timestamp()
            WHERE actor_id = :actor_id AND idempotency_key = :key
        """),
        {
            "state": next_state,
            "request_id": request_id[:128],
            "actor_id": actor.admin_id,
            "key": idempotency_key,
        },
    )
    record_audit_event(
        auth_conn,
        actor_id=actor.admin_id,
        action="admin_support_message",
        outcome="succeeded" if succeeded else "failed",
        request_id=request_id,
        target_reference=f"account:{account_id}",
        target_account_id=account_id,
        reason_code=kind,
    )


def _lifecycle_audit_action(action: Literal["suspend", "reinstate"]) -> str:
    return "admin_support_suspend" if action == "suspend" else "admin_support_reinstate"


def _is_sqlite(conn: Connection) -> bool:
    dialect = getattr(conn, "dialect", None)
    return getattr(dialect, "name", None) == "sqlite"


def _audit_lifecycle(
    auth_conn: Connection,
    *,
    actor_id: UUID,
    action: str,
    outcome: Literal["succeeded", "failed"],
    request_id: str,
    account_id: UUID,
    reason_code: str,
) -> None:
    record_audit_event(
        auth_conn,
        actor_id=actor_id,
        action=action,
        outcome=outcome,
        request_id=request_id,
        target_reference=f"account:{account_id}",
        target_account_id=account_id,
        reason_code=reason_code,
    )


def _audit_and_raise_lifecycle(
    auth_conn: Connection,
    *,
    actor: AdminContext,
    action: str,
    request_id: str,
    account_id: UUID,
    audit_reason: str,
    status: int,
    code: str,
    title: str,
    extra: dict[str, object] | None = None,
) -> None:
    _audit_lifecycle(
        auth_conn,
        actor_id=actor.admin_id,
        action=action,
        outcome="failed",
        request_id=request_id,
        account_id=account_id,
        reason_code=audit_reason,
    )
    raise AdminProblem(status, code, title, extra=extra, committed_outcome=True)


def _fetch_lifecycle_target(auth_conn: Connection, account_id: UUID):
    if _is_sqlite(auth_conn):
        return auth_conn.execute(
            text("""
                SELECT
                    a.id AS account_id,
                    a.clerk_subject AS clerk_subject,
                    a.registered_email AS registered_email,
                    CASE WHEN a.email_verified = 1 THEN 'verified' ELSE 'unverified' END AS verification_status,
                    CASE
                        WHEN a.restricted = 1 OR l.state = 'restricted' THEN 'restricted'
                        ELSE 'active'
                    END AS account_status,
                    a.created_at AS signed_up_at,
                    COALESCE(l.provider_revision, 0) AS provider_revision,
                    COALESCE(l.restriction_revision, 0) AS restriction_revision,
                    COALESCE(l.fresh_session_after, 0) AS fresh_session_after
                FROM rafiq_fixture.driver_accounts AS a
                LEFT JOIN rafiq_fixture.driver_identity_lifecycle AS l
                    ON l.clerk_subject = a.clerk_subject
                WHERE a.id = :account_id
                  AND a.registered_email IS NOT NULL
                  AND (l.state IS NULL OR l.state <> 'deleted')
                  AND NOT EXISTS (
                      SELECT 1 FROM rafiq_fixture.lifecycle_events AS e
                      WHERE e.kind = 'account' AND e.reference = a.clerk_subject AND e.reason = 'deleted'
                  )
            """),
            {"account_id": account_id},
        ).mappings().one_or_none()
    return auth_conn.execute(
        text("SELECT * FROM rafiq_fixture.m01_support_lifecycle_target(:account_id)"),
        {"account_id": account_id},
    ).mappings().one_or_none()


def _apply_account_lifecycle(
    auth_conn: Connection,
    *,
    account_id: UUID,
    action: Literal["suspend", "reinstate"],
    provider_revision: int,
    fresh_session_after: int,
):
    if not _is_sqlite(auth_conn):
        return auth_conn.execute(
            text("""
                SELECT * FROM rafiq_fixture.m01_apply_account_lifecycle(
                    :account_id, :action, :provider_revision, :fresh_session_after
                )
            """),
            {
                "account_id": account_id,
                "action": action,
                "provider_revision": provider_revision,
                "fresh_session_after": fresh_session_after,
            },
        ).mappings().one()

    acct = auth_conn.execute(
        text("""
            SELECT id, clerk_subject, registered_email, email_verified, restricted, created_at
            FROM rafiq_fixture.driver_accounts
            WHERE id = :account_id AND registered_email IS NOT NULL
        """),
        {"account_id": account_id},
    ).mappings().one_or_none()
    if acct is None:
        return {"outcome": "not_found"}

    life = auth_conn.execute(
        text("""
            SELECT state, provider_revision, restriction_revision, fresh_session_after
            FROM rafiq_fixture.driver_identity_lifecycle
            WHERE clerk_subject = :subject
        """),
        {"subject": acct["clerk_subject"]},
    ).mappings().one_or_none()
    deleted_receipt = auth_conn.execute(
        text("""
            SELECT 1 FROM rafiq_fixture.lifecycle_events
            WHERE kind = 'account' AND reference = :subject AND reason = 'deleted'
            LIMIT 1
        """),
        {"subject": acct["clerk_subject"]},
    ).scalar_one_or_none()
    if (life is not None and life["state"] == "deleted") or deleted_receipt is not None:
        return {"outcome": "not_found"}

    current_status = "restricted" if (acct["restricted"] or (life is not None and life["state"] == "restricted")) else "active"
    verification_status = "verified" if acct["email_verified"] else "unverified"
    if (action == "suspend" and current_status == "restricted") or (action == "reinstate" and current_status == "active"):
        return {
            "outcome": "conflict",
            "account_id": acct["id"],
            "clerk_subject": acct["clerk_subject"],
            "registered_email": acct["registered_email"],
            "verification_status": verification_status,
            "account_status": current_status,
            "signed_up_at": acct["created_at"],
        }

    next_provider = max(int(life["provider_revision"]) if life else 0, provider_revision)
    if action == "suspend":
        next_restriction = max(int(life["restriction_revision"]) if life else 0, next_provider)
        next_cutoff = max(int(life["fresh_session_after"]) if life else 0, next_provider, fresh_session_after)
        auth_conn.execute(
            text("UPDATE rafiq_fixture.driver_accounts SET restricted = true WHERE id = :id"),
            {"id": acct["id"]},
        )
        auth_conn.execute(
            text("""
                INSERT INTO rafiq_fixture.driver_identity_lifecycle
                    (clerk_subject, state, provider_revision, restriction_revision, fresh_session_after)
                VALUES (:subject, 'restricted', :prov, :restr, :cutoff)
                ON CONFLICT (clerk_subject) DO UPDATE SET
                    state = 'restricted',
                    provider_revision = MAX(driver_identity_lifecycle.provider_revision, EXCLUDED.provider_revision),
                    restriction_revision = MAX(driver_identity_lifecycle.restriction_revision, EXCLUDED.restriction_revision),
                    fresh_session_after = MAX(driver_identity_lifecycle.fresh_session_after, EXCLUDED.fresh_session_after)
            """),
            {"subject": acct["clerk_subject"], "prov": next_provider, "restr": next_restriction, "cutoff": next_cutoff},
        )
        auth_conn.execute(
            text("""
                UPDATE rafiq_fixture.workspace_links
                SET deleted_at = COALESCE(deleted_at, clock_timestamp())
                WHERE driver_id = :id AND deleted_at IS NULL
            """),
            {"id": acct["id"]},
        )
        auth_conn.execute(
            text("""
                INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                VALUES ('account_restriction', :ref, :actor, :owner_id, :state)
            """),
            {"ref": str(acct["id"]), "actor": acct["clerk_subject"], "owner_id": acct["id"], "state": json.dumps({"restricted": True})},
        )
        next_status = "restricted"
    else:
        next_restriction = int(life["restriction_revision"]) if life else 0
        next_cutoff = max(int(life["fresh_session_after"]) if life else 0, next_provider, fresh_session_after)
        auth_conn.execute(
            text("UPDATE rafiq_fixture.driver_accounts SET restricted = false WHERE id = :id"),
            {"id": acct["id"]},
        )
        auth_conn.execute(
            text("""
                INSERT INTO rafiq_fixture.driver_identity_lifecycle
                    (clerk_subject, state, provider_revision, restriction_revision, fresh_session_after)
                VALUES (:subject, 'active', :prov, :restr, :cutoff)
                ON CONFLICT (clerk_subject) DO UPDATE SET
                    state = 'active',
                    provider_revision = MAX(driver_identity_lifecycle.provider_revision, EXCLUDED.provider_revision),
                    fresh_session_after = MAX(driver_identity_lifecycle.fresh_session_after, EXCLUDED.fresh_session_after)
            """),
            {"subject": acct["clerk_subject"], "prov": next_provider, "restr": next_restriction, "cutoff": next_cutoff},
        )
        auth_conn.execute(
            text("""
                INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, state)
                VALUES ('account_restriction', :ref, :actor, :owner_id, :state)
            """),
            {"ref": str(acct["id"]), "actor": acct["clerk_subject"], "owner_id": acct["id"], "state": json.dumps({"restricted": False})},
        )
        next_status = "active"

    return {
        "outcome": "committed",
        "account_id": acct["id"],
        "clerk_subject": acct["clerk_subject"],
        "registered_email": acct["registered_email"],
        "verification_status": verification_status,
        "account_status": next_status,
        "signed_up_at": acct["created_at"],
    }


def _check_lifecycle_schema(auth_conn: Connection) -> None:
    if schema_revision(auth_conn, "admin_auth") not in ADMIN_LIFECYCLE_SCHEMA_REVISIONS:
        raise AdminProblem(503, "admin_unavailable", "Account lifecycle schema unavailable")


def prepare_account_lifecycle(
    auth_conn: Connection,
    actor: AdminContext,
    *,
    account_id: UUID,
    payload: SupportLifecycle,
    idempotency_key: str | None,
    request_id: str,
    now: datetime | None = None,
) -> tuple[str | None, SupportAccount | None]:
    _check_lifecycle_schema(auth_conn)
    audit_action = _lifecycle_audit_action(payload.action)

    if payload.reasonCode not in LIFECYCLE_REASONS[payload.action]:
        record_audit_event(
            auth_conn,
            actor_id=actor.admin_id,
            action=audit_action,
            outcome="failed",
            request_id=request_id,
            target_reference=f"account:{account_id}",
            target_account_id=account_id,
            reason_code="invalid_reason_code",
        )
        raise AdminProblem(
            422,
            "validation_failed",
            "Select an approved reason code",
            field_errors=[{"pointer": "/reasonCode", "code": "invalid"}],
            committed_outcome=True,
        )

    if idempotency_key is not None and not IDEMPOTENCY_KEY_RE.fullmatch(idempotency_key):
        raise AdminProblem(400, "invalid_idempotency_key", "Valid Idempotency-Key header is required")

    existing = None
    if idempotency_key is not None:
        existing = auth_conn.execute(
            text("""
                SELECT id, account_id, action, reason_code, state, result_account
                FROM rafiq_fixture.admin_support_lifecycle_ops
                WHERE actor_id = :actor_id AND idempotency_key = :key
                FOR UPDATE
            """),
            {"actor_id": actor.admin_id, "key": idempotency_key},
        ).mappings().one_or_none()
        if existing is not None:
            if (
                existing["account_id"] != account_id
                or existing["action"] != payload.action
                or existing["reason_code"] != payload.reasonCode
            ):
                _audit_and_raise_lifecycle(
                    auth_conn,
                    actor=actor,
                    action=audit_action,
                    request_id=request_id,
                    account_id=account_id,
                    audit_reason="idempotency_conflict",
                    status=409,
                    code="idempotency_conflict",
                    title="Idempotency-Key was already used for a different request",
                )
            if existing["state"] == "committed" and existing["result_account"] is not None:
                raw_result = existing["result_account"]
                saved = SupportAccount.model_validate(
                    json.loads(raw_result) if isinstance(raw_result, str) else raw_result
                )
                return None, saved
            if existing["state"] == "pending":
                raise AdminProblem(
                    409,
                    "idempotency_in_progress",
                    "A matching lifecycle request is already in progress",
                )

    row = _fetch_lifecycle_target(auth_conn, account_id)
    if row is None or not row["registered_email"]:
        _audit_and_raise_lifecycle(
            auth_conn,
            actor=actor,
            action=audit_action,
            request_id=request_id,
            account_id=account_id,
            audit_reason="not_found",
            status=404,
            code="account_not_found",
            title="Account not found",
        )

    current_account = _row_to_support_account(row)
    if (
        (payload.action == "suspend" and current_account.accountStatus == "restricted")
        or (payload.action == "reinstate" and current_account.accountStatus == "active")
    ):
        _audit_and_raise_lifecycle(
            auth_conn,
            actor=actor,
            action=audit_action,
            request_id=request_id,
            account_id=account_id,
            audit_reason="lifecycle_conflict",
            status=409,
            code="account_lifecycle_conflict",
            title="Account status changed before this action could be applied",
            extra={"current": current_account.model_dump(mode="json")},
        )

    current = now or datetime.now(timezone.utc)
    try:
        enforce_rate_limit(
            auth_conn,
            f"support-lifecycle:actor:{actor.admin_id}",
            now=current,
            max_attempts=LIFECYCLE_ACTOR_MAX_ATTEMPTS,
        )
    except AdminProblem as err:
        if err.status == 429:
            record_audit_event(
                auth_conn,
                actor_id=actor.admin_id,
                action=audit_action,
                outcome="failed",
                request_id=request_id,
                target_reference=f"account:{account_id}",
                target_account_id=account_id,
                reason_code="rate_limited",
            )
        raise

    if idempotency_key is not None:
        if existing is None:
            try:
                auth_conn.execute(
                    text("""
                        INSERT INTO rafiq_fixture.admin_support_lifecycle_ops
                            (actor_id, account_id, action, reason_code, idempotency_key, state, request_id)
                        VALUES (:actor_id, :account_id, :action, :reason_code, :idempotency_key, 'pending', :request_id)
                    """),
                    {
                        "actor_id": actor.admin_id,
                        "account_id": account_id,
                        "action": payload.action,
                        "reason_code": payload.reasonCode,
                        "idempotency_key": idempotency_key,
                        "request_id": request_id[:128],
                    },
                )
            except IntegrityError:
                raise AdminProblem(
                    409,
                    "idempotency_in_progress",
                    "A matching lifecycle request is already in progress",
                ) from None
        else:
            auth_conn.execute(
                text("""
                    UPDATE rafiq_fixture.admin_support_lifecycle_ops
                    SET state = 'pending', request_id = :request_id, updated_at = clock_timestamp()
                    WHERE id = :id
                """),
                {"id": existing["id"], "request_id": request_id[:128]},
            )

    return row["clerk_subject"], None


def sync_clerk_lifecycle(
    provider: httpx.Client,
    *,
    secret_key: str,
    clerk_subject: str,
    action: Literal["suspend", "reinstate"],
    now: datetime | None = None,
) -> int:
    endpoint = f"users/{clerk_subject}/{'ban' if action == 'suspend' else 'unban'}"
    try:
        response = provider.post(
            endpoint,
            headers={"Authorization": f"Bearer {secret_key}"},
        )
    except httpx.HTTPError:
        raise AdminProblem(503, "identity_lifecycle_unavailable", "Identity lifecycle service unavailable") from None
    if response.status_code == 404:
        raise AdminProblem(404, "account_not_found", "Account not found")
    if response.status_code == 429:
        retry_after = response.headers.get("Retry-After")
        headers = {"Retry-After": retry_after} if retry_after else None
        raise AdminProblem(429, "rate_limited", "Too many requests. Try again later.", headers=headers)
    if response.status_code >= 500:
        raise AdminProblem(503, "identity_lifecycle_unavailable", "Identity lifecycle service unavailable")
    if response.status_code >= 400:
        raise AdminProblem(502, "identity_lifecycle_error", "Identity lifecycle rejected the request")
    try:
        data = response.json()
    except ValueError:
        data = {}
    updated_at = data.get("updated_at") if isinstance(data, dict) else None
    if valid_revision(updated_at):
        return int(updated_at)
    current = now or datetime.now(timezone.utc)
    return int(current.timestamp() * 1000)


def _mark_lifecycle_op_failed(
    auth_conn: Connection,
    actor: AdminContext,
    *,
    idempotency_key: str | None,
    request_id: str,
) -> None:
    if idempotency_key is None:
        return
    auth_conn.execute(
        text("""
            UPDATE rafiq_fixture.admin_support_lifecycle_ops
            SET state = 'failed', request_id = :request_id, updated_at = clock_timestamp()
            WHERE actor_id = :actor_id AND idempotency_key = :key
        """),
        {"actor_id": actor.admin_id, "key": idempotency_key, "request_id": request_id[:128]},
    )


def fail_account_lifecycle(
    auth_conn: Connection,
    actor: AdminContext,
    *,
    account_id: UUID,
    action: Literal["suspend", "reinstate"],
    reason_code: str,
    idempotency_key: str | None,
    request_id: str,
) -> None:
    _mark_lifecycle_op_failed(auth_conn, actor, idempotency_key=idempotency_key, request_id=request_id)
    record_audit_event(
        auth_conn,
        actor_id=actor.admin_id,
        action=_lifecycle_audit_action(action),
        outcome="failed",
        request_id=request_id,
        target_reference=f"account:{account_id}",
        target_account_id=account_id,
        reason_code=reason_code,
    )


def commit_account_lifecycle(
    auth_conn: Connection,
    actor: AdminContext,
    *,
    account_id: UUID,
    payload: SupportLifecycle,
    provider_revision: int,
    idempotency_key: str | None,
    request_id: str,
) -> tuple[SupportAccount, str]:
    _check_lifecycle_schema(auth_conn)
    audit_action = _lifecycle_audit_action(payload.action)

    result = _apply_account_lifecycle(
        auth_conn,
        account_id=account_id,
        action=payload.action,
        provider_revision=provider_revision,
        fresh_session_after=provider_revision,
    )
    outcome = result["outcome"]
    if outcome == "not_found":
        _mark_lifecycle_op_failed(auth_conn, actor, idempotency_key=idempotency_key, request_id=request_id)
        _audit_and_raise_lifecycle(
            auth_conn,
            actor=actor,
            action=audit_action,
            request_id=request_id,
            account_id=account_id,
            audit_reason="not_found",
            status=404,
            code="account_not_found",
            title="Account not found",
        )

    account = _row_to_support_account(result)
    if outcome == "conflict":
        _mark_lifecycle_op_failed(auth_conn, actor, idempotency_key=idempotency_key, request_id=request_id)
        _audit_and_raise_lifecycle(
            auth_conn,
            actor=actor,
            action=audit_action,
            request_id=request_id,
            account_id=account_id,
            audit_reason="lifecycle_conflict",
            status=409,
            code="account_lifecycle_conflict",
            title="Account status changed before this action could be applied",
            extra={"current": account.model_dump(mode="json")},
        )

    if idempotency_key is not None:
        result_expr = ":result_account" if _is_sqlite(auth_conn) else "CAST(:result_account AS jsonb)"
        auth_conn.execute(
            text(f"""
                UPDATE rafiq_fixture.admin_support_lifecycle_ops
                SET state = 'committed',
                    result_account = {result_expr},
                    request_id = :request_id,
                    updated_at = clock_timestamp()
                WHERE actor_id = :actor_id AND idempotency_key = :key
            """),
            {
                "actor_id": actor.admin_id,
                "key": idempotency_key,
                "result_account": account.model_dump_json(),
                "request_id": request_id[:128],
            },
        )

    _audit_lifecycle(
        auth_conn,
        actor_id=actor.admin_id,
        action=audit_action,
        outcome="succeeded",
        request_id=request_id,
        account_id=account_id,
        reason_code=payload.reasonCode,
    )
    return account, str(result["clerk_subject"])
