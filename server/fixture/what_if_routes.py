"""Fixture-only What-If HTTP boundary."""

from decimal import Decimal
from hashlib import sha256
import hmac
import json
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Header, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from fixture.database import WHAT_IF_SCHEMA_REVISIONS, schema_revision
from fixture.sessions import SessionProblem
from fixture.what_if_jobs import PATH, list_runs, read_run, run_reference, run_unavailable, start_run
from fixture.what_if_sources import list_sources, read_source, source_unavailable, validate_thresholds

MAX_DRAFT_BYTES = 4096


def reject_non_finite(_value):
    raise ValueError("Invalid JSON score")


async def read_body(request):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_DRAFT_BYTES:
            raise SessionProblem(413, "threshold_draft_too_large", "Simulation threshold draft exceeds 4 KiB")
        body.extend(chunk)
    return body


def parse_body(body):
    try:
        return json.loads(body, parse_float=Decimal, parse_constant=reject_non_finite)
    except (ValueError, ArithmeticError, RecursionError):
        raise SessionProblem(400, "malformed_request", "Malformed simulation thresholds") from None


def with_polling(response, run, *, write=False):
    if run["job"]["state"] in ("queued", "processing"):
        response.headers["Retry-After"] = "2"
        if write:
            response.status_code = 202
    return run


def register(app, access, *, local_fixture, cursor_secret):
    router = APIRouter(prefix="/api/v1/analysis/what-if/sources")
    cursor_key = hmac.digest(cursor_secret.encode(), b"rafiq/what-if/source-page/v1", sha256)

    @router.get("", operation_id="listReplaySources")
    def sources(request: Request, authorization: Annotated[str | None, Header()] = None,
                cursor: str | None = None, limit: int = Query(25, ge=1, le=50)):
        with access(request, authorization) as (connection, owner):
            if not local_fixture:
                if cursor is not None:
                    raise source_unavailable()
                return {"items": [], "nextCursor": None}
            return list_sources(connection, owner, cursor_key, limit, cursor)

    @router.get("/{session_id}", operation_id="getReplaySource")
    def source(session_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization) as (connection, owner):
            if not local_fixture:
                raise source_unavailable()
            return read_source(connection, owner, session_id)

    def validate(selection, request, authorization, body):
        with access(request, authorization) as (connection, owner):
            if not local_fixture:
                raise source_unavailable()
            source = read_source(connection, owner, selection)
            validate_thresholds(source, parse_body(body))

    @router.post("/{session_id}/thresholds/validation", operation_id="validateReplayThresholds", status_code=204)
    async def validate_selection(session_id: str, request: Request,
                                 authorization: Annotated[str | None, Header()] = None):
        await run_in_threadpool(validate, session_id, request, authorization, await read_body(request))
        return Response(status_code=204)

    runs = APIRouter(prefix=PATH)
    run_cursor = hmac.digest(cursor_secret.encode(), b"rafiq/what-if/run-page/v1", sha256)

    def enabled(connection):
        if not local_fixture:
            return False
        if schema_revision(connection, "api") not in WHAT_IF_SCHEMA_REVISIONS:
            raise SessionProblem(503, "temporarily_unavailable", "Saved comparisons are temporarily unavailable")
        return True

    def accept(request, authorization, key, body):
        with access(request, authorization) as (connection, owner):
            if not enabled(connection):
                raise run_unavailable()
            try:
                identity = UUID(key or "")
            except ValueError:
                raise SessionProblem(400, "invalid_idempotency_key", "A UUID Idempotency-Key is required") from None
            return start_run(connection, owner, parse_body(body), identity)

    @runs.post("", operation_id="startSimulation")
    async def submit(request: Request, response: Response, authorization: Annotated[str | None, Header()] = None,
                     idempotency_key: Annotated[str | None, Header()] = None):
        run = await run_in_threadpool(accept, request, authorization, idempotency_key, await read_body(request))
        return with_polling(response, run, write=True)

    @runs.get("", operation_id="listSimulations")
    def history(request: Request, authorization: Annotated[str | None, Header()] = None,
                cursor: str | None = None, limit: int = Query(25, ge=1, le=50)):
        with access(request, authorization) as (connection, owner):
            if not enabled(connection):
                if cursor is not None:
                    raise run_unavailable()
                return {"items": [], "nextCursor": None}
            return list_runs(connection, owner, run_cursor, limit, cursor)

    @runs.get("/{job_id}", operation_id="getSimulation")
    def status(job_id: str, request: Request, response: Response, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization) as (connection, owner):
            if not enabled(connection):
                raise run_unavailable()
            run = read_run(connection, owner, run_reference(job_id))
        return with_polling(response, run)

    @runs.post("/{job_id}/retry", operation_id="retrySimulation")
    def retry(job_id: str, request: Request, response: Response, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization) as (connection, owner):
            if not enabled(connection):
                raise run_unavailable()
            run = read_run(connection, owner, run_reference(job_id), retry=True)
        return with_polling(response, run, write=True)

    app.include_router(router)
    app.include_router(runs)
