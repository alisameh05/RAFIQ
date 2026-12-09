"""M08 optional chat provider adapter interface and isolated local test adapter."""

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


@dataclass
class LocalTestChatAdapter:
    """Isolated deterministic test adapter strictly confined to local/CI verification."""

    qualified_providers: set[ChatProvider] = field(default_factory=set)
    outage_providers: set[ChatProvider] = field(default_factory=set)
    disclosure_version: str = DEFAULT_TEST_DISCLOSURE_VERSION
    disclosure: str = DEFAULT_TEST_DISCLOSURE
    authorize_origin: str | None = None
    disconnect_calls: list[tuple[ChatProvider, dict[str, str] | None]] = field(default_factory=list, repr=False)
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


def resolve_chat_adapter(adapter: ChatProviderAdapter | None, *, local_fixture: bool) -> ChatProviderAdapter:
    """Reject synthetic adapters outside local-fixture mode and default hosted to disabled."""
    if not local_fixture:
        if adapter is not None and adapter.is_synthetic:
            raise ValueError("Synthetic chat adapter is disallowed outside local-fixture mode")
        return adapter if adapter is not None else HostedDisabledChatAdapter()
    return adapter if adapter is not None else LocalTestChatAdapter()
