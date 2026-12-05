"""Request-scoped authority for one synthetic contact attempt per countdown."""

from datetime import datetime, timedelta, timezone
from hashlib import sha256
from secrets import token_urlsafe
from typing import Literal, Protocol
from uuid import UUID, uuid4

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import text

from fixture.clips import register_incident
from fixture.emergency_contacts import Channel, MESSAGE_TEMPLATE, active_contacts, contact_response, qualification
from fixture.sessions import SessionProblem, owned_session

CANCELLATION_WINDOW = timedelta(seconds=15)
SEQUENCE_LIFETIME = timedelta(seconds=120)
CHALLENGE_LIFETIME = timedelta(seconds=2)
OBSERVATION_AGE = timedelta(seconds=1)
CHANNEL_UPDATE_LOCK = 57044090


class SyntheticRecipient(Protocol):
    def allows_driver(self, owner: UUID) -> bool: ...
    def now(self) -> datetime: ...
    def accepts(self, channel: Channel, destination: str) -> bool: ...
    def send(self, *, channel: Channel, destination: str, message: str) -> None: ...


class TabProof(BaseModel):
    model_config = ConfigDict(extra="forbid")
    monitoringTabId: UUID


class Countdown(TabProof):
    incidentId: UUID


class Target(TabProof):
    sequenceId: UUID
    contactId: UUID
    destinationVersion: UUID
    channel: Channel
    countdownStartedAt: AwareDatetime


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    challenge: str = Field(min_length=1, max_length=128)
    target: Target
    observedAt: AwareDatetime
    usableCamera: StrictBool
    supervisorAuthorized: StrictBool
    qualifyingDrowsiness: StrictBool
    uncanceled: StrictBool
    location: None


class Invalidation(TabProof):
    reason: Literal["canceled", "recovered", "paused", "observationLost", "ended", "revoked", "disconnected"]


def digest(value: str) -> str:
    return sha256(value.encode()).hexdigest()


def withheld() -> SessionProblem:
    return SessionProblem(409, "emergency_authority_unavailable", "Live contact authority is unavailable")


def missing() -> SessionProblem:
    return SessionProblem(404, "resource_unavailable", "Emergency sequence unavailable")


def admit_dispatch(connection, session_id: UUID, clerk_session: str) -> None:
    connection.execute(text("""
        INSERT INTO rafiq_fixture.emergency_admissions (session_id, clerk_session_digest)
        VALUES (:session, :digest)
    """), {"session": session_id, "digest": digest(clerk_session)})


def require_active_tab(connection, owner: UUID, session_id: UUID, clerk_session: str, tab_id: UUID):
    session = owned_session(connection, owner, session_id, for_write=True)
    if (session["state"] != "active" or session["monitoring_tab_id"] != tab_id
            or session["readiness"].get("operatingMode") != "supervised"
            or session["readiness"].get("supervisorDelegated") is not True):
        raise withheld()
    admission = connection.execute(text("""
        SELECT clerk_session_digest FROM rafiq_fixture.emergency_admissions WHERE session_id = :session
    """), {"session": session_id}).scalar_one_or_none()
    if admission != digest(clerk_session):
        raise withheld()


def sequence_parameters(session_id: UUID, sequence_id: UUID) -> dict:
    return {"session": session_id, "sequence": sequence_id}


def sequence_row(connection, params):
    row = connection.execute(text("""
        SELECT * FROM rafiq_fixture.emergency_sequences WHERE session_id = :session AND id = :sequence
    """), params).mappings().one_or_none()
    if row is None:
        raise missing()
    return row


def attempt_status(attempt, deadline: datetime, now: datetime) -> dict:
    state = "accepted" if attempt["accepted_at"] is not None else "pending"
    updated = attempt["accepted_at"] or attempt["claimed_at"]
    if now >= deadline:
        state, updated = "unconfirmed", deadline
    return {
        "attemptId": attempt["id"], "channel": attempt["channel"], "state": state,
        "contactOrder": attempt["contact_order"], "updatedAt": updated,
    }


def sequence_status(connection, params, now: datetime) -> dict:
    sequence = sequence_row(connection, params)
    deadline = sequence["started_at"] + SEQUENCE_LIFETIME
    rows = connection.execute(text("""
        SELECT * FROM rafiq_fixture.emergency_attempts
        WHERE session_id = :session AND sequence_id = :sequence ORDER BY contact_order, channel
    """), params).mappings()
    state = "active"
    if now >= deadline:
        state = "closed"
    elif sequence["invalidated_at"] is not None:
        state = "canceled"
    return {
        "sequenceId": sequence["id"], "countdownStartedAt": sequence["started_at"],
        "deadline": deadline, "state": state,
        "attempts": [attempt_status(attempt, deadline, now) for attempt in rows],
    }


