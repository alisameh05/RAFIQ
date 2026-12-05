"""Authenticated HTTP entry points for the isolated emergency fixture."""

from typing import Annotated
from uuid import UUID

from anyio import from_thread
from fastapi import APIRouter, Header, Request, Response

from fixture import emergency_dispatch as dispatch


def register(app, access, recipient: dispatch.SyntheticRecipient):
    router = APIRouter(prefix="/api/v1/sessions/{session_id}/emergency")

    @router.put("/sequences/{sequence_id}", operation_id="beginEmergencySequence")
    def begin(session_id: str, sequence_id: UUID, proof: dispatch.Countdown,
              request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id, proof.monitoringTabId) as (connection, owner, ref):
            return dispatch.begin_sequence(connection, owner["id"], dispatch.sequence_parameters(ref, sequence_id),
                                           proof.incidentId, recipient.now())

    @router.put("/sequences/{sequence_id}/invalidation", operation_id="invalidateEmergencySequence", status_code=204)
    def invalidate(session_id: str, sequence_id: UUID, proof: dispatch.Invalidation,
                   request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id, proof.monitoringTabId) as (connection, _, ref):
            dispatch.invalidate_sequence(connection, dispatch.sequence_parameters(ref, sequence_id), recipient.now())
        return Response(status_code=204)

    @router.post("/confirmation", operation_id="prepareEmergencyAttempt")
    def prepare(session_id: str, target: dispatch.Target,
                request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id, target.monitoringTabId) as (connection, owner, ref):
            return dispatch.prepare(connection, owner["id"], dispatch.sequence_parameters(ref, target.sequenceId),
                                    target, recipient)

    @router.post("/attempts", operation_id="confirmEmergencyAttempt", status_code=202)
    def confirm(session_id: str, proof: dispatch.Confirmation,
                request: Request, authorization: Annotated[str | None, Header()] = None):
        def disconnected():
            return from_thread.run(request.is_disconnected)

        tab_id = proof.target.monitoringTabId
        with access(request, authorization, session_id, tab_id) as (connection, owner, ref):
            if disconnected():
                raise dispatch.withheld()
            params = dispatch.sequence_parameters(ref, proof.target.sequenceId)
            attempt_id, expires, stamp = dispatch.claim(connection, owner["id"], params, proof, recipient)

        with access(request, authorization, session_id, tab_id) as (connection, owner, _):
            return dispatch.dispatch(connection, owner["id"], params, proof, attempt_id, expires, stamp,
                                     owner["display_name"], recipient, disconnected)

    @router.get("/sequences/{sequence_id}", operation_id="getEmergencySequence")
    def read_sequence(session_id: str, sequence_id: UUID, request: Request,
                      authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id) as (connection, _, ref):
            return dispatch.sequence_status(connection, dispatch.sequence_parameters(ref, sequence_id), recipient.now())

    @router.get("/attempts", operation_id="listEmergencyAttempts")
    def read_attempts(session_id: str, incidentId: UUID, request: Request,
                      authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id) as (connection, _, ref):
            return {"attempts": dispatch.list_attempts(connection, ref, incidentId, recipient.now())}

    app.include_router(router)
