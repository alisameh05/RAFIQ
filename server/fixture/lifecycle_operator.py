"""Isolated DAT-03 restore and active-store purge operations.

The operator connects with the migration principal. The journal and recovery
singleton must remain current when replacing application data with a snapshot.
"""

import argparse
from datetime import datetime, timezone
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from fixture.admin_audit import purge_expired_admin_audit, scrub_admin_audit_driver
from fixture.adoption import scrub_adoption_driver, scrub_adoption_session
from fixture.chat_connections import clear_owner_chat_records
from fixture.data_lifecycle import RECOVERY_LOCK, SESSION_RETENTION, withdraw_registered_email
from fixture.database import (
    ADMIN_AUDIT_SCHEMA_REVISIONS,
    ADMIN_SUPPORT_SCHEMA_REVISIONS,
    ADOPTION_SCHEMA_REVISIONS,
    CHAT_CONNECTIONS_SCHEMA_REVISIONS,
    DATA_LIFECYCLE_SCHEMA_REVISIONS, EMAIL_ONLY_EMERGENCY_SCHEMA_REVISIONS,
    EMERGENCY_DISPATCH_SCHEMA_REVISIONS, EMERGENCY_SCHEMA_REVISIONS,
    MCP_LIVE_SCHEMA_REVISIONS,
    engine_for, schema_revision,
)
from fixture.emergency_contacts import invalidate_destination


def lock_operator(connection):
    if schema_revision(connection, "migrate") not in DATA_LIFECYCLE_SCHEMA_REVISIONS:
        raise RuntimeError("Lifecycle operations require the current migration principal and schema")
    connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": RECOVERY_LOCK})
    return connection.execute(text("""
        SELECT closed, replayed_through FROM rafiq_fixture.lifecycle_recovery WHERE singleton
    """)).mappings().one()


def begin_recovery(engine):
    with engine.begin() as connection:
        if lock_operator(connection)["closed"]:
            raise RuntimeError("Recovery is already closed; resume the existing replay")
        connection.execute(text("""
            UPDATE rafiq_fixture.lifecycle_recovery
            SET closed = true, replayed_through = 0 WHERE singleton
        """))


