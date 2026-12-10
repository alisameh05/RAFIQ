"""M08 temporary chat volatile memory, PRD §8.8 context assembler, and turn authorization."""

from collections import OrderedDict
import copy
from dataclasses import dataclass
from datetime import UTC, datetime
import json
import re
from threading import Lock
from typing import Literal
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap, aes_key_unwrap
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.analytics import analytics_status
from fixture.analytics_jobs import (
    RESULT_VERSION,
    add_full_session_units,
    read_analysis,
)
from fixture.chat_adapters import (
    PROVIDERS,
    ChatProvider,
    ChatProviderAdapter,
    ChatProviderError,
    ProviderAllowanceExhausted,
    ProviderDependencyError,
    ProviderLinkExpired,
    ProviderNotQualified,
    ProviderTimeout,
    ProviderUnavailable,
)
from fixture.chat_connections import (
    ChatProblem,
    decrypt_credentials,
    effective_provider_status,
    has_approved_disclosure,
    parse_provider,
)
from fixture.data_lifecycle import session_eligibility
from fixture.database import ANALYTICS_SCHEMA_REVISIONS, schema_revision
from fixture.sessions import timestamp
from fixture.sync import FIXTURE_WRAP_KEY, decode_token

MESSAGE_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]")
MAX_CONVERSATIONS = 512
MAX_CLOSED_TOMBSTONES = 2048
MAX_MESSAGES_PER_CONVERSATION = 100
MAX_EVENTS_PER_SESSION = 50
DEFAULT_AUTO_SESSIONS = 10

METRIC_METHODS: dict[str, tuple[str, str]] = {
    "monitoredMs": ("ms", "monitoredIntervals"),
    "usableMs": ("ms", "usableIntervals"),
    "coverage": ("ratio", "usableOverMonitored"),
    "incidents": ("count", "distinctIncidents"),
    "warnings": ("count", "issuedWarnings"),
    "behaviorDurationMs": ("ms", "observableIntervalUnion"),
    "incidentsPerHour": ("incidents/hour", "incidentsPerMonitoredHour"),
    "behaviorTimeShare": ("ratio", "behaviorDurationOverMonitored"),
}


