"""M08 optional chat provider adapter interface and isolated local test adapter."""

from collections.abc import Callable
import copy
from dataclasses import dataclass, field
from typing import Literal, Protocol
from urllib.parse import urlencode

ChatProvider = Literal["chatgpt", "claude"]
PROVIDERS: tuple[ChatProvider, ...] = ("chatgpt", "claude")

DEFAULT_TEST_DISCLOSURE_VERSION = "chat-disclosure-1"
DEFAULT_TEST_DISCLOSURE = (
    "Your messages and relevant approved driving summaries are sent to the connected provider "
    "for temporary chat responses. Raw camera media, clips, contacts, precise location, and "
    "finished reports are excluded."
)


class ChatProviderError(Exception):
    pass


class ProviderNotQualified(ChatProviderError):
    pass


class ProviderUnavailable(ChatProviderError):
    pass


class ProviderLinkCancelled(ChatProviderError):
    pass


class ProviderLinkExpired(ChatProviderError):
    pass


class ProviderSubscriptionIneligible(ChatProviderError):
    pass


class ProviderInvalidCode(ChatProviderError):
    pass


class ProviderAllowanceExhausted(ChatProviderError):
    def __init__(self, provider: str, retry_after_seconds: int | None = None):
        super().__init__(provider)
        self.retry_after_seconds = retry_after_seconds


class ProviderTimeout(ChatProviderError):
    pass


class ProviderDependencyError(ChatProviderError):
    pass


@dataclass(frozen=True)
class ProviderRuntimeStatus:
    qualified: bool
    available: bool
    disclosure_version: str | None = None
    disclosure: str | None = None


@dataclass(frozen=True)
class LinkExchange:
    external_account_id: str
    credentials: dict[str, str] = field(repr=False)


class ChatProviderAdapter(Protocol):
    adapter_kind: str
    is_synthetic: bool

    def status(self, provider: ChatProvider) -> ProviderRuntimeStatus: ...

    def authorization_url(self, *, provider: ChatProvider, state: str, callback_url: str) -> str: ...

    def exchange_code(self, *, provider: ChatProvider, code: str) -> LinkExchange: ...

    def disconnect(self, *, provider: ChatProvider, credentials: dict[str, str] | None = None) -> None: ...

    def send_message(
        self,
        *,
        provider: ChatProvider,
        credentials: dict[str, str],
        conversation_id: str,
        message: str,
        history: list[dict[str, str]],
        driving_context: dict[str, object],
    ) -> str: ...


class HostedDisabledChatAdapter:
    """Default hosted adapter until an official provider qualification passes."""

    adapter_kind = "none"
    is_synthetic = False

    def status(self, provider: ChatProvider) -> ProviderRuntimeStatus:
        return ProviderRuntimeStatus(qualified=False, available=False)

    def authorization_url(self, *, provider: ChatProvider, state: str, callback_url: str) -> str:
        raise ProviderNotQualified(provider)

    def exchange_code(self, *, provider: ChatProvider, code: str) -> LinkExchange:
        raise ProviderNotQualified(provider)

    def disconnect(self, *, provider: ChatProvider, credentials: dict[str, str] | None = None) -> None:
        return None

    def send_message(
        self,
        *,
        provider: ChatProvider,
        credentials: dict[str, str],
        conversation_id: str,
        message: str,
        history: list[dict[str, str]],
        driving_context: dict[str, object],
    ) -> str:
        raise ProviderNotQualified(provider)


