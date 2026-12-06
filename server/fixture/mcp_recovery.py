"""Durable access gate and withdrawal journal for the synthetic MCP store."""

from contextlib import contextmanager
from pathlib import Path
import sqlite3

from starlette.concurrency import run_in_threadpool
from starlette.responses import Response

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
        if write:
            db.execute("PRAGMA main.secure_delete=ON")
        db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield db


def mark_application(db):
    db.execute(f"PRAGMA application_id={APPLICATION_ID}")


def upgrade_consent_requests(db, *, schema="main"):
    columns = db.execute(f"PRAGMA {schema}.table_info(requests)")
    if not any(column["name"] == "attempt" for column in columns):
        db.execute(f"ALTER TABLE {schema}.requests ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0")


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
            sequence INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, driver TEXT NOT NULL,
            reference TEXT NOT NULL, occurred REAL NOT NULL, UNIQUE (kind, driver, reference)
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS recovery_backups (
            id TEXT PRIMARY KEY, expires REAL NOT NULL, through_sequence INTEGER NOT NULL
        )""")


def recovery_state(db):
    return db.execute("SELECT phase, epoch, replayed FROM recovery_state WHERE id=1").fetchone()


def journal_position(db):
    row = db.execute("SELECT seq FROM sqlite_sequence WHERE name='recovery_events'").fetchone()
    return row[0] if row else 0


def access_version(db):
    state = recovery_state(db)
    if state["phase"] == "open":
        return state["epoch"], journal_position(db)
    return None


def read_access_version(database):
    with control_transaction(database) as db:
        return access_version(db)


def acquire_response_gate(database, expected, *, check_withdrawals):
    db = sqlite3.connect(database_uri(control_path(database), "rw"), uri=True,
                         isolation_level=None, check_same_thread=False)
    try:
        db.row_factory = sqlite3.Row
        require_rollback_journal(db)
        db.execute("BEGIN")
        current = access_version(db)
        if current and current[0] == expected[0] and (not check_withdrawals or current == expected):
            return db
    except BaseException:
        db.close()
        raise
    db.close()
    return None


def serves_private_data(scope):
    path = scope["path"]
    return path == "/mcp" or path.startswith(("/api/v1/reports", "/api/v1/report-jobs", "/account/reports")) or (
        scope["method"] == "GET" and path in {"/account/connections", "/api/v1/connections/mcp"}
    )


class RecoveryGate:
    def __init__(self, app, database):
        self.app = app
        self.database = database

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        unavailable = Response(status_code=503, headers={"Cache-Control": "no-store"})
        expected = await run_in_threadpool(read_access_version, self.database)
        if expected is None:
            await unavailable(scope, receive, send)
            return
        gate = None
        denied = False

        async def guarded_send(message):
            nonlocal gate, denied
            if message["type"] == "http.response.start":
                # Keep the shared control lock until the private response has been sent.
                range_metadata = any(name.lower() == b"content-range" for name, _ in message["headers"])
                private = serves_private_data(scope) and (message["status"] < 400 or range_metadata)
                gate = await run_in_threadpool(
                    acquire_response_gate, self.database, expected, check_withdrawals=private,
                )
                if gate is None:
                    denied = True
                    await unavailable(scope, receive, send)
            if not denied:
                await send(message)

        try:
            await self.app(scope, receive, guarded_send)
        finally:
            if gate is not None:
                gate.close()


@contextmanager
def transaction(database: Path, *, write=False, recovering=False, worker=False):
    # Lock the control database first. A DELETE-journal transaction spanning both
    # files commits the application change and the journal/cursor together.
    with control_transaction(database, write=write) as db:
        state = recovery_state(db)
        phase = state["phase"]
        can_clean_closed = recovering and phase == "closed" and database.is_file()
        if worker and phase != "open" and not (can_clean_closed or recovering and phase == "replaying"):
            yield None
            return
        if not recovering and phase != "open":
            raise RecoveryUnavailable("The fixture is closed for recovery")
        db.execute("ATTACH DATABASE ? AS app", (database_uri(database, "rw"),))
        require_rollback_journal(db, "app")
        if db.execute("PRAGMA app.application_id").fetchone()[0] != APPLICATION_ID:
            if worker and can_clean_closed:
                yield None
                return
            raise RecoveryUnavailable("The active store requires an operator restore")
        db.execute("PRAGMA app.secure_delete=ON")
        yield db


def record_withdrawal(db, kind, driver, reference, now):
    db.execute("""INSERT OR IGNORE INTO recovery_events (kind, driver, reference, occurred)
                  VALUES (?, ?, ?, ?)""", (kind, driver, reference, now))