def list_attempts(connection, session_id: UUID, incident_id: UUID, now: datetime) -> list[dict]:
    rows = connection.execute(text("""
        SELECT a.*, s.started_at
        FROM rafiq_fixture.emergency_attempts a JOIN rafiq_fixture.emergency_sequences s
            ON s.session_id = a.session_id AND s.id = a.sequence_id
        WHERE a.session_id = :session AND s.incident_id = :incident ORDER BY a.claimed_at, a.id
    """), {"session": session_id, "incident": incident_id}).mappings()
    return [attempt_status(attempt, attempt["started_at"] + SEQUENCE_LIFETIME, now) for attempt in rows]


def begin_sequence(connection, owner: UUID, params, incident_id: UUID, now: datetime) -> dict:
    # The browser also registers on escalation. The sequence must not depend on
    # that earlier request arriving or on recording being enabled.
    register_incident(connection, owner, params["session"], incident_id, ["drowsiness"])
    if not connection.execute(text("""
        SELECT EXISTS (SELECT 1 FROM rafiq_fixture.session_incidents
                       WHERE session_id = :session AND id = :incident AND behaviors ? 'drowsiness')
    """), {**params, "incident": incident_id}).scalar_one():
        raise withheld()
    if connection.execute(text("""
        SELECT EXISTS (
            SELECT 1 FROM rafiq_fixture.emergency_sequences WHERE session_id = :session
                AND id <> :sequence AND invalidated_at IS NULL AND started_at > :oldest
        )
    """), {**params, "oldest": now - SEQUENCE_LIFETIME}).scalar_one():
        raise withheld()
    connection.execute(text("""
        INSERT INTO rafiq_fixture.emergency_sequences (session_id, id, started_at, incident_id)
        VALUES (:session, :sequence, :now, :incident) ON CONFLICT DO NOTHING
    """), {**params, "now": now, "incident": incident_id})
    return sequence_status(connection, params, now)


def invalidate_sequence(connection, params, now: datetime) -> None:
    # Cancellation may reach the server before the countdown request.
    connection.execute(text("""
        INSERT INTO rafiq_fixture.emergency_sequences (session_id, id, started_at, invalidated_at)
        VALUES (:session, :sequence, :now, :now)
        ON CONFLICT (session_id, id) DO UPDATE SET invalidated_at = :now
            WHERE emergency_sequences.invalidated_at IS NULL
    """), {**params, "now": now})
    connection.execute(text("""
        DELETE FROM rafiq_fixture.emergency_confirmations WHERE session_id = :session AND sequence_id = :sequence
    """), params)


def check_target(connection, owner: UUID, params, target: Target, now: datetime, recipient: SyntheticRecipient):
    seq = sequence_row(connection, params)
    start = seq["started_at"]
    if (target.countdownStartedAt != start or seq["invalidated_at"] is not None
            or not start + CANCELLATION_WINDOW <= now < start + SEQUENCE_LIFETIME):
        raise withheld()
    # Contact and account mutations hold the caller's identity lock. Channel
    # qualification and recipient consent writers take the exclusive form of this lock.
    connection.execute(text("SELECT pg_advisory_xact_lock_shared(:key)"), {"key": CHANNEL_UPDATE_LOCK})
    statuses = qualification(connection)
    for raw in active_contacts(connection, owner):
        contact = contact_response(raw, statuses)
        eligible = {channel.channel for channel in contact.channels if channel.status == "eligible"}
        if not eligible:
            continue
        if (contact.contactId != target.contactId or contact.destinationVersion != target.destinationVersion
                or target.channel not in eligible):
            raise withheld()
        destination = contact.email if target.channel == "email" else contact.whatsappNumber
        if destination is None or not recipient.accepts(target.channel, destination):
            raise withheld()
        # The row transaction IDs change even when consent or qualification
        # is withdrawn and then granted again before confirmation arrives.
        stamp = connection.execute(text("""
            SELECT concat(q.xmin::text, ':', p.xmin::text)
            FROM rafiq_fixture.emergency_channel_qualification q
            LEFT JOIN rafiq_fixture.emergency_whatsapp_permissions p
                ON q.channel = 'whatsapp' AND p.driver_id = :owner AND p.whatsapp_number = :destination
            WHERE q.channel = :channel
        """), {"owner": owner, "channel": target.channel, "destination": destination}).scalar_one()
        return destination, raw["position"], start, stamp
    raise withheld()


