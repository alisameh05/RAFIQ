import json
import logging
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from random import uniform
from tempfile import gettempdir

HEARTBEAT = Path(gettempdir()) / "rafiq-fixture-worker.heartbeat"
HEARTBEAT_MAX_AGE_SECONDS = 20


def heartbeat_is_fresh() -> bool:
    try:
        age = time.time() - HEARTBEAT.stat().st_mtime
    except FileNotFoundError:
        return False
    return 0 <= age < HEARTBEAT_MAX_AGE_SECONDS


# Answer before the imports below: they take seconds to load, which is longer than a health check may run.
if __name__ == "__main__" and sys.argv[1:] == ["--check-health"]:
    sys.exit(0 if heartbeat_is_fresh() else 1)

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from fixture.admin_audit import purge_expired_admin_audit
from fixture.admin_metrics import record_worker_health_snapshot
from fixture.analytics_worker import claim_analysis, process_analysis_claim
from fixture.database import (
    ADMIN_AUDIT_SCHEMA_REVISIONS, ADMIN_TELEMETRY_SCHEMA_REVISIONS, ANALYTICS_SCHEMA_REVISIONS, FIXTURE_SCHEMA_REVISIONS,
    OVERVIEW_SCHEMA_REVISIONS, STUDY_SCHEMA_REVISIONS, WHAT_IF_SCHEMA_REVISIONS, engine_for,
    schema_revision,
)
from fixture.overview_worker import claim_overview, process_overview_claim
from fixture.result import SYNTHETIC_SAMPLES, MeanResult
from fixture.study_worker import claim_study, process_study_claim
from fixture.what_if_worker import claim_replay, process_replay_claim

R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "synthetic_mean.R"
LEASE_SECONDS = 30
R_TIMEOUT_SECONDS = 10
IDLE_POLL_SECONDS = 0.5
MAX_DB_BACKOFF_SECONDS = 4
CLAIM = text("""
    WITH candidate AS (
        SELECT id FROM rafiq_fixture.fixtures
        WHERE status IN ('queued', 'running')
            AND (status = 'queued' OR lease_until <= clock_timestamp())
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE rafiq_fixture.fixtures AS fixture
    SET status = 'running', generation = generation + 1,
        lease_until = clock_timestamp() + :lease_seconds * interval '1 second'
    FROM candidate WHERE fixture.id = candidate.id
    RETURNING fixture.id, fixture.generation, fixture.samples
""")
PUBLISH = text("""
    UPDATE rafiq_fixture.fixtures
    SET status = :status, result = CAST(:result AS jsonb), lease_until = NULL
    WHERE id = :id AND generation = :generation AND status = 'running'
        AND lease_until > clock_timestamp()
""")


def calculate(samples: list[int]) -> MeanResult:
    process = subprocess.run(
        ["Rscript", "--vanilla", str(R_SCRIPT)],
        input=json.dumps({"version": 1, "method": "synthetic-mean-v1", "samples": samples}),
        text=True,
        capture_output=True,
        timeout=R_TIMEOUT_SECONDS,
        check=True,
    )
    result = MeanResult.model_validate_json(process.stdout)
    if tuple(samples) != SYNTHETIC_SAMPLES:
        raise ValueError("R result is incompatible with the fixture input")
    result.check_fixture_values()
    return result


AUDIT_PURGE_INTERVAL_SECONDS = 60.0
HEALTH_SNAPSHOT_INTERVAL_SECONDS = 60.0


def record_health_snapshot(connection) -> bool:
    """Write live M10 readings without letting a telemetry failure stop claims."""
    try:
        with connection.begin_nested():
            record_worker_health_snapshot(connection)
        return True
    except SQLAlchemyError:
        logging.warning("Worker health snapshot was not recorded")
        return False


