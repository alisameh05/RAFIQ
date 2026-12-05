"""Authenticate synthetic provider receipts before storing delivery evidence."""

from dataclasses import dataclass
from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, ValidationError
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError

from fixture.callback import InvalidCallback, verify_envelope
from fixture.data_lifecycle import recovery_open
from fixture.database import EMERGENCY_OUTCOMES_SCHEMA_REVISION, schema_revision
from fixture.emergency_contacts import Channel
from fixture.sessions import SessionProblem


class Receipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    attemptId: UUID
    sessionId: UUID
    channel: Channel
    state: Literal["accepted", "delivered", "failed"]
    occurredAt: AwareDatetime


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
                if schema_revision(connection, "callback") != EMERGENCY_OUTCOMES_SCHEMA_REVISION or not recovery_open(connection):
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
