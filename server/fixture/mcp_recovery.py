"""Durable access gate and withdrawal journal for the synthetic MCP store."""

from contextlib import contextmanager
from pathlib import Path
import sqlite3

APPLICATION_ID = 0x52414651
BACKUP_ID = 0x52414642


class RecoveryUnavailable(RuntimeError):
    """The store cannot serve requests during recovery."""


def control_path(database: Path) -> Path:
    return database.with_name(database.name + ".recovery")


def database_uri(path: Path, mode: str) -> str:
    return path.resolve().as_uri() + "?mode=" + mode


@contextmanager
def connection(path: Path, mode: str = "rw"):
    db = sqlite3.connect(database_uri(path, mode), uri=True, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        with db:
            yield db
    finally:
        db.close()


def require_rollback_journal(db, schema="main"):
    if db.execute(f"PRAGMA {schema}.journal_mode").fetchone()[0] != "delete":
        raise RecoveryUnavailable("The fixture requires SQLite DELETE journal mode")


@contextmanager
def control_transaction(database: Path, *, write=False):
    with connection(control_path(database)) as db:
        require_rollback_journal(db)
        db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield db


def mark_application(db):
    db.execute(f"PRAGMA application_id={APPLICATION_ID}")


def initialize_control(database):
    control = control_path(database)
    if control.exists():
        return
    if database.exists():
        with connection(database, "ro") as db:
            if db.execute("PRAGMA application_id").fetchone()[0] != 0:
                raise RecoveryUnavailable("The current recovery journal is required for this database")
    with connection(control, "rwc") as db:
        require_rollback_journal(db)
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS recovery_state (
            id INTEGER PRIMARY KEY CHECK (id=1),
            phase TEXT NOT NULL CHECK (phase IN ('initializing', 'open', 'closed', 'replaying')),
            epoch INTEGER NOT NULL, replayed INTEGER NOT NULL
        )""")
        db.execute("INSERT OR IGNORE INTO recovery_state VALUES (1, 'initializing', 0, 0)")
        db.execute("""CREATE TABLE IF NOT EXISTS recovery_events (
            sequence INTEGER PRIMARY KEY, kind TEXT NOT NULL, driver TEXT NOT NULL,
            reference TEXT NOT NULL, occurred REAL NOT NULL, UNIQUE (kind, driver, reference)
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS recovery_backups (
            id TEXT PRIMARY KEY, expires REAL NOT NULL
        )""")


def recovery_state(db):
    return db.execute("SELECT phase, epoch, replayed FROM recovery_state WHERE id=1").fetchone()


def open_epoch(database):
    with control_transaction(database) as db:
        state = recovery_state(db)
        return state["epoch"] if state["phase"] == "open" else None


@contextmanager
def transaction(database: Path, *, write=False, recovering=False, worker=False):
    # Lock the control database first. A DELETE-journal transaction spanning both
    # files commits the application change and the journal/cursor together.
    with control_transaction(database, write=write) as db:
        state = recovery_state(db)
        if not recovering and state["phase"] != "open":
            if worker:
                yield None
                return
            raise RecoveryUnavailable("The fixture is closed for recovery")
        db.execute("ATTACH DATABASE ? AS app", (database_uri(database, "rw"),))
        require_rollback_journal(db, "app")
        if db.execute("PRAGMA app.application_id").fetchone()[0] != APPLICATION_ID:
            raise RecoveryUnavailable("The active store requires an operator restore")
        db.execute("PRAGMA app.secure_delete=ON")
        yield db


def record_withdrawal(db, kind, driver, reference, now):
    db.execute("""INSERT OR IGNORE INTO recovery_events (kind, driver, reference, occurred)
                  VALUES (?, ?, ?, ?)""", (kind, driver, reference, now))
