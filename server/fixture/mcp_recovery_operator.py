"""Operate backup, replay and purge for the isolated synthetic MCP fixture."""

import argparse
from pathlib import Path
from time import time
from uuid import UUID, uuid4

from fixture.mcp_recovery import (
    APPLICATION_ID, BACKUP_ID, connection, control_transaction, journal_position, mark_application,
    record_withdrawal, recovery_state, require_rollback_journal, transaction, upgrade_consent_requests,
)
from fixture.mcp_report_exports import cleanup_exports, dispose_exports
from fixture.mcp_reports import AUTHOR, DAY, revoke_report_jobs


# Leave a day for retries before the 30-day retained-copy deadline.
BACKUP_RETENTION = 29 * DAY


def backup_directory(database):
    return database.with_name(database.name + ".backups")


def backup_file(database, backup_id):
    return backup_directory(database) / (str(UUID(backup_id)) + ".sqlite3")


def remove_backup(path):
    path.unlink(missing_ok=True)
    path.with_name(path.name + "-journal").unlink(missing_ok=True)


def copy_database(source, target, expected_id, *, restoring=False):
    with connection(source, "ro") as original, connection(target, "rwc") as copy:
        if original.execute("PRAGMA application_id").fetchone()[0] != expected_id:
            raise RuntimeError("The source does not belong to the synthetic fixture")
        require_rollback_journal(copy)
        original.backup(copy)
        if restoring:
            mark_application(copy)
        else:
            copy.execute(f"PRAGMA application_id={BACKUP_ID}")


def create_backup(database, *, now=None):
    now = time() if now is None else now
    cleanup_exports(database, now)
    identifier = str(uuid4())
    path = backup_file(database, identifier)
    with control_transaction(database, write=True) as db:
        if recovery_state(db)["phase"] != "open":
            raise RuntimeError("Back up the fixture after recovery is open")
        path.parent.mkdir(exist_ok=True)
        copy_database(database, path, APPLICATION_ID)
        db.execute("INSERT INTO recovery_backups VALUES (?, ?, ?)",
                   (identifier, now + BACKUP_RETENTION, journal_position(db)))
    return path


def close_reads(database):
    with control_transaction(database, write=True) as db:
        if recovery_state(db)["phase"] != "open":
            raise RuntimeError("Recovery is already closed")
        db.execute("UPDATE recovery_state SET phase='closed', epoch=epoch+1, replayed=0 WHERE id=1")


def restore_backup(database, backup_id, *, now=None):
    now = time() if now is None else now
    backup_id = str(UUID(backup_id))
    with control_transaction(database, write=True) as db:
        if recovery_state(db)["phase"] != "closed":
            raise RuntimeError("Close access before restoring a backup")
        backup = db.execute("SELECT expires, through_sequence FROM recovery_backups WHERE id=?", (backup_id,)).fetchone()
        if not backup or backup["expires"] <= now:
            raise RuntimeError("The backup is unavailable or past its deadline")
        copy_database(backup_file(database, backup_id), database, BACKUP_ID, restoring=True)
        db.execute("UPDATE recovery_state SET phase='replaying', replayed=? WHERE id=1",
                   (backup["through_sequence"],))


def remove_source(db, driver, source):
    return db.execute("DELETE FROM driving_sessions WHERE id=? AND driver=?", (source, driver)).rowcount


def restrict_driver(db, driver):
    changed = db.execute("UPDATE report_accounts SET active=0 WHERE driver=? AND active=1", (driver,)).rowcount
    for table in ("sessions", "requests", "grants", "tokens"):
        db.execute(f"DELETE FROM {table} WHERE driver=?", (driver,))
    return changed


def delete_source(database, driver, source, *, now=None):
    now = time() if now is None else now
    with transaction(database, write=True) as db:
        if remove_source(db, driver, source):
            record_withdrawal(db, "source", driver, source, now)
            dispose_exports(db, now)


def suspend_driver(database, driver, *, now=None):
    now = time() if now is None else now
    with transaction(database, write=True) as db:
        if restrict_driver(db, driver):
            record_withdrawal(db, "suspension", driver, str(uuid4()), now)
            dispose_exports(db, now)


def reinstate_driver(database, driver, *, now=None):
    now = time() if now is None else now
    with transaction(database, write=True) as db:
        changed = db.execute(
            "UPDATE report_accounts SET active=1 WHERE driver=? AND active=0",
            (driver,),
        ).rowcount
        if changed:
            record_withdrawal(db, "reinstatement", driver, str(uuid4()), now)


def replay_withdrawal(db, event):
    driver, reference = event["driver"], event["reference"]
    if event["kind"] == "source":
        remove_source(db, driver, reference)
    elif event["kind"] == "suspension":
        restrict_driver(db, driver)
    elif event["kind"] == "reinstatement":
        db.execute("UPDATE report_accounts SET active=1 WHERE driver=?", (driver,))
    elif event["kind"] == "browser-session":
        db.execute("DELETE FROM sessions WHERE id=? AND driver=?", (reference, driver))
    elif event["kind"] == "refresh-token":
        db.execute("DELETE FROM tokens WHERE hash=? AND driver=? AND kind='refresh'", (reference, driver))
    elif event["kind"] == "grant":
        deleted = db.execute("DELETE FROM grants WHERE id=? AND driver=? RETURNING scope",
                             (reference, driver)).fetchone()
        if deleted and deleted["scope"] == AUTHOR:
            revoke_report_jobs(db, driver, reference, event["occurred"])
    else:
        raise RuntimeError("Unrecognized lifecycle event")


