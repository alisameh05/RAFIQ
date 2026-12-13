"""Authenticated HTTP entry points for the isolated emergency fixture."""

from typing import Annotated
from uuid import UUID

from anyio import from_thread, to_thread
from fastapi import APIRouter, Header, Request, Response

from fixture import emergency_dispatch as dispatch
from fixture.database import EMERGENCY_REVIEW_SCHEMA_REVISIONS, schema_revision
from fixture.emergency_contacts import location_sharing_allowed
from fixture.emergency_receipts import ResendChannel, SyntheticReceipts
from fixture.resend_alert import ResendAlert
from fixture.sessions import SessionProblem


def register(app, access, recipient: dispatch.SyntheticRecipient, receipts: SyntheticReceipts | None,
             resend: ResendChannel | None, *, resend_alert: ResendAlert | None = None):
    resolved_alert = resend.alert if resend is not None else resend_alert
    router = APIRouter(prefix="/api/v1/sessions/{session_id}/emergency")

    @router.put("/sequences/{sequence_id}", operation_id="beginEmergencySequence")
    def begin(session_id: str, sequence_id: UUID, proof: dispatch.Countdown,
              request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id, proof.monitoringTabId) as (connection, owner, ref):
            result = dispatch.begin_sequence(connection, owner["id"], dispatch.sequence_parameters(ref, sequence_id),
                                             proof.incidentId, recipient)
            if resolved_alert is not None:
                result["emailLocationEnabled"] = True
            return result

    @router.put("/sequences/{sequence_id}/invalidation", operation_id="invalidateEmergencySequence", status_code=204)
    def invalidate(session_id: str, sequence_id: UUID, proof: dispatch.Invalidation,
                   request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id, proof.monitoringTabId) as (connection, _, ref):
            dispatch.invalidate_sequence(connection, dispatch.sequence_parameters(ref, sequence_id), recipient.now(),
                                         proof.reason)
        return Response(status_code=204)

    @router.post("/confirmation", operation_id="prepareEmergencyAttempt")
    def prepare(session_id: str, target: dispatch.Target,
                request: Request, authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id, target.monitoringTabId) as (connection, owner, ref):
            result = dispatch.prepare(connection, owner["id"], dispatch.sequence_parameters(ref, target.sequenceId),
                                      target, recipient)
            if resolved_alert is not None and target.channel == "email":
                result["locationPermitted"] = location_sharing_allowed(connection, owner["id"])
            return result

    @router.post("/attempts", operation_id="confirmEmergencyAttempt", status_code=202)
    def confirm(session_id: str, proof: dispatch.Confirmation,
                request: Request, authorization: Annotated[str | None, Header()] = None):
        def disconnected():
            return from_thread.run(request.is_disconnected)

        tab_id = proof.target.monitoringTabId
        email = resolved_alert if resolved_alert is not None and proof.target.channel == "email" else None
        with access(request, authorization, session_id, tab_id) as (connection, owner, ref):
            if disconnected():
                raise dispatch.withheld()
            params = dispatch.sequence_parameters(ref, proof.target.sequenceId)
            attempt_id, expires, stamp = dispatch.claim(
                connection, owner["id"], params, proof, recipient, uses_resend=email is not None,
            )

        with access(request, authorization, session_id, tab_id) as (connection, owner, _):
            return dispatch.dispatch(connection, owner["id"], params, proof, attempt_id, expires, stamp,
                                     owner["display_name"], recipient, disconnected, email)

    @router.get("/sequences/{sequence_id}", operation_id="getEmergencySequence")
    def read_sequence(session_id: str, sequence_id: UUID, request: Request,
                      authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id) as (connection, owner, ref):
            return dispatch.sequence_status(connection, owner["id"], dispatch.sequence_parameters(ref, sequence_id),
                                            recipient)

    @router.get("/attempts", operation_id="listEmergencyAttempts")
    def read_attempts(session_id: str, incidentId: UUID, request: Request,
                      authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id) as (connection, _, ref):
            return {"attempts": dispatch.list_attempts(connection, ref, incidentId, recipient.now())}

    @router.get("/sequences", operation_id="listRecordedEmergencySequences")
    def read_sequences(session_id: str, request: Request,
                       authorization: Annotated[str | None, Header()] = None):
        with access(request, authorization, session_id) as (connection, _, ref):
            if schema_revision(connection, "api") not in EMERGENCY_REVIEW_SCHEMA_REVISIONS:
                raise dispatch.missing()
            return {"items": dispatch.review_sequences(connection, ref, recipient.now())}

    app.include_router(router)

    async def record_receipt(request: Request, channel: ResendChannel | SyntheticReceipts, status: int):
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 65536:
                raise SessionProblem(413, "emergency_receipt_too_large", "Delivery receipt too large")
            body.extend(chunk)
        headers = {name: request.headers.get(name, "") for name in
                   ("svix-id", "svix-timestamp", "svix-signature")}
        await to_thread.run_sync(channel.record, bytes(body), headers, recipient.now())
        return Response(status_code=status)

    if receipts is not None:
        @app.post("/fixture/webhooks/emergency", status_code=204, operation_id="recordSyntheticEmergencyReceipt")
        async def record_synthetic(request: Request):
            return await record_receipt(request, receipts, 204)

    if resend is not None:
        @app.post("/webhooks/resend", operation_id="receiveResendEvent")
        async def record_resend(request: Request):
            return await record_receipt(request, resend, 200)
