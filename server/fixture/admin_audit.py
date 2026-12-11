"""Append-only 90-day admin audit logging and action catalog."""

from datetime import datetime, timezone
import re
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import Connection

AUDIT_RETENTION_DAYS = 90

AUDIT_ACTIONS: dict[str, str] = {
    "admin_bootstrap_owner": "Bootstrap first Owner",
    "admin_invite_create": "Create staff invitation",
    "admin_invite_redeem": "Redeem staff invitation",
    "admin_mfa_enroll_start": "Start authenticator setup",
    "admin_mfa_enroll_verify": "Complete authenticator setup",
    "admin_mfa_verify": "Verify authenticator code",
    "admin_access_denied": "Access denied",
}

SAFE_TARGET_REF_RE = re.compile(r"^[A-Za-z0-9:._-]{1,128}$")


def utc_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def record_audit_event(
    connection: Connection,
    *,
    actor_id: UUID,
    action: str,
    outcome: str,
    request_id: str,
    target_reference: str | None = None,
    target_account_id: UUID | None = None,
) -> None:
    if action not in AUDIT_ACTIONS:
        raise ValueError(f"Unrecognized audit action: {action}")
    if outcome not in ("succeeded", "failed", "denied"):
        raise ValueError(f"Invalid audit outcome: {outcome}")
    if target_reference is not None and not SAFE_TARGET_REF_RE.fullmatch(target_reference):
        raise ValueError("Unsafe audit target reference")
    connection.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_audit_events
                (actor_id, action, outcome, request_id, target_reference, target_account_id)
            VALUES
                (:actor_id, :action, :outcome, :request_id, :target_reference, :target_account_id)
        """),
        {
            "actor_id": actor_id,
            "action": action,
            "outcome": outcome,
            "request_id": request_id[:128],
            "target_reference": target_reference,
            "target_account_id": target_account_id,
        },
    )
