"""M08 optional chat connection persistence, encrypted credentials, and single-use link state."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256
import hmac
import json
import os
import re
from secrets import token_urlsafe
from typing import Literal
from uuid import UUID

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection

from fixture.chat_adapters import (
    PROVIDERS,
    ChatProvider,
    ChatProviderAdapter,
    ChatProviderError,
    ProviderInvalidCode,
    ProviderLinkCancelled,
    ProviderLinkExpired,
    ProviderNotQualified,
    ProviderRuntimeStatus,
    ProviderSubscriptionIneligible,
    ProviderUnavailable,
)

LINK_STATE_TTL = timedelta(minutes=10)
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")


class ChatProblem(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        title: str,
        *,
        committed_outcome: bool = False,
        headers: dict[str, str] | None = None,
    ):
        self.status = status
        self.code = code
        self.title = title
        self.committed_outcome = committed_outcome
        self.headers = headers


class ChatConnection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: ChatProvider
    qualification: Literal["qualified", "notQualified"]
    connection: Literal["connected", "disconnected", "expired", "unavailable"]
    consent: Literal["required", "granted", "revoked"]
    disclosureVersion: str | None
    disclosure: str | None


class ChatConnections(BaseModel):
    model_config = ConfigDict(extra="forbid")
    providers: list[ChatConnection] = Field(max_length=1)


class LinkStart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    authorizationUrl: str
    expiresAt: str


@dataclass(frozen=True)
class DisconnectResult:
    provider: ChatProvider
    should_disconnect: bool
    credentials: dict[str, str] | None = None


class ChatLinkCompletion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    state: str = Field(min_length=1, max_length=128)
    code: str = Field(min_length=1, max_length=1024)

    @field_validator("state", "code")
    @classmethod
    def valid_token(cls, value: str) -> str:
        if not value or value != value.strip() or CONTROL_CHARS.search(value):
            raise ValueError("Invalid token")
        return value


class ChatConsentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["grant", "revoke"]
    disclosureVersion: str = Field(min_length=1, max_length=64)

    @field_validator("disclosureVersion")
    @classmethod
    def valid_disclosure_version(cls, value: str) -> str:
        if not value or value != value.strip() or CONTROL_CHARS.search(value):
            raise ValueError("Invalid disclosure version")
        return value


def derive_credential_key(secret: str) -> bytes:
    return hmac.digest(secret.encode("utf-8"), b"rafiq/chat/credentials/v1", sha256)


def _credential_aad(driver_id: UUID, provider: str, generation: int) -> bytes:
    return f"rafiq:chat:credentials:{driver_id}:{provider}:{generation}".encode("utf-8")


def encrypt_credentials(key: bytes, driver_id: UUID, provider: str, generation: int, payload: dict[str, str]) -> bytes:
    nonce = os.urandom(12)
    plaintext = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return nonce + AESGCM(key).encrypt(nonce, plaintext, _credential_aad(driver_id, provider, generation))


def decrypt_credentials(key: bytes, driver_id: UUID, provider: str, generation: int, blob: bytes) -> dict[str, str]:
    plaintext = AESGCM(key).decrypt(blob[:12], blob[12:], _credential_aad(driver_id, provider, generation))
    return json.loads(plaintext.decode("utf-8"))


def external_account_digest(key: bytes, provider: str, external_account_id: str) -> str:
    return hmac.digest(key, f"rafiq:chat:account:{provider}:{external_account_id}".encode("utf-8"), sha256).hex()


def state_digest(state: str) -> str:
    return sha256(state.encode("utf-8")).hexdigest()


def parse_provider(value: str) -> ChatProvider:
    if value not in PROVIDERS:
        raise ChatProblem(404, "resource_unavailable", "Chat provider unavailable")
    return value


def effective_provider_status(
    connection: Connection, provider: ChatProvider, adapter: ChatProviderAdapter, *, local_fixture: bool
) -> ProviderRuntimeStatus:
    if not local_fixture and adapter.is_synthetic:
        raise ChatProblem(503, "provider_unavailable", "Chat providers are temporarily unavailable")
    row = connection.execute(text("""
        SELECT qualification, adapter_kind, disclosure_version, disclosure
        FROM rafiq_fixture.chat_provider_qualification
        WHERE provider = :provider
    """), {"provider": provider}).mappings().one_or_none()
    if row is None or row["qualification"] != "qualified":
        adapter_status = adapter.status(provider)
        if local_fixture and adapter.is_synthetic and adapter_status.qualified:
            return adapter_status
        return ProviderRuntimeStatus(qualified=False, available=False)
    adapter_kind = row["adapter_kind"]
    if not local_fixture and adapter_kind == "local_test":
        return ProviderRuntimeStatus(qualified=False, available=False)
    adapter_status = adapter.status(provider)
    if adapter_kind != adapter.adapter_kind:
        return ProviderRuntimeStatus(qualified=False, available=False)
    if not adapter_status.qualified and not local_fixture:
        return ProviderRuntimeStatus(qualified=False, available=False)
    disclosure_version = row["disclosure_version"] or adapter_status.disclosure_version
    disclosure = row["disclosure"] or adapter_status.disclosure
    return ProviderRuntimeStatus(
        qualified=True,
        available=adapter_status.available,
        disclosure_version=disclosure_version,
        disclosure=disclosure,
    )


def has_approved_disclosure(status: ProviderRuntimeStatus) -> bool:
    return bool(
        status.disclosure_version
        and status.disclosure_version.strip()
        and status.disclosure
        and status.disclosure.strip()
    )


def _project_connection(provider: ChatProvider, row, status: ProviderRuntimeStatus) -> ChatConnection:
    if not status.qualified:
        return ChatConnection(
            provider=provider,
            qualification="notQualified",
            connection="unavailable",
            consent="required",
            disclosureVersion=None,
            disclosure=None,
        )
    has_disclosure = has_approved_disclosure(status)
    if not status.available:
        conn_state: Literal["connected", "disconnected", "expired", "unavailable"] = "unavailable"
    elif row is None:
        conn_state = "disconnected"
    else:
        conn_state = row["connection_status"]

    if row is None or conn_state == "disconnected" or row["connection_status"] == "disconnected":
        consent: Literal["required", "granted", "revoked"] = "required"
    elif row["consent_decision"] == "revoked":
        consent = "revoked"
    elif (
        row["consent_decision"] == "granted"
        and has_disclosure
        and row["accepted_disclosure_version"] == status.disclosure_version
    ):
        consent = "granted"
    else:
        consent = "required"

    return ChatConnection(
        provider=provider,
        qualification="qualified",
        connection=conn_state,
        consent=consent,
        disclosureVersion=status.disclosure_version if has_disclosure else None,
        disclosure=status.disclosure if has_disclosure else None,
    )


def list_chat_connections(
    connection: Connection, owner: UUID, adapter: ChatProviderAdapter, *, local_fixture: bool
) -> ChatConnections:
    rows = {
        row["provider"]: row
        for row in connection.execute(text("""
            SELECT provider, connection_status, consent_decision, accepted_disclosure_version
            FROM rafiq_fixture.chat_connections
            WHERE driver_id = :owner
        """), {"owner": owner}).mappings().all()
    }
    providers = [
        _project_connection(
            provider,
            rows.get(provider),
            effective_provider_status(connection, provider, adapter, local_fixture=local_fixture),
        )
        for provider in PROVIDERS
    ]
    return ChatConnections(providers=providers)


def start_chat_link(
    connection: Connection,
    owner: UUID,
    session_id: str,
    raw_provider: str,
    adapter: ChatProviderAdapter,
    *,
    local_fixture: bool,
    web_origin: str,
) -> LinkStart:
    provider = parse_provider(raw_provider)
    status = effective_provider_status(connection, provider, adapter, local_fixture=local_fixture)
    if not status.qualified:
        raise ChatProblem(409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet")
    if not status.available:
        raise ChatProblem(503, "provider_unavailable", "Provider is temporarily unavailable")

    state = token_urlsafe(32)
    expires_at = datetime.now(UTC) + LINK_STATE_TTL
    connection.execute(text("""
        INSERT INTO rafiq_fixture.chat_link_states
            (state_digest, driver_id, provider, clerk_session_id, expires_at)
        VALUES (:digest, :owner, :provider, :session_id, :expires_at)
    """), {
        "digest": state_digest(state),
        "owner": owner,
        "provider": provider,
        "session_id": session_id,
        "expires_at": expires_at,
    })
    callback_url = f"{web_origin.rstrip('/')}/account/chat-connection"
    try:
        auth_url = adapter.authorization_url(provider=provider, state=state, callback_url=callback_url)
    except ProviderNotQualified:
        raise ChatProblem(409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet") from None
    except (ProviderUnavailable, ChatProviderError):
        raise ChatProblem(503, "provider_unavailable", "Provider is temporarily unavailable") from None
    return LinkStart(authorizationUrl=auth_url, expiresAt=expires_at.isoformat())


def complete_chat_link(
    connection: Connection,
    owner: UUID,
    session_id: str,
    raw_provider: str,
    completion: ChatLinkCompletion,
    adapter: ChatProviderAdapter,
    *,
    local_fixture: bool,
    credential_key: bytes,
) -> ChatConnection:
    provider = parse_provider(raw_provider)
    status = effective_provider_status(connection, provider, adapter, local_fixture=local_fixture)
    if not status.qualified:
        raise ChatProblem(409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet")

    digest = state_digest(completion.state)
    consumed = connection.execute(text("""
        UPDATE rafiq_fixture.chat_link_states
        SET consumed_at = clock_timestamp()
        WHERE state_digest = :digest
          AND driver_id = :owner
          AND provider = :provider
          AND clerk_session_id = :session_id
          AND consumed_at IS NULL
          AND expires_at > clock_timestamp()
        RETURNING state_digest
    """), {
        "digest": digest,
        "owner": owner,
        "provider": provider,
        "session_id": session_id,
    }).scalar_one_or_none()

    if consumed is None:
        existing_state = connection.execute(text("""
            SELECT consumed_at, expires_at <= clock_timestamp() AS expired
            FROM rafiq_fixture.chat_link_states
            WHERE state_digest = :digest
              AND driver_id = :owner
              AND provider = :provider
              AND clerk_session_id = :session_id
        """), {
            "digest": digest,
            "owner": owner,
            "provider": provider,
            "session_id": session_id,
        }).mappings().one_or_none()
        if existing_state is not None and existing_state["consumed_at"] is not None:
            raise ChatProblem(409, "link_state_replayed", "This connection attempt was already used")
        if existing_state is not None and existing_state["expired"]:
            raise ChatProblem(409, "link_state_expired", "This connection attempt expired")
        raise ChatProblem(400, "link_state_invalid", "Couldn't verify this connection attempt")

    try:
        exchange = adapter.exchange_code(provider=provider, code=completion.code)
    except ProviderNotQualified:
        raise ChatProblem(
            409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet", committed_outcome=True
        ) from None
    except ProviderLinkCancelled:
        raise ChatProblem(409, "link_cancelled", "Connection canceled", committed_outcome=True) from None
    except ProviderLinkExpired:
        raise ChatProblem(409, "link_state_expired", "This connection attempt expired", committed_outcome=True) from None
    except ProviderSubscriptionIneligible:
        raise ChatProblem(
            422, "subscription_ineligible", "This subscription isn't eligible for RAFIQ chat", committed_outcome=True
        ) from None
    except ProviderInvalidCode:
        raise ChatProblem(
            400, "link_code_invalid", "Couldn't verify this connection attempt", committed_outcome=True
        ) from None
    except (ProviderUnavailable, ChatProviderError):
        raise ChatProblem(
            503, "provider_unavailable", "Provider is temporarily unavailable", committed_outcome=True
        ) from None

    existing = connection.execute(text("""
        SELECT id, connection_status, external_account_digest, credential_generation,
               consent_decision, accepted_disclosure_version, consented_at
        FROM rafiq_fixture.chat_connections
        WHERE driver_id = :owner AND provider = :provider
        FOR UPDATE
    """), {"owner": owner, "provider": provider}).mappings().one_or_none()

    next_generation = (existing["credential_generation"] + 1) if existing is not None else 1
    next_digest = external_account_digest(credential_key, provider, exchange.external_account_id)
    encrypted = encrypt_credentials(credential_key, owner, provider, next_generation, exchange.credentials)

    same_account_valid_grant = (
        existing is not None
        and existing["connection_status"] in ("connected", "expired")
        and existing["external_account_digest"] == next_digest
        and existing["consent_decision"] == "granted"
        and bool(status.disclosure_version and status.disclosure)
        and existing["accepted_disclosure_version"] == status.disclosure_version
    )
    if same_account_valid_grant:
        consent_decision = "granted"
        accepted_version = existing["accepted_disclosure_version"]
        consented_at = existing["consented_at"]
    else:
        consent_decision = "required"
        accepted_version = None
        consented_at = None

    saved = connection.execute(text("""
        INSERT INTO rafiq_fixture.chat_connections (
            driver_id, provider, connection_status, external_account_digest,
            encrypted_credentials, credential_generation,
            consent_decision, accepted_disclosure_version,
            linked_at, consented_at, revoked_at, disconnected_at, updated_at
        ) VALUES (
            :owner, :provider, 'connected', :account_digest,
            :encrypted, :generation,
            :consent, :accepted_version,
            clock_timestamp(), :consented_at, NULL, NULL, clock_timestamp()
        )
        ON CONFLICT (driver_id, provider) DO UPDATE SET
            connection_status = 'connected',
            external_account_digest = excluded.external_account_digest,
            encrypted_credentials = excluded.encrypted_credentials,
            credential_generation = excluded.credential_generation,
            consent_decision = excluded.consent_decision,
            accepted_disclosure_version = excluded.accepted_disclosure_version,
            linked_at = clock_timestamp(),
            consented_at = excluded.consented_at,
            revoked_at = NULL,
            disconnected_at = NULL,
            updated_at = clock_timestamp()
        RETURNING provider, connection_status, consent_decision, accepted_disclosure_version
    """), {
        "owner": owner,
        "provider": provider,
        "account_digest": next_digest,
        "encrypted": encrypted,
        "generation": next_generation,
        "consent": consent_decision,
        "accepted_version": accepted_version,
        "consented_at": consented_at,
    }).mappings().one()

    return _project_connection(provider, saved, status)


def put_chat_consent(
    connection: Connection,
    owner: UUID,
    raw_provider: str,
    consent: ChatConsentInput,
    adapter: ChatProviderAdapter,
    *,
    local_fixture: bool,
) -> ChatConnection:
    provider = parse_provider(raw_provider)
    status = effective_provider_status(connection, provider, adapter, local_fixture=local_fixture)
    existing = connection.execute(text("""
        SELECT id, connection_status, consent_decision, accepted_disclosure_version
        FROM rafiq_fixture.chat_connections
        WHERE driver_id = :owner AND provider = :provider
        FOR UPDATE
    """), {"owner": owner, "provider": provider}).mappings().one_or_none()

    if consent.decision == "grant":
        if not status.qualified:
            raise ChatProblem(409, "provider_not_qualified", "This chat provider isn't available in RAFIQ yet")
        if not status.available:
            raise ChatProblem(503, "provider_unavailable", "Provider is temporarily unavailable")
        if not has_approved_disclosure(status):
            raise ChatProblem(409, "disclosure_unavailable", "Current provider disclosure is unavailable")
        if existing is None or existing["connection_status"] == "disconnected":
            raise ChatProblem(409, "connection_required", "Connect this chat provider before allowing sharing")
        if existing["connection_status"] == "expired":
            raise ChatProblem(409, "connection_expired", "Reconnect this chat provider before allowing sharing")
        if consent.disclosureVersion != status.disclosure_version:
            raise ChatProblem(
                409,
                "disclosure_version_changed",
                "The provider disclosure changed. Review the current terms before allowing sharing.",
            )
        updated = connection.execute(text("""
            UPDATE rafiq_fixture.chat_connections
            SET consent_decision = 'granted',
                accepted_disclosure_version = :version,
                consented_at = clock_timestamp(),
                revoked_at = NULL,
                updated_at = clock_timestamp()
            WHERE id = :id
            RETURNING provider, connection_status, consent_decision, accepted_disclosure_version
        """), {"id": existing["id"], "version": status.disclosure_version}).mappings().one()
        return _project_connection(provider, updated, status)

    if existing is None or existing["connection_status"] == "disconnected":
        raise ChatProblem(409, "connection_required", "This chat provider is not connected")
    updated = connection.execute(text("""
        UPDATE rafiq_fixture.chat_connections
        SET consent_decision = 'revoked',
            accepted_disclosure_version = NULL,
            consented_at = NULL,
            revoked_at = clock_timestamp(),
            updated_at = clock_timestamp()
        WHERE id = :id
        RETURNING provider, connection_status, consent_decision, accepted_disclosure_version
    """), {"id": existing["id"]}).mappings().one()
    return _project_connection(provider, updated, status)


def disconnect_chat_local(
    connection: Connection,
    owner: UUID,
    raw_provider: str,
    adapter: ChatProviderAdapter,
    *,
    local_fixture: bool,
    credential_key: bytes,
) -> DisconnectResult:
    provider = parse_provider(raw_provider)
    status = effective_provider_status(connection, provider, adapter, local_fixture=local_fixture)
    existing = connection.execute(text("""
        SELECT id, connection_status, encrypted_credentials, credential_generation
        FROM rafiq_fixture.chat_connections
        WHERE driver_id = :owner AND provider = :provider
        FOR UPDATE
    """), {"owner": owner, "provider": provider}).mappings().one_or_none()

    connection.execute(text("""
        UPDATE rafiq_fixture.chat_link_states
        SET consumed_at = clock_timestamp()
        WHERE driver_id = :owner AND provider = :provider AND consumed_at IS NULL
    """), {"owner": owner, "provider": provider})

    if existing is None:
        return DisconnectResult(provider=provider, should_disconnect=False)

    credentials: dict[str, str] | None = None
    if existing["encrypted_credentials"] is not None:
        try:
            credentials = decrypt_credentials(
                credential_key, owner, provider, existing["credential_generation"], bytes(existing["encrypted_credentials"])
            )
        except Exception:
            credentials = None

    should_disconnect = status.qualified and existing["connection_status"] != "disconnected" and credentials is not None
    connection.execute(text("""
        UPDATE rafiq_fixture.chat_connections
        SET connection_status = 'disconnected',
            external_account_digest = NULL,
            encrypted_credentials = NULL,
            consent_decision = 'revoked',
            accepted_disclosure_version = NULL,
            consented_at = NULL,
            revoked_at = COALESCE(revoked_at, clock_timestamp()),
            disconnected_at = clock_timestamp(),
            updated_at = clock_timestamp()
        WHERE id = :id
    """), {"id": existing["id"]})
    return DisconnectResult(provider=provider, should_disconnect=should_disconnect, credentials=credentials)


def expire_chat_connection(
    connection: Connection,
    owner: UUID,
    provider: ChatProvider,
    credential_generation: int,
) -> None:
    """Persist provider-reported link expiry without clobbering a newer reconnect generation."""
    connection.execute(text("""
        UPDATE rafiq_fixture.chat_connections
        SET connection_status = 'expired',
            encrypted_credentials = NULL,
            updated_at = clock_timestamp()
        WHERE driver_id = :owner
          AND provider = :provider
          AND credential_generation = :generation
          AND connection_status <> 'disconnected'
    """), {"owner": owner, "provider": provider, "generation": credential_generation})


def clear_owner_chat_records(connection: Connection, owner: UUID) -> None:
    """Delete persisted optional-chat connections and pending link states for an owner."""
    connection.execute(
        text("DELETE FROM rafiq_fixture.chat_link_states WHERE driver_id = :owner"),
        {"owner": owner},
    )
    connection.execute(
        text("DELETE FROM rafiq_fixture.chat_connections WHERE driver_id = :owner"),
        {"owner": owner},
    )