def claim_loop(engine, is_stopping: Callable[[], bool]):
    backoff = 0
    last_audit_purge = 0.0
    last_health_snapshot = None
    while not is_stopping():
        try:
            with engine.begin() as connection:
                revision = schema_revision(connection, "worker")
                if revision not in FIXTURE_SCHEMA_REVISIONS:
                    raise FixtureSchemaUnavailable
                if is_stopping():
                    return
                if revision in ADMIN_AUDIT_SCHEMA_REVISIONS and time.monotonic() - last_audit_purge >= AUDIT_PURGE_INTERVAL_SECONDS:
                    purge_expired_admin_audit(connection, limit=500)
                    last_audit_purge = time.monotonic()
                # Only local-live produces A04 readings. The fixture keeps its seeded synthetic telemetry.
                if (os.environ.get("RAFIQ_MODE") == "local-live" and revision in ADMIN_TELEMETRY_SCHEMA_REVISIONS
                        and (last_health_snapshot is None
                             or time.monotonic() - last_health_snapshot >= HEALTH_SNAPSHOT_INTERVAL_SECONDS)):
                    record_health_snapshot(connection)
                    last_health_snapshot = time.monotonic()
                job = connection.execute(CLAIM, {"lease_seconds": LEASE_SECONDS}).mappings().first()
                analytics_claim = study_claim = overview_claim = replay_claim = None
                if (job is None and revision in ANALYTICS_SCHEMA_REVISIONS
                        and os.environ.get("RAFIQ_MODE") in ("local-fixture", "local-live") and not is_stopping()):
                    analytics_claim = claim_analysis(connection)
                    if analytics_claim is None and revision in STUDY_SCHEMA_REVISIONS:
                        study_claim = claim_study(connection)
                    if analytics_claim is None and study_claim is None and revision in OVERVIEW_SCHEMA_REVISIONS:
                        overview_claim = claim_overview(connection)
                    if (analytics_claim is None and study_claim is None and overview_claim is None
                            and revision in WHAT_IF_SCHEMA_REVISIONS):
                        replay_claim = claim_replay(connection)
            if backoff:
                logging.info("Synthetic worker claim loop recovered")
                backoff = 0
            HEARTBEAT.touch()
            if analytics_claim is not None:
                process_analysis_claim(engine, analytics_claim, is_stopping=is_stopping)
                continue
            if study_claim is not None:
                process_study_claim(engine, study_claim, is_stopping=is_stopping)
                continue
            if overview_claim is not None:
                process_overview_claim(engine, overview_claim, is_stopping=is_stopping)
                continue
            if replay_claim is not None:
                process_replay_claim(engine, replay_claim, is_stopping=is_stopping)
                continue
            if job is None:
                if not is_stopping():
                    time.sleep(IDLE_POLL_SECONDS)
                continue

            try:
                result = calculate(job.samples).model_dump_json()
            except (subprocess.SubprocessError, ValueError):
                logging.warning("Synthetic R calculation failed validation or execution")
                result = None

            with engine.begin() as connection:
                connection.execute(
                    PUBLISH,
                    {
                        "id": job.id,
                        "generation": job.generation,
                        "status": "completed" if result is not None else "failed",
                        "result": result,
                    },
                )
        except (SQLAlchemyError, FixtureSchemaUnavailable):
            HEARTBEAT.unlink(missing_ok=True)
            if not backoff:
                logging.warning("Synthetic worker database or schema unavailable")
            backoff = min(MAX_DB_BACKOFF_SECONDS, max(1, backoff * 2))
            if not is_stopping():
                time.sleep(uniform(backoff / 2, backoff))


class FixtureSchemaUnavailable(Exception):
    pass


def run_worker():
    stopping = False

    def request_stop(*_):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    HEARTBEAT.unlink(missing_ok=True)
    engine = engine_for("worker")
    logging.basicConfig(level=logging.INFO)
    try:
        subprocess.run(
            [
                "Rscript", "--vanilla", "-e",
                'stopifnot(getRversion() == "4.6.2", packageVersion("jsonlite") == "2.0.0")',
            ],
            check=True,
            timeout=R_TIMEOUT_SECONDS,
        )
        claim_loop(engine, lambda: stopping)
    finally:
        HEARTBEAT.unlink(missing_ok=True)
        engine.dispose()


if __name__ == "__main__":
    run_worker()
