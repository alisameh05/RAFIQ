"""PostgreSQL report-authoring and PDF/Word rendering worker for live /mcp."""

import json
import logging
from pathlib import Path
import signal
import sys
from tempfile import gettempdir
from time import monotonic, sleep, time
from uuid import uuid4

HEARTBEAT = Path(gettempdir()) / "rafiq-mcp-worker.heartbeat"
HEARTBEAT_MAX_AGE_SECONDS = 25


def heartbeat_is_fresh() -> bool:
    try:
        age = time() - HEARTBEAT.stat().st_mtime
    except FileNotFoundError:
        return False
    return 0 <= age < HEARTBEAT_MAX_AGE_SECONDS


# Answer before the imports below: they take seconds to load, which is longer than a health check may run.
if __name__ == "__main__" and sys.argv[1:] == ["--check-health"]:
    sys.exit(0 if heartbeat_is_fresh() else 1)

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from fixture.benchmark_publication import runtime_benchmark_source
from fixture.database import MCP_LIVE_SCHEMA_REVISIONS, engine_for, schema_revision
from fixture.mcp_pg_exports import FORMATS, MAX_EXPORT_BYTES
from fixture.mcp_pg_reports import build_inputs, build_snapshot

IDLE_POLL_SECONDS = 0.5
PURGE_INTERVAL_SECONDS = 30.0
LOGGER = logging.getLogger(__name__)


def _render_export(format_name: str, snapshot: dict) -> bytes:
    if format_name == "pdf":
        from fixture.mcp_report_pdf import render_report_pdf

        return render_report_pdf(snapshot)
    from fixture.mcp_report_docx import render_report_docx

    return render_report_docx(snapshot)


def process_report_job(engine, *, local_mode: bool, registry_path: str | None) -> bool:
    with engine.begin() as connection:
        claim = connection.execute(text("SELECT * FROM rafiq_fixture.mcp_claim_report_job()")).mappings().one_or_none()
    if claim is None:
        return False

    job_id = claim["job_id"]
    generation = claim["lease_generation"]
    publishing = claim["inputs"] is not None
    state = "failed"
    result_json = None
    snapshot_id = None
    snapshot_json = None
    fingerprint = None
    report_expires = claim["report_expires"]

    try:
        built_inputs_str = build_inputs(job_id, dict(claim["plan"]))
        if publishing:
            expected_inputs_str = json.dumps(claim["inputs"], sort_keys=True, separators=(",", ":"), allow_nan=False)
            if built_inputs_str != expected_inputs_str:
                raise ValueError("Prepared inputs differ from the checked evidence")
            snapshot_id = uuid4()
            snapshot, fingerprint = build_snapshot(
                dict(claim["draft"]),
                dict(claim["inputs"]),
                dict(claim["plan"]),
                report_id=snapshot_id,
                created_at=claim["created_at"],
                report_expires=report_expires,
                local_mode=local_mode,
                registry_path=registry_path,
            )
            snapshot_json = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), allow_nan=False)
        result_json = built_inputs_str
        state = "ready"
    except (KeyError, TypeError, ValueError) as error:
        LOGGER.warning("MCP report job %s failed (%s)", job_id, type(error).__name__)

    with engine.begin() as connection:
        return bool(connection.execute(text("""
            SELECT rafiq_fixture.mcp_complete_report_job(
                :job_id,
                :generation,
                :state,
                CAST(:result AS jsonb),
                :snapshot_id,
                CAST(:snapshot AS jsonb),
                :fingerprint,
                :report_expires
            )
        """), {
            "job_id": job_id,
            "generation": generation,
            "state": state,
            "result": result_json,
            "snapshot_id": snapshot_id,
            "snapshot": snapshot_json,
            "fingerprint": fingerprint,
            "report_expires": report_expires,
        }).scalar_one())


def process_report_export(engine) -> bool:
    with engine.begin() as connection:
        claim = connection.execute(text("SELECT * FROM rafiq_fixture.mcp_claim_report_export()")).mappings().one_or_none()
    if claim is None:
        return False

    export_id = claim["export_id"]
    generation = claim["generation"]
    fmt = claim["format"]
    content = None
    state = "failed"
    try:
        _, signature = FORMATS[fmt]
        rendered = _render_export(fmt, dict(claim["snapshot"]))
        if rendered.startswith(signature) and len(rendered) <= MAX_EXPORT_BYTES:
            content = rendered
            state = "ready"
    except Exception as error:
        LOGGER.warning("MCP report %s export failed (%s)", fmt, type(error).__name__)

    with engine.begin() as connection:
        return bool(connection.execute(text("""
            SELECT rafiq_fixture.mcp_complete_report_export(:export_id, :generation, :state, :content)
        """), {
            "export_id": export_id,
            "generation": generation,
            "state": state,
            "content": content,
        }).scalar_one())


def process_once(engine, *, local_mode: bool | None = None, registry_path: str | None = None) -> bool:
    source = runtime_benchmark_source()
    if local_mode is None:
        local_mode = source.local_mode
    if registry_path is None:
        registry_path = source.registry_path
    did_job = process_report_job(engine, local_mode=local_mode, registry_path=registry_path)
    did_export = process_report_export(engine)
    return did_job or did_export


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
    source = runtime_benchmark_source()
    next_purge = 0.0
    backoff = 0
    try:
        while not stopping:
            try:
                with engine.connect() as connection:
                    if schema_revision(connection, "worker") not in MCP_LIVE_SCHEMA_REVISIONS:
                        raise RuntimeError("MCP schema unavailable")
                HEARTBEAT.touch()
                backoff = 0
                if monotonic() >= next_purge:
                    with engine.begin() as connection:
                        connection.execute(text("SELECT rafiq_fixture.mcp_purge_expired_reports()"))
                    next_purge = monotonic() + PURGE_INTERVAL_SECONDS
                worked = process_once(engine, local_mode=source.local_mode, registry_path=source.registry_path)
                if not worked and not stopping:
                    sleep(IDLE_POLL_SECONDS)
            except (SQLAlchemyError, RuntimeError):
                HEARTBEAT.unlink(missing_ok=True)
                backoff = min(4, max(1, backoff * 2))
                if not stopping:
                    sleep(backoff)
    finally:
        HEARTBEAT.unlink(missing_ok=True)
        engine.dispose()


if __name__ == "__main__":
    run_worker()
