"""Fixture-only What-If HTTP boundary."""

from decimal import Decimal
from hashlib import sha256
import hmac
import json
from typing import Annotated

from fastapi import APIRouter, Header, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from fixture.sessions import SessionProblem
from fixture.what_if_sources import list_sources, read_source, source_unavailable, validate_thresholds

MAX_DRAFT_BYTES = 4096


def reject_non_finite(_value):
    raise ValueError("Invalid JSON score")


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
            try:
                draft = json.loads(body, parse_float=Decimal, parse_constant=reject_non_finite)
            except (ValueError, ArithmeticError, RecursionError):
                raise SessionProblem(400, "malformed_request", "Malformed simulation thresholds") from None
            validate_thresholds(source, draft)

    @router.post("/{session_id}/thresholds/validation", operation_id="validateReplayThresholds", status_code=204)
    async def validate_selection(session_id: str, request: Request,
                                 authorization: Annotated[str | None, Header()] = None):
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_DRAFT_BYTES:
                raise SessionProblem(413, "threshold_draft_too_large", "Simulation threshold draft exceeds 4 KiB")
            body.extend(chunk)
        await run_in_threadpool(validate, session_id, request, authorization, body)
        return Response(status_code=204)

    app.include_router(router)