def require_unclaimed(connection, params):
    if connection.execute(text("""
        SELECT EXISTS (SELECT 1 FROM rafiq_fixture.emergency_attempts
                       WHERE session_id = :session AND sequence_id = :sequence)
    """), params).scalar_one():
        raise withheld()


def prepare(connection, owner: UUID, params, target: Target, recipient: SyntheticRecipient) -> dict:
    require_unclaimed(connection, params)
    now = recipient.now()
    _, _, started, stamp = check_target(connection, owner, params, target, now, recipient)
    challenge = token_urlsafe(32)
    expires = min(recipient.now() + CHALLENGE_LIFETIME, started + SEQUENCE_LIFETIME)
    if expires <= recipient.now():
        raise withheld()
    connection.execute(text("""
        DELETE FROM rafiq_fixture.emergency_confirmations
        WHERE session_id = :session AND expires_at <= :now
    """), {**params, "now": now})
    connection.execute(text("""
        INSERT INTO rafiq_fixture.emergency_confirmations
            (digest, session_id, sequence_id, contact_id, destination_version, channel, eligibility_stamp, expires_at)
        VALUES (:digest, :session, :sequence, :contact, :version, :channel, :stamp, :expires)
    """), {**params, "digest": digest(challenge), "contact": target.contactId, "version": target.destinationVersion,
           "channel": target.channel, "stamp": stamp, "expires": expires})
    return {"challenge": challenge, "expiresAt": expires}


def check_observation(confirmation: Confirmation, now: datetime) -> None:
    if (not (confirmation.usableCamera and confirmation.qualifyingDrowsiness
             and confirmation.supervisorAuthorized and confirmation.uncanceled)
            or not timedelta(0) <= now - confirmation.observedAt <= OBSERVATION_AGE):
        raise withheld()


def claim(connection, owner: UUID, params, confirmation: Confirmation, recipient: SyntheticRecipient):
    target = confirmation.target
    require_unclaimed(connection, params)
    _, order, _, stamp = check_target(connection, owner, params, target, recipient.now(), recipient)
    now = recipient.now()
    check_observation(confirmation, now)
    expires = connection.execute(text("""
        DELETE FROM rafiq_fixture.emergency_confirmations
        WHERE digest = :digest AND session_id = :session AND sequence_id = :sequence
            AND contact_id = :contact AND destination_version = :version AND channel = :channel
            AND eligibility_stamp = :stamp AND expires_at > :now
        RETURNING expires_at
    """), {**params, "digest": digest(confirmation.challenge), "contact": target.contactId,
           "version": target.destinationVersion, "channel": target.channel,
           "stamp": stamp, "now": now}).scalar_one_or_none()
    if expires is None:
        raise withheld()
    attempt_id = uuid4()
    connection.execute(text("""
        INSERT INTO rafiq_fixture.emergency_attempts
            (id, session_id, sequence_id, contact_id, channel, contact_order, claimed_at)
        VALUES (:id, :session, :sequence, :contact, :channel, :position, :now)
    """), {**params, "id": attempt_id, "contact": target.contactId, "channel": target.channel,
           "position": order, "now": now})
    return attempt_id, expires, stamp


def dispatch(connection, owner: UUID, params, confirmation: Confirmation, attempt_id: UUID,
             expires: datetime, stamp: str, display_name: str | None,
             recipient: SyntheticRecipient, disconnected) -> dict:
    target = confirmation.target
    destination, _, started, current_stamp = check_target(connection, owner, params, target, recipient.now(), recipient)
    if current_stamp != stamp or disconnected():
        raise withheld()
    checked_at = recipient.now()
    check_observation(confirmation, checked_at)
    if checked_at >= expires:
        raise withheld()
    name = display_name or "the driver"
    observed = confirmation.observedAt.astimezone(timezone.utc).isoformat(timespec="seconds")
    message = MESSAGE_TEMPLATE.replace("[time]", observed).replace("[driver name]", name)
    # The fixture sends to its allowlisted in-process recipient and accepts no coordinates.
    # Only the request that just committed the claim enters this block.
    try:
        recipient.send(channel=target.channel, destination=destination, message=message + " Location unavailable.")
    except Exception:
        # The transport outcome is unknown. Leave the durable claim in place.
        raise SessionProblem(503, "emergency_outcome_unconfirmed", "Check the saved contact attempt") from None
    attempt = connection.execute(text("""
        UPDATE rafiq_fixture.emergency_attempts SET accepted_at = :now
        WHERE id = :id RETURNING *
    """), {"id": attempt_id, "now": recipient.now()}).mappings().one()
    return attempt_status(attempt, started + SEQUENCE_LIFETIME, recipient.now())