def _format_local_test_reply(
    *,
    message: str,
    history: list[dict[str, str]],
    driving_context: dict[str, object],
) -> str:
    lower = message.lower()
    if "report" in lower and any(verb in lower for verb in ("write", "create", "author", "generate", "submit")):
        return (
            "In-app chat cannot start or submit reports. "
            "Use Report setup in Connections to authorize an external MCP client to author reports, "
            "and review or export finished reports in RAFIQ."
        )

    sessions = driving_context.get("sessions")
    if not isinstance(sessions, list) or not sessions:
        return (
            "No eligible completed driving sessions with usable data are currently available in your scope. "
            "Complete a monitored session before asking session-specific questions."
        )

    latest = sessions[0]
    metrics = latest.get("validatedMetrics") if isinstance(latest, dict) else None
    metric_by_code = {
        m["code"]: m for m in metrics if isinstance(m, dict) and isinstance(m.get("code"), str)
    } if isinstance(metrics, list) else {}

    follow_up_note = ""
    if history:
        prior_user = next((turn.get("content", "") for turn in reversed(history) if turn.get("role") == "user"), "")
        if prior_user:
            follow_up_note = f"Following up on your earlier question ({len(history)} prior messages in this chat): "

    if "30 days" in lower or "changed" in lower or "trend" in lower:
        parts = [f"{follow_up_note}Across {len(sessions)} eligible completed session(s):"]
        for entry in sessions:
            if not isinstance(entry, dict):
                continue
            sid = entry.get("sessionId", "session")
            started = entry.get("startedAt", "")
            duration_s = round((entry.get("durationMs") or 0) / 1000)
            incidents = entry.get("incidentCount")
            cov = entry.get("coverage")
            cov_text = f"{round(cov * 100)}% usable coverage" if isinstance(cov, (int, float)) else "coverage unavailable"
            inc_text = f"{incidents} incident(s)" if isinstance(incidents, int) else "incidents unavailable"
            parts.append(f"- {sid} ({started}, {duration_s} s, {inc_text}, {cov_text})")
        rate = metric_by_code.get("incidentsPerHour")
        if rate:
            parts.append(
                f"Latest validated rate: {rate['value']:.2f} {rate['unit']} (method: {rate['method']})."
            )
        return "\n".join(parts)[:24000]

    lines = [f"{follow_up_note}Most recent eligible session {latest.get('sessionId', '')}:"]
    duration_ms = latest.get("durationMs")
    if isinstance(duration_ms, int):
        lines.append(f"- Monitored duration: {duration_ms / 1000:.1f} s (unit: ms, total: {duration_ms} ms).")
    cov = latest.get("coverage")
    if isinstance(cov, (int, float)):
        lines.append(f"- Observation coverage: {cov * 100:.1f}% ({cov:.3f} ratio).")
    inc = latest.get("incidentCount")
    if isinstance(inc, int):
        lines.append(f"- Recorded incidents: {inc} count.")
    rate = metric_by_code.get("incidentsPerHour")
    if rate:
        lines.append(f"- Incident rate: {rate['value']:.2f} {rate['unit']} (method: {rate['method']}).")
    events = latest.get("events")
    if isinstance(events, list) and events:
        lines.append(f"- Recorded event metadata items: {len(events)} (first: {events[0].get('class')} at {events[0].get('relativeStartMs')} ms).")
    if not metrics:
        lines.append("- Validated statistical metrics are not ready for this session yet.")
    return "\n".join(lines)[:24000]