class ChatSend(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversationId: UUID
    message: str = Field(min_length=1, max_length=8000)
    sessionIds: list[UUID] | None = Field(default=None, max_length=4)

    @field_validator("message")
    @classmethod
    def valid_message(cls, value: str) -> str:
        if MESSAGE_CONTROL_CHARS.search(value) or not value.strip():
            raise ValueError("Enter a non-empty question")
        return value


class ChatReply(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversationId: UUID
    reply: str = Field(min_length=1, max_length=24000)
    scope: list[UUID]
    generatedAt: str


class AllowlistedEvent(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    eventId: str
    behavior_class: str = Field(alias="class")
    relativeStartMs: int
    durationMs: int
    severity: str


class AllowlistedMetric(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str
    value: float | int
    unit: str
    method: str
    denominator: float | None = None


class AllowlistedBehaviorCount(BaseModel):
    model_config = ConfigDict(extra="forbid")
    behavior: str
    count: int
    durationMs: int | None = None


class AllowlistedSession(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sessionId: str
    startedAt: str
    endedAt: str
    durationMs: int
    coverage: float | None
    incidentCount: int | None
    behaviorCounts: list[AllowlistedBehaviorCount]
    validatedMetrics: list[AllowlistedMetric]
    events: list[AllowlistedEvent]
    limitations: list[str]


class AllowlistedContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    allowlistVersion: Literal["prd-8.8-v1"] = "prd-8.8-v1"
    sessions: list[AllowlistedSession]


@dataclass(frozen=True)
class ConversationScope:
    owner_id: UUID
    provider: ChatProvider
    conversation_id: UUID
    credential_version: int
    consent_version: str

    @property
    def close_key(self) -> tuple[UUID, ChatProvider, UUID]:
        return (self.owner_id, self.provider, self.conversation_id)

    @property
    def provider_key(self) -> tuple[UUID, ChatProvider]:
        return (self.owner_id, self.provider)


class VolatileChatStore:
    """Strictly memory-only multi-turn conversation store scoped to active authority."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._conversations: OrderedDict[ConversationScope, list[dict[str, str]]] = OrderedDict()
        self._closed: OrderedDict[tuple[UUID, ChatProvider, UUID], bool] = OrderedDict()
        self._provider_epochs: dict[tuple[UUID, ChatProvider], int] = {}
        self._owners_by_subject: dict[str, UUID] = {}

    def register_owner(self, *, subject: str, owner_id: UUID) -> None:
        with self._lock:
            self._owners_by_subject[subject] = owner_id

    def begin_turn(self, scope: ConversationScope) -> tuple[list[dict[str, str]], int]:
        with self._lock:
            if scope.close_key in self._closed:
                raise ChatProblem(409, "conversation_closed", "This temporary chat was closed")
            epoch = self._provider_epochs.get(scope.provider_key, 0)
            turns = self._conversations.get(scope)
            if turns is not None:
                self._conversations.move_to_end(scope)
                return copy.deepcopy(turns), epoch
            return [], epoch

    def commit_turn(
        self,
        scope: ConversationScope,
        *,
        expected_epoch: int,
        user_message: str,
        assistant_reply: str,
    ) -> bool:
        with self._lock:
            if scope.close_key in self._closed:
                return False
            if self._provider_epochs.get(scope.provider_key, 0) != expected_epoch:
                return False
            turns = self._conversations.get(scope)
            if turns is None:
                turns = []
                self._conversations[scope] = turns
            else:
                self._conversations.move_to_end(scope)
            turns.append({"role": "user", "content": user_message})
            turns.append({"role": "assistant", "content": assistant_reply})
            if len(turns) > MAX_MESSAGES_PER_CONVERSATION:
                del turns[: len(turns) - MAX_MESSAGES_PER_CONVERSATION]
            while len(self._conversations) > MAX_CONVERSATIONS:
                self._conversations.popitem(last=False)
            return True

    def close_conversation(self, *, owner_id: UUID, provider: ChatProvider, conversation_id: UUID) -> None:
        close_key = (owner_id, provider, conversation_id)
        with self._lock:
            self._closed[close_key] = True
            self._closed.move_to_end(close_key)
            while len(self._closed) > MAX_CLOSED_TOMBSTONES:
                self._closed.popitem(last=False)
            matching = [scope for scope in self._conversations if scope.close_key == close_key]
            for scope in matching:
                del self._conversations[scope]

    def invalidate_provider(self, *, owner_id: UUID, provider: ChatProvider) -> None:
        provider_key = (owner_id, provider)
        with self._lock:
            self._provider_epochs[provider_key] = self._provider_epochs.get(provider_key, 0) + 1
            matching = [scope for scope in self._conversations if scope.provider_key == provider_key]
            for scope in matching:
                del self._conversations[scope]

    def _clear_owner_locked(self, owner_id: UUID) -> None:
        active_providers = {item.provider for item in self._conversations if item.owner_id == owner_id}
        for provider in PROVIDERS:
            provider_key = (owner_id, provider)
            if provider_key in self._provider_epochs or provider in active_providers:
                self._provider_epochs[provider_key] = self._provider_epochs.get(provider_key, 0) + 1
        for scope in [item for item in self._conversations if item.owner_id == owner_id]:
            del self._conversations[scope]
        for close_key in [item for item in self._closed if item[0] == owner_id]:
            del self._closed[close_key]
        for subj in [key for key, value in self._owners_by_subject.items() if value == owner_id]:
            del self._owners_by_subject[subj]

    def clear_owner(self, *, owner_id: UUID) -> None:
        with self._lock:
            self._clear_owner_locked(owner_id)

    def clear_subject(self, *, subject: str) -> None:
        with self._lock:
            owner_id = self._owners_by_subject.pop(subject, None)
            if owner_id is not None:
                self._clear_owner_locked(owner_id)


@dataclass(frozen=True)
class PreparedTurn:
    scope: ConversationScope
    credentials: dict[str, str]
    epoch: int
    history: list[dict[str, str]]
    driving_context: dict[str, object]
    scope_ids: list[UUID]


def _metric_method(code: str, method_version: str) -> str:
    if code in METRIC_METHODS:
        return f"{method_version}/{METRIC_METHODS[code][1]}"
    if code.startswith("coverage."):
        return f"{method_version}/observableOverMonitored"
    return method_version


def _validated_session_analytics(connection: Connection, owner: UUID, session_id: UUID) -> dict | None:
    revision = schema_revision(connection, "api")
    candidate: dict | None = None
    if revision in ANALYTICS_SCHEMA_REVISIONS:
        analysis = read_analysis(connection, owner, session_id)
        if analysis.get("state") == "ready" and analysis.get("result"):
            candidate = analysis["result"]
        elif analysis.get("previousResult"):
            candidate = analysis["previousResult"]
    if candidate is None:
        fallback = analytics_status(connection, owner, session_id)
        if fallback.get("state") == "ready" and fallback.get("result"):
            candidate = fallback["result"]
    if candidate is None:
        return None
    result = copy.deepcopy(candidate)
    if result.get("provenance", {}).get("analysisVersion") == RESULT_VERSION and isinstance(result.get("metrics"), list):
        add_full_session_units(result["metrics"])
    return result


def _allowlisted_events(connection: Connection, owner: UUID, session_id: UUID, device_id: UUID) -> list[AllowlistedEvent]:
    key_row = connection.execute(text("""
        SELECT id, wrapped_key
        FROM rafiq_fixture.device_keys
        WHERE driver_id = :owner AND device_id = :device
    """), {"owner": owner, "device": device_id}).mappings().one_or_none()
    if key_row is None:
        return []
    try:
        aes_key = AESGCM(aes_key_unwrap(FIXTURE_WRAP_KEY, decode_token(key_row["wrapped_key"])))
    except (InvalidUnwrap, ValueError):
        return []

    rows = connection.execute(text("""
        SELECT i.item_id, i.kind, i.payload, i.end_ms
        FROM rafiq_fixture.session_items AS i
        JOIN rafiq_fixture.sync_receipts AS r USING (item_id, session_id, driver_id)
        WHERE i.session_id = :session
          AND i.driver_id = :owner
          AND r.status = 'committed'
          AND i.kind IN ('detection', 'incident', 'warning')
        ORDER BY i.end_ms NULLS LAST, i.item_id
        LIMIT 256
    """), {"session": session_id, "owner": owner}).mappings().all()

    detections: dict[str, dict] = {}
    incidents: list[dict] = []
    warnings_by_incident: dict[str, str] = {}
    warnings_by_detection: dict[str, str] = {}

    for row in rows:
        aad = json.dumps({
            "ownerId": str(owner),
            "sessionId": str(session_id),
            "deviceId": str(device_id),
            "keyId": str(key_row["id"]),
            "itemId": str(row["item_id"]),
        }, separators=(",", ":")).encode("utf-8")
        try:
            envelope = json.loads(decode_token(row["payload"]))
            iv = decode_token(envelope["iv"])
            if len(iv) != 12:
                continue
            item = json.loads(aes_key.decrypt(iv, decode_token(envelope["ciphertext"]), aad))
        except (InvalidTag, ValueError, KeyError, TypeError):
            continue
        if item.get("itemId") != str(row["item_id"]) or item.get("sessionId") != str(session_id):
            continue
        kind = row["kind"]
        if kind == "detection":
            start_ms, end_ms, behavior = item.get("startMs"), item.get("endMs"), item.get("behavior")
            if isinstance(start_ms, int) and isinstance(end_ms, int) and end_ms >= start_ms and isinstance(behavior, str):
                detections[str(row["item_id"])] = {
                    "eventId": str(row["item_id"]),
                    "behavior": behavior,
                    "startMs": start_ms,
                    "durationMs": end_ms - start_ms,
                }
        elif kind == "incident":
            start_ms, end_ms, det_ids = item.get("startMs"), item.get("endMs"), item.get("detectionIds")
            if isinstance(start_ms, int) and isinstance(end_ms, int) and end_ms >= start_ms and isinstance(det_ids, list):
                incidents.append({
                    "eventId": str(row["item_id"]),
                    "startMs": start_ms,
                    "durationMs": end_ms - start_ms,
                    "detectionIds": [str(d) for d in det_ids],
                })
        elif kind == "warning":
            severity = "urgent" if item.get("level") == 2 else "initial"
            inc_id = item.get("incidentId")
            if isinstance(inc_id, str) and warnings_by_incident.get(inc_id) != "urgent":
                warnings_by_incident[inc_id] = severity
            for det_id in item.get("detectionIds") or []:
                det_key = str(det_id)
                if warnings_by_detection.get(det_key) != "urgent":
                    warnings_by_detection[det_key] = severity

    events: list[AllowlistedEvent] = []
    covered_detections: set[str] = set()
    for inc in incidents:
        covered_detections.update(inc["detectionIds"])
        classes = sorted({detections[d]["behavior"] for d in inc["detectionIds"] if d in detections})
        severity = warnings_by_incident.get(inc["eventId"])
        if severity is None:
            for d in inc["detectionIds"]:
                if d in warnings_by_detection:
                    severity = warnings_by_detection[d]
                    if severity == "urgent":
                        break
        events.append(AllowlistedEvent(
            eventId=inc["eventId"],
            behavior_class="+".join(classes) if classes else "incident",
            relativeStartMs=inc["startMs"],
            durationMs=inc["durationMs"],
            severity=severity or "recorded",
        ))
    for det_id, det in detections.items():
        if det_id in covered_detections:
            continue
        events.append(AllowlistedEvent(
            eventId=det["eventId"],
            behavior_class=det["behavior"],
            relativeStartMs=det["startMs"],
            durationMs=det["durationMs"],
            severity=warnings_by_detection.get(det_id, "detected"),
        ))
    events.sort(key=lambda item: (item.relativeStartMs, item.eventId))
    return events[:MAX_EVENTS_PER_SESSION]


def assemble_driving_context(
    connection: Connection,
    owner: UUID,
    requested_session_ids: list[UUID] | None,
) -> tuple[dict[str, object], list[UUID]]:
    """Assemble strict PRD §8.8 context from owner-scoped completed M03 sessions and validated M06 results."""
    requested = list(dict.fromkeys(requested_session_ids)) if requested_session_ids else []
    if requested:
        rows = connection.execute(text(f"""
            SELECT s.id, s.device_id, s.started_at, s.ended_at, s.elapsed_ms
            FROM rafiq_fixture.sessions AS s
            WHERE s.driver_id = :owner
              AND s.id = ANY(:ids)
              AND s.state = 'ended'
              AND {session_eligibility("s")}
            ORDER BY s.started_at DESC, s.id DESC
        """), {"owner": owner, "ids": requested}).mappings().all()
        if len(rows) != len(requested):
            raise ChatProblem(404, "resource_unavailable", "Session unavailable")
    else:
        rows = connection.execute(text(f"""
            SELECT s.id, s.device_id, s.started_at, s.ended_at, s.elapsed_ms
            FROM rafiq_fixture.sessions AS s
            WHERE s.driver_id = :owner
              AND s.state = 'ended'
              AND {session_eligibility("s")}
            ORDER BY s.started_at DESC, s.id DESC
            LIMIT :limit
        """), {"owner": owner, "limit": DEFAULT_AUTO_SESSIONS}).mappings().all()

    sessions_ctx: list[AllowlistedSession] = []
    used_ids: list[UUID] = []
    for row in rows:
        sid = row["id"]
        used_ids.append(sid)
        duration_ms = (
            int(row["elapsed_ms"])
            if row["elapsed_ms"] is not None
            else max(0, round((row["ended_at"] - row["started_at"]).total_seconds() * 1000))
        )
        validated = _validated_session_analytics(connection, owner, sid)
        metrics: list[AllowlistedMetric] = []
        behavior_counts: list[AllowlistedBehaviorCount] = []
        coverage: float | None = None
        incident_count: int | None = None
        limitations: list[str] = []

        if validated is not None:
            method_version = validated["provenance"]["methodVersion"]
            for metric_entry in validated.get("metrics") or []:
                code = metric_entry["code"]
                value = metric_entry["value"]
                metrics.append(AllowlistedMetric(
                    code=code,
                    value=value,
                    unit=metric_entry["unit"],
                    method=_metric_method(code, method_version),
                    denominator=metric_entry.get("denominator"),
                ))
                if code == "coverage":
                    coverage = float(value)
                elif code == "incidents":
                    incident_count = int(value)
            breakdown = (validated.get("behaviorAnalysis") or {}).get("breakdown") or []
            for entry in breakdown:
                if entry.get("count") is not None:
                    behavior_counts.append(AllowlistedBehaviorCount(
                        behavior=entry["behavior"],
                        count=int(entry["count"]),
                        durationMs=entry.get("durationMs"),
                    ))
            limitations = [str(item) for item in (validated.get("limitations") or [])]

        events = _allowlisted_events(connection, owner, sid, row["device_id"])
        sessions_ctx.append(AllowlistedSession(
            sessionId=str(sid),
            startedAt=timestamp(row["started_at"]),
            endedAt=timestamp(row["ended_at"]),
            durationMs=duration_ms,
            coverage=coverage,
            incidentCount=incident_count,
            behaviorCounts=behavior_counts,
            validatedMetrics=metrics,
            events=events,
            limitations=limitations,
        ))

    context = AllowlistedContext(sessions=sessions_ctx)
    return context.model_dump(by_alias=True, exclude_none=True), used_ids


def _verify_chat_authority(
    connection: Connection,
    owner: UUID,
    provider: ChatProvider,
    adapter: ChatProviderAdapter,
    *,
    local_fixture: bool,
):
    status = effective_provider_status(connection, provider, adapter, local_fixture=local_fixture)
    if not status.qualified:
        raise ChatProblem(409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet")
    if not status.available:
        raise ChatProblem(503, "provider_unavailable", "Provider is temporarily unavailable")
    if not has_approved_disclosure(status):
        raise ChatProblem(409, "disclosure_unavailable", "Current provider disclosure is unavailable")

    row = connection.execute(text("""
        SELECT connection_status, encrypted_credentials, credential_generation,
               consent_decision, accepted_disclosure_version
        FROM rafiq_fixture.chat_connections
        WHERE driver_id = :owner AND provider = :provider
    """), {"owner": owner, "provider": provider}).mappings().one_or_none()
    if row is None or row["connection_status"] == "disconnected":
        raise ChatProblem(409, "connection_required", "Connect this chat provider before starting temporary chat")
    if row["connection_status"] == "expired":
        raise ChatProblem(409, "provider_connection_expired", "Reconnect this chat provider to continue")
    if row["consent_decision"] == "revoked":
        raise ChatProblem(409, "consent_revoked", "Driving-data sharing is turned off for this provider")
    if row["consent_decision"] != "granted":
        raise ChatProblem(409, "consent_required", "Allow driving-data sharing before starting temporary chat")
    if row["accepted_disclosure_version"] != status.disclosure_version:
        raise ChatProblem(
            409,
            "disclosure_version_changed",
            "The provider disclosure changed. Review the current terms before sending messages.",
        )
    if row["encrypted_credentials"] is None:
        raise ChatProblem(409, "provider_connection_expired", "Reconnect this chat provider to continue")
    return status, row


def prepare_chat_turn(
    connection: Connection,
    owner: UUID,
    raw_provider: str,
    send: ChatSend,
    adapter: ChatProviderAdapter,
    store: VolatileChatStore,
    *,
    local_fixture: bool,
    credential_key: bytes,
) -> PreparedTurn:
    provider = parse_provider(raw_provider)
    _, row = _verify_chat_authority(connection, owner, provider, adapter, local_fixture=local_fixture)
    scope = ConversationScope(
        owner_id=owner,
        provider=provider,
        conversation_id=send.conversationId,
        credential_version=int(row["credential_generation"]),
        consent_version=str(row["accepted_disclosure_version"]),
    )
    try:
        credentials = decrypt_credentials(
            credential_key, owner, provider, scope.credential_version, bytes(row["encrypted_credentials"])
        )
    except InvalidTag:
        raise ChatProblem(409, "provider_connection_expired", "Reconnect this chat provider to continue") from None

    history, epoch = store.begin_turn(scope)
    driving_context, scope_ids = assemble_driving_context(connection, owner, send.sessionIds)
    return PreparedTurn(
        scope=scope,
        credentials=credentials,
        epoch=epoch,
        history=history,
        driving_context=driving_context,
        scope_ids=scope_ids,
    )


def dispatch_to_provider(
    adapter: ChatProviderAdapter,
    prepared: PreparedTurn,
    send: ChatSend,
) -> str:
    try:
        reply_text = adapter.send_message(
            provider=prepared.scope.provider,
            credentials=prepared.credentials,
            conversation_id=str(send.conversationId),
            message=send.message,
            history=prepared.history,
            driving_context=prepared.driving_context,
        )
    except ProviderNotQualified:
        raise ChatProblem(409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet") from None
    except ProviderUnavailable:
        raise ChatProblem(503, "provider_unavailable", "Provider is temporarily unavailable") from None
    except ProviderLinkExpired:
        raise ChatProblem(409, "provider_connection_expired", "Reconnect this chat provider to continue") from None
    except ProviderAllowanceExhausted as error:
        headers = (
            {"Retry-After": str(max(0, int(error.retry_after_seconds)))}
            if error.retry_after_seconds is not None
            else None
        )
        raise ChatProblem(
            429,
            "provider_allowance_exhausted",
            "Chat allowance reached for this provider",
            headers=headers,
        ) from None
    except (ProviderTimeout, TimeoutError):
        raise ChatProblem(504, "dependency_timeout", "Provider request timed out") from None
    except (ProviderDependencyError, ChatProviderError, Exception):
        raise ChatProblem(502, "dependency_error", "Provider request failed") from None

    trimmed = reply_text.strip()
    if not trimmed:
        raise ChatProblem(502, "dependency_error", "Provider request failed")
    return trimmed[:24000]


def finalize_chat_turn(
    connection: Connection,
    owner: UUID,
    prepared: PreparedTurn,
    send: ChatSend,
    reply_text: str,
    adapter: ChatProviderAdapter,
    store: VolatileChatStore,
    *,
    local_fixture: bool,
) -> ChatReply:
    status, row = _verify_chat_authority(
        connection, owner, prepared.scope.provider, adapter, local_fixture=local_fixture
    )
    if (
        int(row["credential_generation"]) != prepared.scope.credential_version
        or row["accepted_disclosure_version"] != prepared.scope.consent_version
        or status.disclosure_version != prepared.scope.consent_version
    ):
        raise ChatProblem(409, "conversation_invalidated", "This temporary chat is no longer active")

    if prepared.scope_ids:
        still_eligible = connection.execute(text(f"""
            SELECT count(*)
            FROM rafiq_fixture.sessions AS s
            WHERE s.driver_id = :owner
              AND s.id = ANY(:ids)
              AND s.state = 'ended'
              AND {session_eligibility("s")}
        """), {"owner": owner, "ids": prepared.scope_ids}).scalar_one()
        if still_eligible != len(prepared.scope_ids):
            raise ChatProblem(404, "resource_unavailable", "Session unavailable")

    committed = store.commit_turn(
        prepared.scope,
        expected_epoch=prepared.epoch,
        user_message=send.message,
        assistant_reply=reply_text,
    )
    if not committed:
        raise ChatProblem(409, "conversation_invalidated", "This temporary chat is no longer active")

    generated_at = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    return ChatReply(
        conversationId=send.conversationId,
        reply=reply_text,
        scope=prepared.scope_ids,
        generatedAt=generated_at,
    )
