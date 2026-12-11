"""Append-only 90-day admin audit logging, retention scrub/purge, and Owner query projections."""

import base64
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import re
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict
from sqlalchemy import text
from sqlalchemy.engine import Connection

AUDIT_RETENTION_DAYS = 90
AUDIT_CURSOR_RE = re.compile(r"^[A-Za-z0-9_-]{1,512}$")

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
    "admin_audit_read": "Read audit history",
    "admin_access_denied": "Access denied",
}

SAFE_TARGET_REF_RE = re.compile(r"^[A-Za-z0-9:._-]{1,128}$")
AuditOutcome = Literal["succeeded", "failed", "denied"]


class AuditEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    actorId: UUID
    action: str
    outcome: AuditOutcome
    at: str
    requestId: str
    targetReference: str | None
    reasonCode: str | None


class AuditPage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[AuditEvent]
    nextCursor: str | None


class AuditActorOption(BaseModel):
    model_config = ConfigDict(extra="forbid")

    actorId: UUID
    role: Literal["owner", "staff"] | None = None
    state: Literal["active", "enrollmentRequired", "revoked"] | None = None


class AuditActionOption(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: str
    label: str


class AuditOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    actors: list[AuditActorOption]
    actions: list[AuditActionOption]


def utc_iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _is_sqlite(connection: Connection) -> bool:
    return connection.dialect.name == "sqlite"


def _parse_utc(value: datetime | str) -> datetime:
    if isinstance(value, datetime):
        dt = value
    else:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _raise_audit_problem(
    status: int,
    code: str,
    title: str,
    *,
    field_errors: list[dict[str, str]] | None = None,
) -> None:
    from fixture.admin_auth import AdminProblem

    raise AdminProblem(status, code, title, field_errors=field_errors)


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


def scrub_admin_audit_driver(connection: Connection, driver_id: UUID | str) -> int:
    """Scrub linked driver identifiers from retained admin audit rows upon account deletion."""
    account_uuid = driver_id if isinstance(driver_id, UUID) else UUID(str(driver_id))
    if _is_sqlite(connection):
        now_iso = datetime.now(timezone.utc).isoformat()
        connection.execute(text("SELECT set_config('rafiq.audit_scrub', 'on', true)"))
        result = connection.execute(
            text("""
                UPDATE rafiq_fixture.admin_audit_events
                SET target_reference = NULL,
                    target_account_id = NULL,
                    scrubbed_at = COALESCE(scrubbed_at, :now)
                WHERE (
                    target_account_id = :account_id
                    OR target_reference = :target_ref
                )
                  AND (
                    target_account_id IS NOT NULL
                    OR target_reference IS NOT NULL
                    OR scrubbed_at IS NULL
                )
            """),
            {
                "now": now_iso,
                "account_id": str(account_uuid),
                "target_ref": f"account:{account_uuid}",
            },
        )
        return int(result.rowcount or 0)
    scrubbed = connection.execute(
        text("SELECT rafiq_fixture.m09_scrub_deleted_driver_audit(:account_id)"),
        {"account_id": account_uuid},
    ).scalar_one()
    return int(scrubbed or 0)


def purge_expired_admin_audit(
    connection: Connection,
    *,
    limit: int = 500,
    now: datetime | None = None,
) -> int:
    """Delete admin audit events whose 90-day retention window has expired."""
    bounded_limit = max(1, min(int(limit), 5000))
    if _is_sqlite(connection):
        current = _parse_utc(now) if now is not None else datetime.now(timezone.utc)
        rows = connection.execute(
            text("SELECT id, retention_expires_at FROM rafiq_fixture.admin_audit_events")
        ).mappings().all()
        expired_ids = [
            row["id"]
            for row in rows
            if _parse_utc(row["retention_expires_at"]) <= current
        ][:bounded_limit]
        if not expired_ids:
            return 0
        connection.execute(text("SELECT set_config('rafiq.audit_purge', 'on', true)"))
        deleted = 0
        for row_id in expired_ids:
            res = connection.execute(
                text("DELETE FROM rafiq_fixture.admin_audit_events WHERE id = :id"),
                {"id": str(row_id)},
            )
            deleted += int(res.rowcount or 0)
        return deleted
    if now is None:
        purged = connection.execute(
            text("SELECT rafiq_fixture.m09_purge_expired_admin_audit(:limit)"),
            {"limit": bounded_limit},
        ).scalar_one()
        return int(purged or 0)
    connection.execute(text("SELECT set_config('rafiq.audit_purge', 'on', true)"))
    res = connection.execute(
        text("""
            WITH expired AS (
                SELECT id
                FROM rafiq_fixture.admin_audit_events
                WHERE retention_expires_at <= :now
                ORDER BY retention_expires_at ASC, id ASC
                LIMIT :limit
            )
            DELETE FROM rafiq_fixture.admin_audit_events AS a
            USING expired
            WHERE a.id = expired.id
        """),
        {"now": _parse_utc(now), "limit": bounded_limit},
    )
    return int(res.rowcount or 0)


def _audit_filter_scope(
    *,
    caller_admin_id: UUID,
    actor_id: UUID | None,
    action: str | None,
    outcome: AuditOutcome | None,
    from_utc: datetime | None,
    before_utc: datetime | None,
) -> str:
    payload = repr((
        str(caller_admin_id),
        str(actor_id) if actor_id is not None else None,
        action,
        outcome,
        from_utc.isoformat() if from_utc is not None else None,
        before_utc.isoformat() if before_utc is not None else None,
    ))
    return sha256(payload.encode("utf-8")).hexdigest()


def _encode_audit_cursor(*, scope: str, at: datetime, event_id: UUID) -> str:
    payload = json.dumps(
        {"scope": scope, "at": at.astimezone(timezone.utc).isoformat(), "id": str(event_id)},
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_audit_cursor(cursor: str, *, expected_scope: str) -> tuple[datetime, UUID]:
    try:
        if not AUDIT_CURSOR_RE.fullmatch(cursor):
            raise ValueError()
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if not isinstance(data, dict) or data.get("scope") != expected_scope:
            raise ValueError()
        cursor_at = datetime.fromisoformat(data["at"])
        if cursor_at.tzinfo is None:
            raise ValueError()
        return cursor_at.astimezone(timezone.utc), UUID(data["id"])
    except (ValueError, KeyError, TypeError, OverflowError):
        _raise_audit_problem(422, "invalid_audit_cursor", "Restart the audit search")
        raise AssertionError("unreachable")


def _row_to_audit_event(row) -> AuditEvent:
    actor_raw = row["actor_id"]
    actor_uuid = actor_raw if isinstance(actor_raw, UUID) else UUID(str(actor_raw))
    at_val = _parse_utc(row["at"])
    return AuditEvent(
        actorId=actor_uuid,
        action=row["action"],
        outcome=row["outcome"],
        at=utc_iso(at_val),
        requestId=row["request_id"],
        targetReference=row["target_reference"],
        reasonCode=row["reason_code"],
    )


def list_admin_audit(
    connection: Connection,
    caller_admin_id: UUID,
    *,
    cursor: str | None = None,
    limit: int = 25,
    from_at: datetime | None = None,
    before_at: datetime | None = None,
    actor_id: UUID | None = None,
    action: str | None = None,
    outcome: AuditOutcome | None = None,
    now: datetime | None = None,
) -> AuditPage:
    if limit < 1 or limit > 100:
        _raise_audit_problem(
            422,
            "validation_failed",
            "Limit must be between 1 and 100",
            field_errors=[{"pointer": "/limit", "code": "invalid"}],
        )
    if action is not None and action not in AUDIT_ACTIONS:
        _raise_audit_problem(
            422,
            "validation_failed",
            "Select a recognized audit action",
            field_errors=[{"pointer": "/action", "code": "invalid"}],
        )
    if outcome is not None and outcome not in ("succeeded", "failed", "denied"):
        _raise_audit_problem(
            422,
            "validation_failed",
            "Select a valid audit outcome",
            field_errors=[{"pointer": "/outcome", "code": "invalid"}],
        )
    if from_at is not None and from_at.tzinfo is None:
        _raise_audit_problem(
            422,
            "validation_failed",
            "Date bounds must include a time zone",
            field_errors=[{"pointer": "/from", "code": "invalid"}],
        )
    if before_at is not None and before_at.tzinfo is None:
        _raise_audit_problem(
            422,
            "validation_failed",
            "Date bounds must include a time zone",
            field_errors=[{"pointer": "/before", "code": "invalid"}],
        )

    from_utc = from_at.astimezone(timezone.utc) if from_at is not None else None
    before_utc = before_at.astimezone(timezone.utc) if before_at is not None else None
    if from_utc is not None and before_utc is not None and from_utc >= before_utc:
        _raise_audit_problem(
            422,
            "validation_failed",
            "End date must be after start date",
            field_errors=[{"pointer": "/from", "code": "invalid"}, {"pointer": "/before", "code": "invalid"}],
        )

    scope = _audit_filter_scope(
        caller_admin_id=caller_admin_id,
        actor_id=actor_id,
        action=action,
        outcome=outcome,
        from_utc=from_utc,
        before_utc=before_utc,
    )
    cursor_key: tuple[datetime, UUID] | None = None
    if cursor is not None:
        cursor_key = _decode_audit_cursor(cursor, expected_scope=scope)

    current = _parse_utc(now) if now is not None else datetime.now(timezone.utc)
    retention_cutoff = current - timedelta(days=AUDIT_RETENTION_DAYS)
    effective_from = max(from_utc, retention_cutoff) if from_utc is not None else retention_cutoff

    if before_utc is not None and before_utc <= effective_from:
        return AuditPage(items=[], nextCursor=None)
    if cursor_key is not None and cursor_key[0] < retention_cutoff:
        return AuditPage(items=[], nextCursor=None)

    if _is_sqlite(connection):
        raw_rows = connection.execute(
            text("""
                SELECT id, actor_id, action, outcome, at, request_id, target_reference, reason_code, retention_expires_at
                FROM rafiq_fixture.admin_audit_events
            """)
        ).mappings().all()
        filtered = []
        for row in raw_rows:
            row_at = _parse_utc(row["at"])
            row_exp = _parse_utc(row["retention_expires_at"])
            row_id = row["id"] if isinstance(row["id"], UUID) else UUID(str(row["id"]))
            row_actor = row["actor_id"] if isinstance(row["actor_id"], UUID) else UUID(str(row["actor_id"]))
            if row_at < effective_from or row_exp <= current:
                continue
            if before_utc is not None and row_at >= before_utc:
                continue
            if actor_id is not None and row_actor != actor_id:
                continue
            if action is not None and row["action"] != action:
                continue
            if outcome is not None and row["outcome"] != outcome:
                continue
            if cursor_key is not None and (row_at, row_id) >= cursor_key:
                continue
            filtered.append((row_at, row_id, row))
        filtered.sort(key=lambda item: (item[0], item[1]), reverse=True)
        has_more = len(filtered) > limit
        page = filtered[:limit]
        next_cursor = (
            _encode_audit_cursor(scope=scope, at=page[-1][0], event_id=page[-1][1])
            if has_more and page
            else None
        )
        return AuditPage(items=[_row_to_audit_event(item[2]) for item in page], nextCursor=next_cursor)

    clauses = [
        "at >= :effective_from",
        "retention_expires_at > :current",
    ]
    params: dict[str, object] = {
        "effective_from": effective_from,
        "current": current,
        "limit_plus_one": limit + 1,
    }
    if before_utc is not None:
        clauses.append("at < :before_utc")
        params["before_utc"] = before_utc
    if actor_id is not None:
        clauses.append("actor_id = :actor_id")
        params["actor_id"] = actor_id
    if action is not None:
        clauses.append("action = :action")
        params["action"] = action
    if outcome is not None:
        clauses.append("outcome = :outcome")
        params["outcome"] = outcome
    if cursor_key is not None:
        clauses.append("(at < :cursor_at OR (at = :cursor_at AND id < :cursor_id))")
        params["cursor_at"] = cursor_key[0]
        params["cursor_id"] = cursor_key[1]

    where_sql = " AND ".join(clauses)
    rows = connection.execute(
        text(f"""
            SELECT id, actor_id, action, outcome, at, request_id, target_reference, reason_code
            FROM rafiq_fixture.admin_audit_events
            WHERE {where_sql}
            ORDER BY at DESC, id DESC
            LIMIT :limit_plus_one
        """),
        params,
    ).mappings().all()

    has_more = len(rows) > limit
    page_rows = rows[:limit]
    next_cursor = (
        _encode_audit_cursor(
            scope=scope,
            at=_parse_utc(page_rows[-1]["at"]),
            event_id=page_rows[-1]["id"],
        )
        if has_more and page_rows
        else None
    )
    return AuditPage(
        items=[_row_to_audit_event(row) for row in page_rows],
        nextCursor=next_cursor,
    )


def list_admin_audit_options(
    connection: Connection,
    *,
    now: datetime | None = None,
) -> AuditOptions:
    """Return authorized opaque actor options (including historical/revoked actors) and recognized actions."""
    current = _parse_utc(now) if now is not None else datetime.now(timezone.utc)
    retention_cutoff = current - timedelta(days=AUDIT_RETENTION_DAYS)

    if _is_sqlite(connection):
        principals = {
            (row["id"] if isinstance(row["id"], UUID) else UUID(str(row["id"]))): (row["role"], row["state"])
            for row in connection.execute(
                text("SELECT id, role, state FROM rafiq_fixture.admin_principals")
            ).mappings().all()
        }
        retained_actors = set(principals.keys())
        for row in connection.execute(
            text("SELECT actor_id, at, retention_expires_at FROM rafiq_fixture.admin_audit_events")
        ).mappings().all():
            if _parse_utc(row["at"]) >= retention_cutoff and _parse_utc(row["retention_expires_at"]) > current:
                aid = row["actor_id"] if isinstance(row["actor_id"], UUID) else UUID(str(row["actor_id"]))
                retained_actors.add(aid)
        actors = [
            AuditActorOption(
                actorId=aid,
                role=principals[aid][0] if aid in principals else None,
                state=principals[aid][1] if aid in principals else None,
            )
            for aid in sorted(retained_actors, key=str)
        ]
    else:
        rows = connection.execute(
            text("""
                WITH audit_actors AS (
                    SELECT DISTINCT actor_id
                    FROM rafiq_fixture.admin_audit_events
                    WHERE at >= :retention_cutoff
                      AND retention_expires_at > :current
                ),
                all_actors AS (
                    SELECT id AS actor_id FROM rafiq_fixture.admin_principals
                    UNION
                    SELECT actor_id FROM audit_actors
                )
                SELECT a.actor_id, p.role, p.state
                FROM all_actors AS a
                LEFT JOIN rafiq_fixture.admin_principals AS p ON p.id = a.actor_id
                ORDER BY a.actor_id ASC
            """),
            {"retention_cutoff": retention_cutoff, "current": current},
        ).mappings().all()
        actors = [
            AuditActorOption(
                actorId=row["actor_id"],
                role=row["role"],
                state=row["state"],
            )
            for row in rows
        ]

    actions = [
        AuditActionOption(action=action_key, label=label)
        for action_key, label in AUDIT_ACTIONS.items()
    ]
    return AuditOptions(actors=actors, actions=actions)