def replay_event(connection, event):
    kind = event["kind"]
    params = {**event, "at": event["effective_at"]}
    if kind == "identity":
        connection.execute(text("""
            INSERT INTO rafiq_fixture.driver_identity_lifecycle
                (clerk_subject, state, provider_revision, restriction_revision, fresh_session_after)
            VALUES (:clerk_subject, :state, :provider_revision, :restriction_revision, :fresh_session_after)
            ON CONFLICT (clerk_subject) DO UPDATE SET state = excluded.state,
                provider_revision = excluded.provider_revision, restriction_revision = excluded.restriction_revision,
                fresh_session_after = greatest(driver_identity_lifecycle.fresh_session_after, excluded.fresh_session_after)
            WHERE driver_identity_lifecycle.state <> 'deleted'
        """), event["state"])
    elif kind == "withdrawal":
        connection.execute(text("""
            UPDATE rafiq_fixture.driver_accounts
            SET recording_settings = CASE WHEN recording_revision <= :revision
                    THEN jsonb_set(recording_settings, '{enabled}', 'false') ELSE recording_settings END,
                recording_revision = greatest(recording_revision, :revision),
                recording_withdrawal_revision = greatest(recording_withdrawal_revision, :revision)
            WHERE id = :owner_id AND clerk_subject = :actor
        """), {**params, "revision": event["state"]["revision"]})
    elif kind == "session":
        connection.execute(text("""
            UPDATE rafiq_fixture.sessions SET deleted_at = least(deleted_at, :at)
            WHERE id = CAST(:reference AS uuid) AND driver_id = :owner_id
        """), params)
        if schema_revision(connection, "migrate") in ADOPTION_SCHEMA_REVISIONS:
            scrub_adoption_session(connection, event["reference"])
    elif kind == "clip":
        connection.execute(text("""
            UPDATE rafiq_fixture.clips SET deleted_at = least(deleted_at, :at), state = 'unavailable',
                unavailable_reason = :reason, content = NULL, content_sha256 = NULL
            WHERE id = CAST(:reference AS uuid) AND driver_id = :owner_id
        """), params)
    elif kind == "link":
        connection.execute(text("""
            UPDATE rafiq_fixture.workspace_links SET deleted_at = least(deleted_at, :at)
            WHERE id = CAST(:reference AS uuid) AND driver_id = :owner_id
        """), params)
    elif kind == "account":
        if schema_revision(connection, "migrate") in ADMIN_SUPPORT_SCHEMA_REVISIONS:
            withdraw_registered_email(connection, event["owner_id"])
        if schema_revision(connection, "migrate") in CHAT_CONNECTIONS_SCHEMA_REVISIONS:
            clear_owner_chat_records(connection, event["owner_id"])
        if schema_revision(connection, "migrate") in ADOPTION_SCHEMA_REVISIONS:
            scrub_adoption_driver(connection, event["owner_id"])
        if schema_revision(connection, "migrate") in ADMIN_AUDIT_SCHEMA_REVISIONS:
            scrub_admin_audit_driver(connection, event["owner_id"])
        if schema_revision(connection, "migrate") in MCP_LIVE_SCHEMA_REVISIONS:
            connection.execute(
                text("SELECT rafiq_fixture.mcp_clear_driver_state(:owner)"),
                {"owner": event["owner_id"]},
            )
    elif kind == "account_restriction":
        connection.execute(text("""
            UPDATE rafiq_fixture.driver_accounts
            SET restricted = :restricted
            WHERE id = :owner_id AND clerk_subject = :actor
        """), {**params, "restricted": bool(event["state"]["restricted"])})
    elif kind == "chat_connection":
        state = event["state"]
        chat_params = {
            **params,
            "provider": state["provider"],
            "generation": int(state["generation"]),
        }
        action = state["action"]
        if action == "disconnect":
            connection.execute(text("""
                UPDATE rafiq_fixture.chat_connections
                SET connection_status = 'disconnected',
                    external_account_digest = NULL,
                    encrypted_credentials = NULL,
                    consent_decision = 'revoked',
                    accepted_disclosure_version = NULL,
                    consented_at = NULL,
                    revoked_at = COALESCE(revoked_at, :at),
                    disconnected_at = COALESCE(disconnected_at, :at),
                    updated_at = greatest(updated_at, :at)
                WHERE driver_id = :owner_id AND provider = :provider
                  AND credential_generation <= :generation
            """), chat_params)
        elif action == "expire":
            connection.execute(text("""
                UPDATE rafiq_fixture.chat_connections
                SET connection_status = 'expired',
                    encrypted_credentials = NULL,
                    updated_at = greatest(updated_at, :at)
                WHERE driver_id = :owner_id AND provider = :provider
                  AND credential_generation <= :generation
                  AND connection_status <> 'disconnected'
            """), chat_params)
        elif action == "revoke":
            connection.execute(text("""
                UPDATE rafiq_fixture.chat_connections
                SET consent_decision = 'revoked',
                    accepted_disclosure_version = NULL,
                    consented_at = NULL,
                    revoked_at = COALESCE(revoked_at, :at),
                    updated_at = greatest(updated_at, :at)
                WHERE driver_id = :owner_id AND provider = :provider
                  AND credential_generation <= :generation
            """), chat_params)
    elif kind == "emergency_destination":
        versions = {**params, **event["state"]}
        invalidated = invalidate_destination(
            connection, event["owner_id"], UUID(event["reference"]), UUID(versions["invalidatingVersion"]),
            previous_version=UUID(versions["previousVersion"]),
        )
        if versions["removed"] and not invalidated:
            connection.execute(text("""
                INSERT INTO rafiq_fixture.emergency_contacts (id, driver_id, destination_version)
                SELECT CAST(:reference AS uuid), id, CAST(:invalidatingVersion AS uuid)
                FROM rafiq_fixture.driver_accounts WHERE id = :owner_id AND clerk_subject = :actor
                ON CONFLICT (id) DO NOTHING
            """), versions)
    # Account events remain authoritative in the journal, even if no account row was restored.
    if event["active_purged_at"] is not None:
        connection.execute(text("""
            UPDATE rafiq_fixture.lifecycle_events SET active_purged_at = NULL WHERE sequence = :sequence
        """), params)


