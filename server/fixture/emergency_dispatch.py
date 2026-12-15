"""Request-scoped authority and ordered synthetic contact attempts."""

import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from secrets import token_urlsafe
from typing import Literal, Protocol
from urllib.parse import urlencode
from uuid import UUID, uuid4

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import text

from fixture.clips import register_incident
from fixture.data_lifecycle import session_eligibility
from fixture.database import EMERGENCY_REVIEW_SCHEMA_REVISIONS, schema_revision
from fixture.emergency_contacts import Channel, active_contacts, contact_response, location_sharing_allowed, qualification
from fixture.resend_alert import LOCATION_UNAVAILABLE, ResendAlert, ResendRejected, alert_message
from fixture.sessions import SessionProblem, owned_session

CANCELLATION_WINDOW = timedelta(seconds=15)
SEQUENCE_LIFETIME = timedelta(seconds=120)
CHALLENGE_LIFETIME = timedelta(seconds=2)
OBSERVATION_AGE = timedelta(seconds=1)
LOCATION_LIFETIME = timedelta(hours=24)
CHANNEL_UPDATE_LOCK = 57044090


class SyntheticRecipient(Protocol):
    def allows_driver(self, owner: UUID) -> bool: ...
    def now(self) -> datetime: ...
    def accepts(self, channel: Channel, destination: str) -> bool: ...
    def send(self, *, attempt_id: UUID, session_id: UUID, channel: Channel, destination: str, message: str) -> None: ...


def dispatch_windows(recipient: SyntheticRecipient) -> tuple[timedelta, timedelta | None]:
    """Challenge lifetime and observation age; local-live bounds dispatch by sequence lifetime instead."""
    return (getattr(recipient, "challenge_lifetime", CHALLENGE_LIFETIME),
            getattr(recipient, "observation_age", OBSERVATION_AGE))


@dataclass(frozen=True)
class LiveEmergencyRecipient:
    """Real-clock recipient policy that restricts live Resend sends to approved test addresses.

    In local-live, once the 15-second cancellation window elapses, cloud latency must not block an
    eligible emergency email: challenges remain valid for the sequence lifetime and the 8-second
    observation-age cutoff is not enforced. Non-local-live modes keep the 2-second / 1-second limits.
    """

    allowed_recipients: frozenset[str]
    challenge_lifetime: timedelta = SEQUENCE_LIFETIME
    observation_age: timedelta | None = None

    @classmethod
    def from_environment(cls, env: Mapping[str, str]) -> "LiveEmergencyRecipient":
        raw = env.get("RAFIQ_RESEND_ALLOWED_RECIPIENTS", "")
        allowed = frozenset(item.strip().lower() for item in raw.split(",") if item.strip())
        return cls(
            allowed_recipients=allowed,
            challenge_lifetime=SEQUENCE_LIFETIME,
            observation_age=None,
        )

    def allows_driver(self, owner: UUID) -> bool:
        return True

    def now(self) -> datetime:
        return datetime.now(timezone.utc)

    def accepts(self, channel: Channel, destination: str) -> bool:
        return channel == "email" and destination.strip().lower() in self.allowed_recipients

    def send(self, *, attempt_id: UUID, session_id: UUID, channel: Channel, destination: str, message: str) -> None:
        raise RuntimeError("Live emergency alerts require ResendAlert")


@dataclass(frozen=True)
class EligibleChannel:
    contact_id: UUID
    version: UUID
    channel: Channel
    order: int
    destination: str

    def reference(self) -> dict:
        return {"contactId": str(self.contact_id), "destinationVersion": str(self.version),
                "channel": self.channel, "contactOrder": self.order}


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


