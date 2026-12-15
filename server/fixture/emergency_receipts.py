"""Authenticate synthetic provider receipts before storing delivery evidence."""

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, TypeAdapter, ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError

from fixture.admin_metrics import project_emergency_delivery
from fixture.callback import InvalidCallback, verify_envelope, verify_signed_event
from fixture.data_lifecycle import recovery_open
from fixture.database import EMERGENCY_OUTCOMES_SCHEMA_REVISIONS, RESEND_SCHEMA_REVISIONS, schema_revision
from fixture.emergency_contacts import Channel
from fixture.resend_alert import ResendAlert
from fixture.sessions import SessionProblem


class Receipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    attemptId: UUID
    sessionId: UUID
    channel: Channel
    state: Literal["accepted", "delivered", "failed"]
    occurredAt: AwareDatetime


RESEND_STATES = {
    "email.sent": "accepted",
    "email.delivered": "delivered",
    "email.bounced": "failed",
    "email.failed": "failed",
    "email.suppressed": "failed",
}
EVENT_TIME = TypeAdapter(AwareDatetime)
RESEND_CLOCK_SKEW = timedelta(seconds=5)


@dataclass(frozen=True, repr=False)
class ResendChannel:
    alert: ResendAlert
    engine: Engine
    signing_secret: str

    def record(self, body: bytes, headers: dict[str, str], now: datetime) -> None:
        try:
            event_id, event = verify_signed_event(body, headers, self.signing_secret)
            event_type = event.get("type")
            if not isinstance(event_type, str) or not isinstance(event.get("data"), dict):
                raise InvalidCallback
            state = RESEND_STATES.get(event_type)
            if state is None:
                return
            data = event["data"]
            tags = data.get("tags")
            if not isinstance(tags, dict) or "rafiq_attempt" not in tags:
                return
            attempt = UUID(tags["rafiq_attempt"])
            message = UUID(data["email_id"])
            occurred = EVENT_TIME.validate_python(event["created_at"])
            if occurred > now + RESEND_CLOCK_SKEW:
                raise InvalidCallback
        except (InvalidCallback, KeyError, ValueError, TypeError, AttributeError):
            raise SessionProblem(400, "invalid_emergency_receipt", "Invalid Resend delivery receipt") from None

        try:
            with self.engine.begin() as connection:
                if schema_revision(connection, "callback") not in RESEND_SCHEMA_REVISIONS or not recovery_open(connection):
                    raise SessionProblem(503, "emergency_receipts_unavailable", "Delivery evidence unavailable")
                result = connection.execute(text("""
                    SELECT rafiq_fixture.record_resend_event(:event_id, :attempt, :message, :state, :at)
                """), {"event_id": event_id, "attempt": attempt, "message": message,
                       "state": state, "at": occurred}).scalar_one()
                if result == "stored":
                    # The provider event ID deduplicates redelivered webhooks in A04 counts.
                    project_emergency_delivery(
                        connection, "callback", event_id=f"resend:{event_id}", attempt_id=attempt,
                        created_at=occurred, state=state, occurred_at=occurred,
                    )
        except SQLAlchemyError:
            raise SessionProblem(503, "emergency_receipts_unavailable", "Delivery evidence unavailable") from None
        if result == "conflict":
            raise SessionProblem(409, "emergency_receipt_conflict", "Conflicting delivery receipt")


@dataclass(frozen=True)
class SyntheticReceipts:
    engine: Engine
    account: str
    signing_secret: str

    def record(self, body: bytes, headers: dict[str, str], now: datetime) -> None:
        try:
            event_id, event = verify_envelope(body, headers, self.signing_secret, self.account)
            if event["type"] != "emergency.status":
                raise InvalidCallback
            receipt = Receipt.model_validate(event["data"])
            if receipt.occurredAt > now:
                raise InvalidCallback
        except (InvalidCallback, ValidationError):
            raise SessionProblem(400, "invalid_emergency_receipt", "Invalid synthetic delivery receipt") from None

        try:
            with self.engine.begin() as connection:
                revision = schema_revision(connection, "callback")
                if revision not in EMERGENCY_OUTCOMES_SCHEMA_REVISIONS or not recovery_open(connection):
                    raise SessionProblem(503, "emergency_receipts_unavailable", "Delivery evidence unavailable")
                result = connection.execute(text("""
                    SELECT rafiq_fixture.record_emergency_event(:channel, :event_id, :attempt, :session, :state, :at)
                """), {"channel": receipt.channel, "event_id": event_id, "attempt": receipt.attemptId,
                       "session": receipt.sessionId, "state": receipt.state, "at": receipt.occurredAt}).scalar_one()
        except SQLAlchemyError:
            raise SessionProblem(503, "emergency_receipts_unavailable", "Delivery evidence unavailable") from None
        if result == "unrelated":
            raise SessionProblem(404, "resource_unavailable", "Unknown contact attempt")
        if result == "conflict":
            raise SessionProblem(409, "emergency_receipt_conflict", "Conflicting delivery receipt")
