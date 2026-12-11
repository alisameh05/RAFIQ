"""Audited deployment-operator CLI for provisioning the first RAFIQ Owner."""

import argparse
from datetime import datetime, timezone
from uuid import UUID, uuid4

from sqlalchemy import text

from fixture.account_lifecycle import SUBJECT
from fixture.admin_audit import purge_expired_admin_audit, record_audit_event
from fixture.admin_auth import EMAIL_RE, clear_principal_mfa_and_sessions, normalize_email
from fixture.database import ADMIN_AUDIT_SCHEMA_REVISIONS, ADMIN_SCHEMA_REVISIONS, engine_for, schema_revision

ADMIN_BOOTSTRAP_LOCK = 91827364


def _require_migration_schema(connection) -> None:
    if schema_revision(connection, "migrate") not in ADMIN_SCHEMA_REVISIONS:
        raise RuntimeError("Admin operator requires the migration principal and 0029+ schema")


def bootstrap_first_owner(engine, *, clerk_subject: str, email: str, request_id: str | None = None) -> UUID:
    normalized = normalize_email(email)
    if not SUBJECT.fullmatch(clerk_subject):
        raise ValueError("Invalid Clerk subject")
    if not EMAIL_RE.fullmatch(normalized):
        raise ValueError("Invalid email address")
    correlation = request_id or f"op-bootstrap-{uuid4()}"
    with engine.begin() as connection:
        _require_migration_schema(connection)
        connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ADMIN_BOOTSTRAP_LOCK})
        existing_owner = connection.execute(
            text("SELECT id FROM rafiq_fixture.admin_principals WHERE role = 'owner' AND state <> 'revoked' LIMIT 1")
        ).scalar_one_or_none()
        if existing_owner is not None:
            raise RuntimeError("An Owner principal is already provisioned")
        conflict = connection.execute(
            text("""
                SELECT id FROM rafiq_fixture.admin_principals
                WHERE clerk_subject = :subject OR normalized_email = :email
            """),
            {"subject": clerk_subject, "email": normalized},
        ).scalar_one_or_none()
        if conflict is not None:
            raise RuntimeError("Clerk subject or email already belongs to an admin principal")
        admin_id = connection.execute(
            text("""
                INSERT INTO rafiq_fixture.admin_principals
                    (clerk_subject, normalized_email, role, state,
                     perm_view_metrics, perm_account_support, perm_suspension)
                VALUES (:subject, :email, 'owner', 'enrollmentRequired', true, true, true)
                RETURNING id
            """),
            {"subject": clerk_subject, "email": normalized},
        ).scalar_one()
        record_audit_event(
            connection,
            actor_id=admin_id,
            action="admin_bootstrap_owner",
            outcome="succeeded",
            request_id=correlation,
            target_reference=f"admin:{admin_id}",
        )
        return admin_id


def recover_last_owner_mfa(
    engine,
    *,
    email: str | None = None,
    admin_id: UUID | None = None,
    request_id: str | None = None,
    now: datetime | None = None,
) -> UUID:
    if (email is None) == (admin_id is None):
        raise ValueError("Provide exactly one of email or admin_id")
    normalized = normalize_email(email) if email is not None else None
    if normalized is not None and not EMAIL_RE.fullmatch(normalized):
        raise ValueError("Invalid email address")
    current = now or datetime.now(timezone.utc)
    correlation = request_id or f"op-recover-{uuid4()}"

    with engine.begin() as connection:
        _require_migration_schema(connection)
        connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": ADMIN_BOOTSTRAP_LOCK})
        if admin_id is not None:
            target = connection.execute(
                text("""
                    SELECT id, role, state
                    FROM rafiq_fixture.admin_principals
                    WHERE id = :admin_id
                    FOR UPDATE
                """),
                {"admin_id": admin_id},
            ).mappings().one_or_none()
        else:
            target = connection.execute(
                text("""
                    SELECT id, role, state
                    FROM rafiq_fixture.admin_principals
                    WHERE normalized_email = :email
                    FOR UPDATE
                """),
                {"email": normalized},
            ).mappings().one_or_none()

        if target is None or target["role"] != "owner" or target["state"] == "revoked":
            raise RuntimeError("Target active or enrollment-required Owner not found")

        other_active = connection.execute(
            text("""
                SELECT id FROM rafiq_fixture.admin_principals
                WHERE role = 'owner' AND state = 'active' AND id <> :admin_id
                LIMIT 1
            """),
            {"admin_id": target["id"]},
        ).scalar_one_or_none()
        if other_active is not None:
            raise RuntimeError("Another active Owner exists; use A08 Staff Access to reset authenticator")

        connection.execute(
            text("DELETE FROM rafiq_fixture.admin_recovery_codes WHERE admin_id = :admin_id"),
            {"admin_id": target["id"]},
        )
        clear_principal_mfa_and_sessions(connection, target["id"], current)
        record_audit_event(
            connection,
            actor_id=target["id"],
            action="admin_operator_mfa_recover",
            outcome="succeeded",
            request_id=correlation,
            target_reference=f"admin:{target['id']}",
        )
        return target["id"]


def purge_expired_audit_cli(engine, *, limit: int = 500, now: datetime | None = None) -> int:
    with engine.begin() as connection:
        if schema_revision(connection, "migrate") not in ADMIN_AUDIT_SCHEMA_REVISIONS:
            raise RuntimeError("Audit purge requires the migration principal and 0034+ schema")
        return purge_expired_admin_audit(connection, limit=limit, now=now)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    boot = subparsers.add_parser("bootstrap-owner", help="Provision the initial RAFIQ Owner in enrollmentRequired state")
    boot.add_argument("--subject", required=True)
    boot.add_argument("--email", required=True)
    boot.add_argument("--request-id", default=None)

    recover = subparsers.add_parser("recover-last-owner", help="Reset MFA for the last Owner after lockout")
    recover_target = recover.add_mutually_exclusive_group(required=True)
    recover_target.add_argument("--email", default=None)
    recover_target.add_argument("--admin-id", default=None)
    recover.add_argument("--request-id", default=None)

    purge_audit = subparsers.add_parser("purge-audit", help="Purge admin audit events past 90-day retention")
    purge_audit.add_argument("--limit", type=int, default=500)

    args = parser.parse_args()
    engine = engine_for("migrate")
    try:
        if args.command == "bootstrap-owner":
            created = bootstrap_first_owner(engine, clerk_subject=args.subject, email=args.email, request_id=args.request_id)
            print(f"Bootstrapped Owner {created} in enrollmentRequired")
        elif args.command == "recover-last-owner":
            recovered = recover_last_owner_mfa(
                engine,
                email=args.email,
                admin_id=UUID(args.admin_id) if args.admin_id else None,
                request_id=args.request_id,
            )
            print(f"Recovered last Owner {recovered} into enrollmentRequired")
        elif args.command == "purge-audit":
            purged = purge_expired_audit_cli(engine, limit=args.limit)
            print(f"Purged {purged} expired admin audit records")
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