class PreciseLocation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    capturedAt: AwareDatetime
    latitude: float = Field(strict=True, ge=-90, le=90)
    longitude: float = Field(strict=True, ge=-180, le=180)


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    challenge: str = Field(min_length=1, max_length=128)
    target: Target
    observedAt: AwareDatetime
    usableCamera: StrictBool
    supervisorAuthorized: StrictBool
    qualifyingDrowsiness: StrictBool
    uncanceled: StrictBool
    location: PreciseLocation | None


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
    row = connection.execute(text(f"""
        SELECT sessions.state, sessions.monitoring_tab_id, sessions.readiness,
               admissions.clerk_session_digest
        FROM rafiq_fixture.sessions AS sessions
        LEFT JOIN rafiq_fixture.emergency_admissions AS admissions
            ON admissions.session_id = sessions.id
        WHERE sessions.id = :id AND sessions.driver_id = :owner AND {session_eligibility("sessions")}
        FOR NO KEY UPDATE OF sessions
    """), {"id": session_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise SessionProblem(404, "resource_unavailable", "Session unavailable")
    if (row["state"] != "active" or row["monitoring_tab_id"] != tab_id
            or row["readiness"].get("operatingMode") != "supervised"
            or row["readiness"].get("supervisorDelegated") is not True
            or row["clerk_session_digest"] != digest(clerk_session)):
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
    if attempt.get("resend_rejected_at") is not None:
        state, updated = "failed", attempt["resend_rejected_at"]
    if attempt["terminal_state"] is not None:
        state, updated = attempt["terminal_state"], attempt["terminal_at"]
    return {
        "attemptId": attempt["id"], "channel": attempt["channel"], "state": state,
        "contactOrder": attempt["contact_order"], "updatedAt": updated,
    }


def sequence_attempts(connection, params):
    return connection.execute(text("""
        SELECT * FROM rafiq_fixture.emergency_attempts
        WHERE session_id = :session AND sequence_id = :sequence ORDER BY contact_order, channel
    """), params).mappings().all()


def _parse_datetime(value):
    if value is None or isinstance(value, datetime):
        return value
    return datetime.fromisoformat(value)


def _parse_uuid(value):
    if value is None or isinstance(value, UUID):
        return value
    return UUID(value)


def _sequence_snapshot(connection, owner: UUID, params):
    """Acquire CHANNEL_UPDATE_LOCK and read sequence, channel qualification (with xmin),
    active contacts and attempts in a single round trip."""
    return connection.execute(text("""
        WITH _ch_lock AS MATERIALIZED (
            SELECT pg_advisory_xact_lock_shared(:channel_lock) AS _lock
        )
        SELECT
            (SELECT row_to_json(s) FROM (
                SELECT id, started_at, invalidated_at, closed_at, targets
                FROM rafiq_fixture.emergency_sequences
                WHERE session_id = :session AND id = :sequence
            ) s) AS seq,
            (SELECT json_agg(q) FROM (
                SELECT channel, status, xmin::text AS stamp
                FROM rafiq_fixture.emergency_channel_qualification
            ) q) AS qual,
            (SELECT json_agg(c ORDER BY c.position) FROM (
                SELECT id, position, name, email, destination_version
                FROM rafiq_fixture.emergency_contacts
                WHERE driver_id = :owner AND position IS NOT NULL
            ) c) AS contacts,
            (SELECT json_agg(row_to_json(a) ORDER BY a.contact_order, a.channel)
             FROM rafiq_fixture.emergency_attempts a
             WHERE a.session_id = :session AND a.sequence_id = :sequence) AS attempts
        FROM _ch_lock
    """), {**params, "owner": owner, "channel_lock": CHANNEL_UPDATE_LOCK}).mappings().one()


def _normalize_attempt(row: dict) -> dict:
    return {
        **row,
        "id": _parse_uuid(row["id"]),
        "claimed_at": _parse_datetime(row.get("claimed_at")),
        "accepted_at": _parse_datetime(row.get("accepted_at")),
        "resend_rejected_at": _parse_datetime(row.get("resend_rejected_at")),
        "terminal_at": _parse_datetime(row.get("terminal_at")),
    }


def _live_channels(snapshot, recipient: SyntheticRecipient) -> tuple[list[EligibleChannel], list[dict]]:
    qual_rows = snapshot["qual"] or []
    statuses = {"email": next((row["status"] for row in qual_rows if row["channel"] == "email"), "unavailable")}
    live = []
    for raw in snapshot["contacts"] or []:
        contact = contact_response(raw, statuses)
        for channel in contact.channels:
            destination = contact.email
            if channel.status == "eligible" and destination and recipient.accepts(channel.channel, destination):
                live.append(EligibleChannel(contact.contactId, contact.destinationVersion,
                                            channel.channel, raw["position"], destination))
    return live, qual_rows


def sequence_status(connection, owner: UUID, params, recipient: SyntheticRecipient) -> dict:
    now = recipient.now()
    snapshot = _sequence_snapshot(connection, owner, params)
    sequence = snapshot["seq"]
    if sequence is None:
        raise missing()
    started_at = _parse_datetime(sequence["started_at"])
    deadline = started_at + SEQUENCE_LIFETIME
    rows = [_normalize_attempt(row) for row in (snapshot["attempts"] or [])]
    state = "active"
    next_target = None
    if now >= deadline:
        state = "closed"
    elif sequence["invalidated_at"] is not None:
        state = "canceled"
    elif sequence["closed_at"] is not None:
        state = "closed"
    elif now >= started_at + CANCELLATION_WINDOW:
        live, _ = _live_channels(snapshot, recipient)
        plan = sequence["targets"] if sequence["targets"] is not None else [entry.reference() for entry in live]
        outstanding, waiting = current_contact(plan, rows)
        live_targets = [entry.reference() for entry in live]
        next_target = next((item for item in outstanding if item in live_targets), None)
        if not waiting and next_target is None:
            state = "closed"
    return {
        "sequenceId": _parse_uuid(sequence["id"]), "countdownStartedAt": started_at,
        "deadline": deadline, "checkedAt": now, "state": state, "nextTarget": next_target,
        "attempts": [attempt_status(attempt, deadline, now) for attempt in rows],
    }


def recorded_attempts(connection, session_id: UUID, *, incident_id: UUID | None = None):
    return connection.execute(text("""
        SELECT a.*, s.started_at, (
            SELECT jsonb_agg(jsonb_build_object('state', e.state, 'updatedAt', e.occurred_at)
                             ORDER BY e.occurred_at, e.state, e.event_id)
            FROM rafiq_fixture.emergency_provider_events e WHERE e.attempt_id = a.id
        ) AS updates
        FROM rafiq_fixture.emergency_attempts a JOIN rafiq_fixture.emergency_sequences s
            ON s.session_id = a.session_id AND s.id = a.sequence_id
        WHERE a.session_id = :session AND (CAST(:incident AS uuid) IS NULL OR s.incident_id = :incident)
        ORDER BY s.started_at, a.contact_order, a.channel, a.id
    """), {
        "session": session_id, "incident": incident_id,
    }).mappings()


def review_attempt(attempt, now: datetime) -> dict:
    return {
        **attempt_status(attempt, attempt["started_at"] + SEQUENCE_LIFETIME, now),
        **({"updates": attempt["updates"]} if attempt["updates"] else {}),
    }


def list_attempts(connection, session_id: UUID, incident_id: UUID, now: datetime) -> list[dict]:
    return [review_attempt(row, now) for row in recorded_attempts(connection, session_id, incident_id=incident_id)]


def review_sequences(connection, session_id: UUID, now: datetime) -> list[dict]:
    sequences = connection.execute(text("""
        SELECT id, incident_id, started_at, invalidated_at, stop_reason
        FROM rafiq_fixture.emergency_sequences
        WHERE session_id = :session AND (incident_id IS NOT NULL OR stop_reason IS NOT NULL)
        ORDER BY started_at, id LIMIT 1025
    """), {"session": session_id}).mappings().all()
    if len(sequences) > 1024:
        raise SessionProblem(413, "emergency_evidence_too_large", "Emergency evidence exceeds the fixture limit")
    attempts = {}
    for row in recorded_attempts(connection, session_id):
        attempts.setdefault(row["sequence_id"], []).append(review_attempt(row, now))
    return [
        {"sequenceId": row["id"], "incidentId": row["incident_id"],
         "startedAt": row["started_at"] if row["incident_id"] else None,
         "stoppedAt": row["invalidated_at"], "stopReason": row["stop_reason"],
         "attempts": attempts.get(row["id"], [])}
        for row in sequences
    ]


def begin_sequence(connection, owner: UUID, params, incident_id: UUID, recipient: SyntheticRecipient) -> dict:
    now = recipient.now()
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
    return sequence_status(connection, owner, params, recipient)


def invalidate_sequence(connection, params, now: datetime, reason: str) -> None:
    # Cancellation may reach the server before the countdown request.
    if schema_revision(connection, "api") in EMERGENCY_REVIEW_SCHEMA_REVISIONS:
        connection.execute(text("""
            INSERT INTO rafiq_fixture.emergency_sequences (session_id, id, started_at, invalidated_at, stop_reason)
            VALUES (:session, :sequence, :now, :now, :reason)
            ON CONFLICT (session_id, id) DO UPDATE SET invalidated_at = :now, stop_reason = :reason
                WHERE emergency_sequences.invalidated_at IS NULL
        """), {**params, "now": now, "reason": reason})
    else:
        connection.execute(text("""
            INSERT INTO rafiq_fixture.emergency_sequences (session_id, id, started_at, invalidated_at)
            VALUES (:session, :sequence, :now, :now)
            ON CONFLICT (session_id, id) DO UPDATE SET invalidated_at = :now
                WHERE emergency_sequences.invalidated_at IS NULL
        """), {**params, "now": now})
    connection.execute(text("""
        DELETE FROM rafiq_fixture.emergency_confirmations WHERE session_id = :session AND sequence_id = :sequence
    """), params)


def eligible_channels(connection, owner: UUID, recipient: SyntheticRecipient) -> list[EligibleChannel]:
    # Contact and account mutations hold the caller's identity lock. Channel
    # qualification and recipient consent writers take the exclusive form of this lock.
    connection.execute(text("SELECT pg_advisory_xact_lock_shared(:key)"), {"key": CHANNEL_UPDATE_LOCK})
    statuses = qualification(connection)
    result = []
    for raw in active_contacts(connection, owner):
        contact = contact_response(raw, statuses)
        for channel in contact.channels:
            destination = contact.email
            if channel.status == "eligible" and destination and recipient.accepts(channel.channel, destination):
                result.append(EligibleChannel(contact.contactId, contact.destinationVersion,
                                              channel.channel, raw["position"], destination))
    return result


def current_contact(plan, rows):
    """Return the current contact's unsent targets and whether its outcomes are unresolved."""
    if any(row["terminal_state"] == "delivered" for row in rows):
        return [], False
    outcomes = {
        (str(row["contact_id"]), row["channel"]):
            row["terminal_state"] or ("failed" if row.get("resend_rejected_at") is not None else None)
        for row in rows
    }
    for order in (1, 2):
        keys = [(entry, (entry["contactId"], entry["channel"])) for entry in plan if entry["contactOrder"] == order]
        unsent = [entry for entry, key in keys if key not in outcomes]
        pending = any(key in outcomes and outcomes[key] is None for _, key in keys)
        if unsent or pending:
            return unsent, pending
    return [], False


def check_target(connection, owner: UUID, params, target: Target, recipient: SyntheticRecipient,
                 claimed_attempt: UUID | None = None):
    snapshot = _sequence_snapshot(connection, owner, params)
    seq = snapshot["seq"]
    if seq is None:
        raise missing()
    start = _parse_datetime(seq["started_at"])
    if (target.countdownStartedAt != start or seq["invalidated_at"] is not None or seq["closed_at"] is not None
            or not start + CANCELLATION_WINDOW <= recipient.now() < start + SEQUENCE_LIFETIME):
        raise withheld()
    live, qual_rows = _live_channels(snapshot, recipient)
    plan = seq["targets"] if seq["targets"] is not None else [entry.reference() for entry in live]
    rows = [_normalize_attempt(row) for row in (snapshot["attempts"] or [])]
    if claimed_attempt is not None:
        own_claim = next((row for row in rows if row["id"] == claimed_attempt), None)
        if (own_claim is None or own_claim["accepted_at"] is not None or own_claim["terminal_state"] is not None
                or own_claim.get("resend_rejected_at") is not None):
            raise withheld()
        rows = [row for row in rows if row["id"] != claimed_attempt]
    outstanding, _ = current_contact(plan, rows)
    choice = next((entry for entry in live if entry.contact_id == target.contactId
                   and entry.version == target.destinationVersion and entry.channel == target.channel
                   and entry.reference() in outstanding), None)
    if choice is None:
        raise withheld()
    # Row transaction IDs change even when eligibility is withdrawn and then granted again.
    stamp = next((row["stamp"] for row in qual_rows if row["channel"] == target.channel), None)
    if stamp is None:
        raise withheld()
    return choice, start, stamp, plan


def prepare(connection, owner: UUID, params, target: Target, recipient: SyntheticRecipient) -> dict:
    now = recipient.now()
    _, started, stamp, _ = check_target(connection, owner, params, target, recipient)
    challenge = token_urlsafe(32)
    challenge_lifetime, _ = dispatch_windows(recipient)
    expires = min(recipient.now() + challenge_lifetime, started + SEQUENCE_LIFETIME)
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


def check_observation(confirmation: Confirmation, now: datetime, recipient: SyntheticRecipient) -> None:
    _, observation_age = dispatch_windows(recipient)
    age = now - confirmation.observedAt
    if (not (confirmation.usableCamera and confirmation.qualifyingDrowsiness
             and confirmation.supervisorAuthorized and confirmation.uncanceled)
            or age < timedelta(0)
            or (observation_age is not None and age > observation_age)):
        raise withheld()


def claim(connection, owner: UUID, params, confirmation: Confirmation, recipient: SyntheticRecipient,
          uses_resend: bool):
    target = confirmation.target
    choice, _, stamp, plan = check_target(connection, owner, params, target, recipient)
    now = recipient.now()
    check_observation(confirmation, now, recipient)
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
    if uses_resend:
        connection.execute(text("""
            WITH _plan AS (
                UPDATE rafiq_fixture.emergency_sequences SET targets = CAST(:plan AS jsonb)
                WHERE session_id = :session AND id = :sequence AND targets IS NULL
            )
            INSERT INTO rafiq_fixture.emergency_attempts
                (id, session_id, sequence_id, contact_id, channel, contact_order, claimed_at, uses_resend)
            VALUES (:id, :session, :sequence, :contact, :channel, :position, :now, true)
        """), {**params, "plan": json.dumps(plan), "id": attempt_id, "contact": target.contactId,
               "channel": target.channel, "position": choice.order, "now": now})
    else:
        connection.execute(text("""
            WITH _plan AS (
                UPDATE rafiq_fixture.emergency_sequences SET targets = CAST(:plan AS jsonb)
                WHERE session_id = :session AND id = :sequence AND targets IS NULL
            )
            INSERT INTO rafiq_fixture.emergency_attempts
                (id, session_id, sequence_id, contact_id, channel, contact_order, claimed_at)
            VALUES (:id, :session, :sequence, :contact, :channel, :position, :now)
        """), {**params, "plan": json.dumps(plan), "id": attempt_id, "contact": target.contactId,
               "channel": target.channel, "position": choice.order, "now": now})
    return attempt_id, expires, stamp, now


def dispatch(connection, owner: UUID, params, confirmation: Confirmation, attempt_id: UUID,
             expires: datetime, stamp: str, display_name: str | None,
             recipient: SyntheticRecipient, disconnected, resend: ResendAlert | None) -> dict:
    target = confirmation.target
    choice, started, current_stamp, _ = check_target(connection, owner, params, target, recipient, attempt_id)
    if current_stamp != stamp:
        raise withheld()
    name = display_name or "the driver"
    location = confirmation.location
    # The caller holds the same identity lock as the D21 consent writer.
    share_location = (
        resend is not None and location is not None and location_sharing_allowed(connection, owner)
    )
    if disconnected():
        raise withheld()
    checked_at = recipient.now()
    check_observation(confirmation, checked_at, recipient)
    if checked_at >= expires:
        raise withheld()
    map_url = None
    if share_location and location is not None and timedelta(0) <= checked_at - location.capturedAt < LOCATION_LIFETIME:
        query = urlencode({"api": 1, "query": f"{location.latitude},{location.longitude}"})
        map_url = f"https://www.google.com/maps/search/?{query}"

    # Only the request that just committed the claim enters this block.
    message_id = None
    try:
        if resend is not None:
            message_id = resend.send(attempt_id=attempt_id, destination=choice.destination, name=name,
                                     observed_at=confirmation.observedAt, map_url=map_url)
        else:
            message = alert_message(name, confirmation.observedAt)
            recipient.send(attempt_id=attempt_id, session_id=params["session"], channel=target.channel,
                           destination=choice.destination, message=f"{message} {LOCATION_UNAVAILABLE}")
    except ResendRejected:
        attempt = connection.execute(text("""
            UPDATE rafiq_fixture.emergency_attempts SET resend_rejected_at = :now
            WHERE id = :id RETURNING *
        """), {"id": attempt_id, "now": recipient.now()}).mappings().one()
        return attempt_status(attempt, started + SEQUENCE_LIFETIME, recipient.now())
    except Exception:
        # The transport outcome is unknown. Leave the durable claim in place.
        raise SessionProblem(503, "emergency_outcome_unconfirmed", "Check the saved contact attempt") from None
    if message_id is not None:
        attempt = connection.execute(text("""
            UPDATE rafiq_fixture.emergency_attempts
            SET resend_message_id = :message, accepted_at = LEAST(accepted_at, :now)
            WHERE id = :id RETURNING *
        """), {"id": attempt_id, "message": message_id, "now": recipient.now()}).mappings().one()
    else:
        attempt = connection.execute(text("""
            UPDATE rafiq_fixture.emergency_attempts SET accepted_at = LEAST(accepted_at, :now)
            WHERE id = :id RETURNING *
        """), {"id": attempt_id, "now": recipient.now()}).mappings().one()
    return attempt_status(attempt, started + SEQUENCE_LIFETIME, recipient.now())