def replay_batch(database, *, limit=100):
    if limit < 1:
        raise ValueError("Replay batch size must be positive")
    with transaction(database, write=True, recovering=True) as db:
        state = recovery_state(db)
        if state["phase"] != "replaying":
            raise RuntimeError("Restore a backup before replay")
        return replay_pending(db, state["replayed"], journal_position(db), limit)


def replay_pending(db, cursor, through, limit=-1):
    events = db.execute("""SELECT * FROM recovery_events WHERE sequence>? AND sequence<=?
                           ORDER BY sequence LIMIT ?""", (cursor, through, limit)).fetchall()
    for event in events:
        replay_withdrawal(db, event)
    if events:
        db.execute("UPDATE recovery_state SET replayed=? WHERE id=1", (events[-1]["sequence"],))
    return len(events)


def reopen_reads(database, *, now=None):
    now = time() if now is None else now
    with transaction(database, write=True, recovering=True) as db:
        state = recovery_state(db)
        remaining = db.execute("SELECT 1 FROM recovery_events WHERE sequence>? LIMIT 1",
                               (state["replayed"],)).fetchone()
        if state["phase"] != "replaying" or remaining:
            raise RuntimeError("Finish lifecycle replay before reopening reads")
        # Restored, unfinished authorizations must be started afresh. Release
        # surviving work for a new lease, whose epoch fences all old workers.
        db.execute("DELETE FROM requests")
        upgrade_consent_requests(db, schema="app")
        db.execute("UPDATE report_jobs SET lease_until=0 WHERE state IN ('processing', 'publishing')")
        db.execute("UPDATE report_exports SET lease_until=0 WHERE state='processing'")
        dispose_exports(db, now)
        db.execute("UPDATE recovery_state SET phase='open' WHERE id=1")


def purge(database, *, now=None):
    now = time() if now is None else now
    with transaction(database, write=True, recovering=True, worker=True) as store:
        if store is not None:
            state = recovery_state(store)
            if state["phase"] == "replaying":
                # A pause in operator replay cannot indefinitely retain withdrawn bytes.
                due = store.execute("SELECT MAX(sequence) FROM recovery_events WHERE occurred<=?",
                                    (now - BACKUP_RETENTION,)).fetchone()[0]
                if due is not None:
                    replay_pending(store, state["replayed"], due)
            dispose_exports(store, now)
    failure = None
    with control_transaction(database, write=True) as db:
        expired = db.execute("SELECT id FROM recovery_backups WHERE expires<=?", (now,)).fetchall()
        copies = 0
        for record in expired:
            try:
                remove_backup(backup_file(database, record["id"]))
            except OSError as error:
                failure = error
            else:
                db.execute("DELETE FROM recovery_backups WHERE id=?", (record["id"],))
                copies += 1
        registered = {backup_file(database, row["id"]) for row in db.execute("SELECT id FROM recovery_backups")}
        # A process may exit after writing a backup and before registering it.
        remnants = {
            path.with_name(path.name.removesuffix("-journal"))
            for path in backup_directory(database).glob("*.sqlite3*")
        }
        for path in remnants - registered:
            try:
                managed = path == backup_file(database, path.stem)
            except ValueError:
                continue
            if managed:
                try:
                    remove_backup(path)
                except OSError as error:
                    failure = error
                else:
                    copies += 1
        state = recovery_state(db)
        needed = db.execute("SELECT MIN(through_sequence) FROM recovery_backups").fetchone()[0]
        through = journal_position(db) if needed is None else needed
        if state["phase"] != "open":
            through = min(through, state["replayed"])
        db.execute("DELETE FROM recovery_events WHERE sequence<=?", (through,))
    if failure is not None:
        raise OSError("One or more backup copies could not be removed") from failure
    return copies


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("backup", "close", "reopen", "purge"):
        commands.add_parser(command)
    commands.add_parser("restore").add_argument("backup_id")
    commands.add_parser("replay").add_argument("--batch-size", type=int, default=100)
    delete = commands.add_parser("delete-source")
    delete.add_argument("driver")
    delete.add_argument("session_id")
    commands.add_parser("suspend").add_argument("driver")
    args = parser.parse_args()
    database = args.database
    if args.command == "backup":
        print({"backupId": create_backup(database).stem})
    elif args.command == "close":
        close_reads(database)
    elif args.command == "restore":
        restore_backup(database, args.backup_id)
    elif args.command == "replay":
        print({"replayed": replay_batch(database, limit=args.batch_size)})
    elif args.command == "reopen":
        reopen_reads(database)
    elif args.command == "purge":
        print({"disposedBackupCopies": purge(database)})
    elif args.command == "delete-source":
        delete_source(database, args.driver, args.session_id)
    else:
        suspend_driver(database, args.driver)


if __name__ == "__main__":
    main()