def replay_batch(engine, *, limit=100):
    if limit < 1:
        raise ValueError("Replay batch size must be positive")
    with engine.begin() as connection:
        gate = lock_operator(connection)
        if not gate["closed"]:
            raise RuntimeError("Close reads before lifecycle replay")
        connection.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
        events = connection.execute(text("""
            SELECT * FROM rafiq_fixture.lifecycle_events
            WHERE sequence > :cursor ORDER BY sequence LIMIT :limit
        """), {"cursor": gate["replayed_through"], "limit": limit}).mappings().all()
        for event in events:
            replay_event(connection, event)
        if events:
            connection.execute(text("""
                UPDATE rafiq_fixture.lifecycle_recovery SET replayed_through = :sequence WHERE singleton
            """), {"sequence": events[-1]["sequence"]})
        return len(events)


def reopen_reads(engine):
    with engine.begin() as connection:
        gate = lock_operator(connection)
        remaining = connection.execute(text("""
            SELECT EXISTS (SELECT 1 FROM rafiq_fixture.lifecycle_events WHERE sequence > :cursor)
        """), {"cursor": gate["replayed_through"]}).scalar_one()
        if not gate["closed"] or remaining:
            raise RuntimeError("Finish lifecycle replay before reopening reads")
        revision = schema_revision(connection, "migrate")
        if revision in EMERGENCY_SCHEMA_REVISIONS:
            # Restored positive consent must be renewed before it can authorize sharing or sending.
            connection.execute(text("""
                UPDATE rafiq_fixture.driver_accounts
                SET share_precise_location = false WHERE share_precise_location;
                UPDATE rafiq_fixture.emergency_channel_qualification
                SET status = 'notQualified' WHERE status = 'eligible';
            """))
            if revision not in EMAIL_ONLY_EMERGENCY_SCHEMA_REVISIONS:
                connection.execute(text("DELETE FROM rafiq_fixture.emergency_whatsapp_permissions WHERE opted_in"))
        if revision in EMERGENCY_DISPATCH_SCHEMA_REVISIONS:
            # Even a snapshot taken before the claim cannot reauthorize its tab.
            connection.execute(text("""
                DELETE FROM rafiq_fixture.emergency_admissions;
                DELETE FROM rafiq_fixture.emergency_confirmations;
                UPDATE rafiq_fixture.emergency_sequences SET invalidated_at = clock_timestamp()
                WHERE invalidated_at IS NULL;
            """))
        if revision in CHAT_CONNECTIONS_SCHEMA_REVISIONS:
            connection.execute(text("""
                UPDATE rafiq_fixture.chat_link_states
                SET consumed_at = clock_timestamp()
                WHERE consumed_at IS NULL;
            """))
        connection.execute(text("UPDATE rafiq_fixture.lifecycle_recovery SET closed = false WHERE singleton"))


def discover_expiry(connection, now):
    connection.execute(text(f"""
        INSERT INTO rafiq_fixture.lifecycle_events
            (kind, reference, actor, owner_id, source_id, reason, effective_at)
        SELECT 'session', s.id::text, a.clerk_subject, a.id, NULL, 'expired', s.ended_at + {SESSION_RETENTION}
            FROM rafiq_fixture.sessions s JOIN rafiq_fixture.driver_accounts a ON a.id = s.driver_id
            WHERE s.deleted_at IS NULL AND s.ended_at <= :now - {SESSION_RETENTION}
        UNION ALL
        SELECT 'clip', c.id::text, a.clerk_subject, a.id, c.incident_id, 'expired', c.expires_at
            FROM rafiq_fixture.clips c JOIN rafiq_fixture.driver_accounts a ON a.id = c.driver_id
            WHERE c.deleted_at IS NULL AND c.expires_at <= :now
        UNION ALL
        SELECT 'session', reference, actor, owner_id, NULL, 'expired', min(effective_at)
            FROM rafiq_fixture.lifecycle_events
            WHERE kind = 'session_expiry' AND effective_at <= :now
            GROUP BY reference, actor, owner_id
        ON CONFLICT DO NOTHING
    """), {"now": now})