@dataclass
class LocalTestChatAdapter:
    """Isolated deterministic test adapter strictly confined to local/CI verification."""

    qualified_providers: set[ChatProvider] = field(default_factory=set)
    outage_providers: set[ChatProvider] = field(default_factory=set)
    allowance_exhausted_providers: dict[ChatProvider, int | None] = field(default_factory=dict)
    timeout_providers: set[ChatProvider] = field(default_factory=set)
    dependency_error_providers: set[ChatProvider] = field(default_factory=set)
    disclosure_version: str = DEFAULT_TEST_DISCLOSURE_VERSION
    disclosure: str = DEFAULT_TEST_DISCLOSURE
    authorize_origin: str | None = None
    disconnect_calls: list[tuple[ChatProvider, dict[str, str] | None]] = field(default_factory=list, repr=False)
    sent_payloads: list[dict[str, object]] = field(default_factory=list, repr=False)
    on_send: Callable[[dict[str, object]], str | None] | None = field(default=None, repr=False)
    adapter_kind: str = "local_test"
    is_synthetic: bool = True

    def status(self, provider: ChatProvider) -> ProviderRuntimeStatus:
        if provider not in self.qualified_providers:
            return ProviderRuntimeStatus(qualified=False, available=False)
        return ProviderRuntimeStatus(
            qualified=True,
            available=provider not in self.outage_providers,
            disclosure_version=self.disclosure_version,
            disclosure=self.disclosure,
        )

    def authorization_url(self, *, provider: ChatProvider, state: str, callback_url: str) -> str:
        if provider not in self.qualified_providers:
            raise ProviderNotQualified(provider)
        if provider in self.outage_providers:
            raise ProviderUnavailable(provider)
        if self.authorize_origin:
            query = urlencode({"provider": provider, "state": state, "redirect_uri": callback_url})
            return f"{self.authorize_origin.rstrip('/')}/authorize?{query}"
        query = urlencode({"provider": provider, "state": state, "code": "local_test_primary_ok"})
        return f"{callback_url}?{query}"

    def exchange_code(self, *, provider: ChatProvider, code: str) -> LinkExchange:
        if provider not in self.qualified_providers:
            raise ProviderNotQualified(provider)
        if provider in self.outage_providers or code == "local_test_outage":
            raise ProviderUnavailable(provider)
        if code == "local_test_cancelled":
            raise ProviderLinkCancelled(provider)
        if code == "local_test_expired":
            raise ProviderLinkExpired(provider)
        if code == "local_test_ineligible":
            raise ProviderSubscriptionIneligible(provider)
        if code == "local_test_secondary_ok":
            return LinkExchange(
                external_account_id="acct_local_test_secondary",
                credentials={"token": f"local-test-{provider}-secondary", "kind": "local_test"},
            )
        if code == "local_test_primary_ok" or code.startswith("code_fixture_"):
            return LinkExchange(
                external_account_id="acct_local_test_primary",
                credentials={"token": f"local-test-{provider}-primary", "kind": "local_test"},
            )
        raise ProviderInvalidCode(provider)

    def disconnect(self, *, provider: ChatProvider, credentials: dict[str, str] | None = None) -> None:
        if provider in self.outage_providers:
            raise ProviderUnavailable(provider)
        if provider not in self.qualified_providers:
            raise ProviderNotQualified(provider)
        self.disconnect_calls.append((provider, credentials))

    def send_message(
        self,
        *,
        provider: ChatProvider,
        credentials: dict[str, str],
        conversation_id: str,
        message: str,
        history: list[dict[str, str]],
        driving_context: dict[str, object],
    ) -> str:
        if provider not in self.qualified_providers:
            raise ProviderNotQualified(provider)
        if provider in self.outage_providers:
            raise ProviderUnavailable(provider)
        if provider in self.allowance_exhausted_providers:
            raise ProviderAllowanceExhausted(provider, self.allowance_exhausted_providers[provider])
        if provider in self.timeout_providers:
            raise ProviderTimeout(provider)
        if provider in self.dependency_error_providers:
            raise ProviderDependencyError(provider)
        if not credentials.get("token"):
            raise ProviderLinkExpired(provider)

        payload: dict[str, object] = {
            "provider": provider,
            "conversationId": conversation_id,
            "message": message,
            "history": copy.deepcopy(history),
            "drivingContext": copy.deepcopy(driving_context),
        }
        self.sent_payloads.append(payload)
        if self.on_send is not None:
            custom = self.on_send(payload)
            if custom is not None:
                return custom[:24000]
        return _format_local_test_reply(message=message, history=history, driving_context=driving_context)


def resolve_chat_adapter(adapter: ChatProviderAdapter | None, *, local_fixture: bool) -> ChatProviderAdapter:
    """Reject synthetic adapters outside local-fixture mode and default hosted to disabled."""
    if not local_fixture:
        if adapter is not None and adapter.is_synthetic:
            raise ValueError("Synthetic chat adapter is disallowed outside local-fixture mode")
        return adapter if adapter is not None else HostedDisabledChatAdapter()
    return adapter if adapter is not None else LocalTestChatAdapter()
