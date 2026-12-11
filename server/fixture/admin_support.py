"""M09 Account Support: narrow M01 lookup and rate-limited, idempotent verification/recovery requests."""

from contextlib import contextmanager
from datetime import datetime, timezone
import re
from typing import Literal
from uuid import UUID

import httpx
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from fixture.admin_audit import record_audit_event, utc_iso
from fixture.admin_auth import (
    AdminContext, AdminProblem, EMAIL_RE, enforce_rate_limit, normalize_email,
)
from fixture.database import ADMIN_SUPPORT_SCHEMA_REVISIONS, schema_revision

IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
LOOKUP_ACTOR_MAX_ATTEMPTS = 20
MESSAGE_ACTOR_MAX_ATTEMPTS = 10
MESSAGE_TARGET_MAX_ATTEMPTS = 3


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
