"""DAT-03 authoritative denial and durable, owner-scoped deletion receipts."""

from sqlalchemy import text

RECOVERY_LOCK = 8427150002
SESSION_RETENTION = "interval '2160 hours'"


def session_eligibility(alias=""):
    session = alias or "sessions"
    return f"""{session}.deleted_at IS NULL AND ({session}.ended_at IS NULL OR
        {session}.ended_at + {SESSION_RETENTION} > statement_timestamp()) AND NOT EXISTS (
            SELECT 1 FROM rafiq_fixture.lifecycle_events AS event
            WHERE event.kind = 'session_expiry' AND event.reference = {session}.id::text
              AND event.owner_id = {session}.driver_id AND event.effective_at <= statement_timestamp())"""


def recovery_open(connection):
    connection.execute(text("SELECT pg_advisory_xact_lock_shared(:key)"), {"key": RECOVERY_LOCK})
    return connection.execute(text("""
        SELECT NOT closed FROM rafiq_fixture.lifecycle_recovery WHERE singleton
    """)).scalar_one_or_none() is True


def terminal_receipt(connection, kind, reference):
    return connection.execute(text("""
        SELECT coalesce(reason, 'expired') FROM rafiq_fixture.lifecycle_events
        WHERE reference = :reference AND (kind = :kind OR (:kind = 'session' AND kind = 'session_expiry'
              AND effective_at <= statement_timestamp()))
          AND actor = current_setting('rafiq.driver_subject', true)
        ORDER BY (reason = 'deleted') DESC NULLS LAST LIMIT 1
    """), {"kind": kind, "reference": str(reference)}).scalar_one_or_none()


def record_denial(connection, kind, reference, owner, *, source=None):
    connection.execute(text("""
        INSERT INTO rafiq_fixture.lifecycle_events (kind, reference, actor, owner_id, source_id, reason)
        VALUES (:kind, :reference, current_setting('rafiq.driver_subject', true),
                :owner, :source, 'deleted')
        ON CONFLICT DO NOTHING
    """), {"kind": kind, "reference": str(reference), "owner": owner, "source": source})


def withdraw_registered_email(connection, owner):
    """Hide a deleted account from staff lookup now; its row stays until the purge deadline."""
    connection.execute(text("""
        UPDATE rafiq_fixture.driver_accounts SET registered_email = NULL, email_verified = false WHERE id = :owner
    """), {"owner": owner})