def delete_session_rows(connection, owner, session=None):
    params = {"owner": owner, "session": session}
    for table, column in (("clips", "session_id"), ("session_incidents", "session_id"), ("sessions", "id")):
        connection.execute(text(f"""
            DELETE FROM rafiq_fixture.{table} WHERE driver_id = :owner
                AND (CAST(:session AS uuid) IS NULL OR {column} = :session)
        """), params)


def dispose_active(connection, event):
    kind = event["kind"]
    owner = event["owner_id"]
    subject = connection.execute(text("""
        SELECT clerk_subject FROM rafiq_fixture.driver_accounts WHERE id = :owner
    """), {"owner": owner}).scalar_one_or_none()
    if subject is None:
        return
    if subject != event["actor"]:
        raise ValueError("Lifecycle receipt does not belong to the current resource owner")
    if kind in ("clip", "link"):
        table = "clips" if kind == "clip" else "workspace_links"
        connection.execute(text(f"""
            DELETE FROM rafiq_fixture.{table} WHERE id = CAST(:reference AS uuid) AND driver_id = :owner_id
        """), dict(event))
    elif kind == "session":
        delete_session_rows(connection, owner, event["reference"])
    elif kind == "account":
        delete_session_rows(connection, owner)
        if schema_revision(connection, "migrate") in ADMIN_AUDIT_SCHEMA_REVISIONS:
            scrub_admin_audit_driver(connection, owner)
        for table in ("workspace_links", "device_keys"):
            connection.execute(text(f"DELETE FROM rafiq_fixture.{table} WHERE driver_id = :owner"), {"owner": owner})
        connection.execute(text("""
            DELETE FROM rafiq_fixture.clerk_callback_receipts WHERE clerk_subject = :actor
        """), dict(event))
        connection.execute(text("""
            DELETE FROM rafiq_fixture.driver_accounts WHERE id = :owner_id AND clerk_subject = :actor
        """), dict(event))


def purge_batch(engine, *, limit=100, now=None):
    if limit < 1:
        raise ValueError("Purge batch size must be positive")
    now = now or datetime.now(timezone.utc)
    with engine.begin() as connection:
        if lock_operator(connection)["closed"]:
            raise RuntimeError("Complete recovery before disposing active data")
        discover_expiry(connection, now)
        events = connection.execute(text("""
            SELECT * FROM rafiq_fixture.lifecycle_events
            WHERE deadline IS NOT NULL AND active_purged_at IS NULL AND effective_at <= :now
            ORDER BY active_purge_failed_at NULLS FIRST, deadline, sequence LIMIT :limit
        """), {"limit": limit, "now": now}).mappings().all()
        summary = {"disposed": 0, "failed": 0, "overdue": 0}
        for event in events:
            try:
                with connection.begin_nested():
                    dispose_active(connection, event)
            except (SQLAlchemyError, ValueError):
                outcome = "active_purge_failed_at"
                summary["failed"] += 1
            else:
                outcome = "active_purged_at"
                summary["disposed"] += 1
            connection.execute(text(f"""
                UPDATE rafiq_fixture.lifecycle_events SET purge_attempts = purge_attempts + 1, {outcome} = :now
                WHERE sequence = :sequence
            """), {"now": now, "sequence": event["sequence"]})
        summary["overdue"] = connection.execute(text("""
            SELECT count(*) FROM rafiq_fixture.lifecycle_events
            WHERE active_purged_at IS NULL AND deadline <= :now
        """), {"now": now}).scalar_one()
        if schema_revision(connection, "migrate") in ADMIN_AUDIT_SCHEMA_REVISIONS:
            summary["auditPurged"] = purge_expired_admin_audit(connection, limit=limit, now=now)
        return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("close", "replay", "open", "purge"))
    parser.add_argument("--batch-size", type=int, default=100)
    args = parser.parse_args()
    engine = engine_for("migrate")
    try:
        if args.action == "close":
            begin_recovery(engine)
        elif args.action == "replay":
            print({"replayed": replay_batch(engine, limit=args.batch_size)})
        elif args.action == "open":
            reopen_reads(engine)
        else:
            print(purge_batch(engine, limit=args.batch_size))
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
