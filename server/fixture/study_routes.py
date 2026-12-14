"""Authenticated endpoints for the versioned synthetic studies in the local runtime modes."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Header, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from fixture.sessions import SessionProblem
from fixture.study_export import MEDIA_TYPE, release_study_aggregate
from fixture.studies import (
    StudyCreate, catalog, export_approved, list_studies, read_study, require_current_source, response, retry_study,
    start_study, study_reference,
)


def register(app, access):
    router = APIRouter(prefix="/api/v1/analysis/studio")

    @router.get("/datasets", operation_id="listStudyDatasets")
    def datasets(request: Request, authorization: Annotated[str | None, Header()] = None,
                 limit: int = Query(25, ge=1, le=50), cursor: str | None = Query(None, max_length=128)):
        with access(request, authorization):
            return catalog(limit, cursor)

    @router.get("/runs", operation_id="listStudies")
    def runs(request: Request, authorization: Annotated[str | None, Header()] = None,
             limit: int = Query(25, ge=1, le=50), cursor: str | None = Query(None, max_length=128)):
        with access(request, authorization) as (connection, owner):
            return list_studies(connection, owner, limit, cursor)

    @router.get("/runs/{job_id}", operation_id="getStudy")
    def get_run(job_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization) as (connection, owner):
            body = response(read_study(connection, owner, study_reference(job_id)))
        return result_response(body)

    @router.get("/runs/{job_id}/export", operation_id="downloadStudyAggregate")
    def download_aggregate(job_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization) as (connection, owner):
            # Ownership, current source, approval, readiness and disclosure are all rechecked for this release.
            job = read_study(connection, owner, study_reference(job_id))
            require_current_source(job)
            if not export_approved():
                raise SessionProblem(409, "study_export_unavailable", "Aggregate downloads aren’t available yet")
            if job.state != "ready" or job.result is None:
                raise SessionProblem(409, "study_export_not_ready", "The study result isn’t ready to download")
            name, content = release_study_aggregate(job)
        return Response(content, media_type=MEDIA_TYPE, headers={
            "Content-Disposition": f'attachment; filename="{name}"',
            "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
        })

    @router.post("/runs", operation_id="startStudy")
    async def accept_run(request: Request, idempotency_key: Annotated[UUID, Header()],
                         authorization: Annotated[str | None, Header()] = None):
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 4096:
                raise SessionProblem(413, "study_request_too_large", "The study request exceeds 4 KiB")
            body.extend(chunk)
        try:
            study = StudyCreate.model_validate_json(body).model_dump(mode="json")
        except ValidationError:
            raise SessionProblem(422, "invalid_study_input", "Choose an eligible dataset and its approved method") from None

        def submit():
            with access(request, authorization, exclusive=True) as (connection, owner):
                return result_response(response(start_study(connection, owner, idempotency_key, study)), started=True)

        return await run_in_threadpool(submit)

    @router.post("/runs/{job_id}/retry", operation_id="retryStudy")
    def retry_run(job_id: str, request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, exclusive=True) as (connection, owner):
            body = retry_study(connection, owner, study_reference(job_id))
        return result_response(body, started=True)

    app.include_router(router)


def result_response(body, *, started=False):
    pending = body["job"]["state"] in ("queued", "processing")
    return JSONResponse(body, status_code=202 if started and pending else 200,
                        headers={"Retry-After": "2"} if pending else None)
