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
    "admin_mfa_recover": "Recover admin MFA",
    "admin_staff_mfa_reset": "Reset staff authenticator",
    "admin_operator_mfa_recover": "Recover last Owner MFA via operator CLI",
    "admin_staff_access_update": "Update staff access",
    "admin_staff_revoke": "Revoke staff access",
    "admin_support_lookup": "Look up driver account",
    "admin_support_message": "Send driver support message",
    "admin_support_suspend": "Suspend driver account",
    "admin_support_reinstate": "Reinstate driver account",
    "admin_adoption_read": "Read adoption aggregates",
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
    reason_code: str | None = None,
) -> None:
    if action not in AUDIT_ACTIONS:
        raise ValueError(f"Unrecognized audit action: {action}")
    if outcome not in ("succeeded", "failed", "denied"):
        raise ValueError(f"Invalid audit outcome: {outcome}")
    if target_reference is not None and not SAFE_TARGET_REF_RE.fullmatch(target_reference):
        raise ValueError("Unsafe audit target reference")
    if reason_code is not None and not SAFE_TARGET_REF_RE.fullmatch(reason_code):
        raise ValueError("Unsafe audit reason code")
    connection.execute(
        text("""
            INSERT INTO rafiq_fixture.admin_audit_events
                (actor_id, action, outcome, request_id, target_reference, target_account_id, reason_code)
            VALUES
                (:actor_id, :action, :outcome, :request_id, :target_reference, :target_account_id, :reason_code)
        """),
        {
            "actor_id": actor_id,
            "action": action,
            "outcome": outcome,
            "request_id": request_id[:128],
            "target_reference": target_reference,
            "target_account_id": target_account_id,
            "reason_code": reason_code,
        },
    )
