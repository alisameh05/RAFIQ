"""Audited deployment-operator CLI for provisioning the first RAFIQ Owner."""

import argparse
from uuid import UUID, uuid4

from sqlalchemy import text

from fixture.account_lifecycle import SUBJECT
from fixture.admin_audit import record_audit_event
from fixture.admin_auth import EMAIL_RE, normalize_email
from fixture.database import ADMIN_SCHEMA_REVISIONS, engine_for, schema_revision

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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    boot = subparsers.add_parser("bootstrap-owner", help="Provision the initial RAFIQ Owner in enrollmentRequired state")
    boot.add_argument("--subject", required=True)
    boot.add_argument("--email", required=True)
    boot.add_argument("--request-id", default=None)

    args = parser.parse_args()
    engine = engine_for("migrate")
    try:
        if args.command == "bootstrap-owner":
            created = bootstrap_first_owner(engine, clerk_subject=args.subject, email=args.email, request_id=args.request_id)
            print(f"Bootstrapped Owner {created} in enrollmentRequired")
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
