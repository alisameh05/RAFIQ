from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography.exceptions import InvalidTag
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, ProgrammingError

from fixture import accounts as accounts_module
from fixture.accounts import AccountSettings, create_account_app
from fixture.chat_adapters import (
    DEFAULT_TEST_DISCLOSURE,
    DEFAULT_TEST_DISCLOSURE_VERSION,
    HostedDisabledChatAdapter,
    LocalTestChatAdapter,
    ProviderRuntimeStatus,
    resolve_chat_adapter,
)
from fixture.chat_connections import decrypt_credentials, derive_credential_key
from fixture.database import engine_for
from test_accounts import ACCOUNT, CONDITIONS, WEB, accounts, published_conditions  # noqa: F401

CHAT = "/api/v1/connections/chat"


@pytest.fixture
def chat_adapter(request):
    if request.node.get_closest_marker("hosted_chat") is not None:
        return None
    return LocalTestChatAdapter(qualified_providers={"chatgpt"})


@pytest.fixture
def chat_drivers(accounts, published_conditions, chat_adapter):
    client, session, engine = accounts
    subject_a, driver_a = session()
    subject_b, driver_b = session()
    for headers in (driver_a, driver_b):
        assert client.put(ACCOUNT + "/controlled-use", headers=headers, json={
            "version": "controlled-use-1", "accepted": True,
        }).status_code == 200
    return client, session, engine, published_conditions, chat_adapter, (subject_a, driver_a), (subject_b, driver_b)


def _extract_state(authorization_url: str) -> str:
    params = parse_qs(urlsplit(authorization_url).query)
    return params["state"][0]


@pytest.mark.parametrize(
    ("mode", "secret"),
    [
        ("hosted-validation", "sk_test_synthetic"),
        ("production", "sk_live_synthetic"),
        (None, "sk_live_synthetic"),
    ],
)
def test_hosted_mode_rejects_synthetic_adapter_and_defaults_providers_unavailable(
    published_conditions, mode, secret
):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode()
    environment = {
        "RAFIQ_WEB_ORIGIN": WEB,
        "CLERK_ISSUER": "https://identity.example",
        "CLERK_JWT_KEY": public,
        "CLERK_SECRET_KEY": secret,
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
    }
    if mode is not None:
        environment["RAFIQ_MODE"] = mode
    settings = AccountSettings.from_environment(environment)
    assert settings.local_fixture is False
    default_adapter = resolve_chat_adapter(None, local_fixture=settings.local_fixture)
    assert isinstance(default_adapter, HostedDisabledChatAdapter)
    assert default_adapter.status("chatgpt") == ProviderRuntimeStatus(qualified=False, available=False)
    assert default_adapter.status("claude") == ProviderRuntimeStatus(qualified=False, available=False)
    engine = engine_for("api")
    try:
        with pytest.raises(ValueError, match="Synthetic chat adapter"):
            create_account_app(settings, engine, chat_adapter=LocalTestChatAdapter(qualified_providers={"chatgpt"}))
    finally:
        engine.dispose()


def test_hosted_from_environment_ignores_local_chat_qualified_flag(monkeypatch, published_conditions):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode()
    engine = engine_for("api")
    monkeypatch.setenv("RAFIQ_MODE", "production")
    monkeypatch.setenv("RAFIQ_WEB_ORIGIN", WEB)
    monkeypatch.setenv("CLERK_ISSUER", "https://identity.example")
    monkeypatch.setenv("CLERK_JWT_KEY", public)
    monkeypatch.setenv("CLERK_SECRET_KEY", "sk_live_synthetic")
    monkeypatch.setenv("RAFIQ_CONTROLLED_USE_VERSION", "controlled-use-1")
    monkeypatch.setenv("RAFIQ_LOCAL_CHAT_QUALIFIED", "chatgpt,claude")
    for var in ("CLERK_INSTANCE_ID", "CLERK_WEBHOOK_SIGNING_SECRET", "RAFIQ_CALLBACK_DATABASE_URL"):
        monkeypatch.delenv(var, raising=False)

    captured: dict[str, object] = {}
    real_create = accounts_module.create_account_app

    def spy_create(settings, app_engine, **kwargs):
        captured["settings"] = settings
        captured["chat_adapter"] = kwargs.get("chat_adapter")
        return real_create(settings, app_engine, **kwargs)

    monkeypatch.setattr(accounts_module, "engine_for", lambda role: engine)
    monkeypatch.setattr(accounts_module, "create_account_app", spy_create)
    try:
        accounts_module.from_environment()
        assert captured["settings"].local_fixture is False
        assert captured["chat_adapter"] is None
    finally:
        engine.dispose()


@pytest.mark.hosted_chat
@pytest.mark.parametrize("accounts", ["hosted-validation", "production", None], indirect=True)
def test_hosted_environment_defaults_to_not_qualified_and_ignores_local_test_db_row(
    accounts, published_conditions
):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers, json={
        "version": "controlled-use-1", "accepted": True,
    }).status_code == 200

    with published_conditions.begin() as conn:
        conn.execute(text("""
            UPDATE rafiq_fixture.chat_provider_qualification
            SET qualification = 'qualified', adapter_kind = 'local_test',
                disclosure_version = 'v1', disclosure = 'Synthetic disclosure'
            WHERE provider = 'chatgpt'
        """))
    try:
        resp = client.get(CHAT, headers=headers)
        assert resp.status_code == 200
        assert resp.headers["cache-control"] == "private, no-store"
        assert resp.headers["x-request-id"]
        assert resp.json() == {
            "providers": [
                {
                    "provider": "chatgpt", "qualification": "notQualified", "connection": "unavailable",
                    "consent": "required", "disclosureVersion": None, "disclosure": None,
                },
                {
                    "provider": "claude", "qualification": "notQualified", "connection": "unavailable",
                    "consent": "required", "disclosureVersion": None, "disclosure": None,
                },
            ]
        }
        assert client.post(f"{CHAT}/chatgpt/link", headers=headers).status_code == 409
        assert client.post(
            f"{CHAT}/chatgpt/link/completion", headers=headers, json={"state": "s", "code": "local_test_primary_ok"}
        ).status_code == 409
        assert client.put(
            f"{CHAT}/chatgpt/consent",
            headers=headers,
            json={"decision": "grant", "disclosureVersion": "v1"},
        ).status_code == 409
        assert client.post(
            f"{CHAT}/chatgpt/messages",
            headers=headers,
            json={"conversationId": "8e3a6200-4d85-4abd-a790-000000000017", "message": "Hello"},
        ).status_code == 409
    finally:
        with published_conditions.begin() as conn:
            conn.execute(text("""
                UPDATE rafiq_fixture.chat_provider_qualification
                SET qualification = 'notQualified', adapter_kind = 'none',
                    disclosure_version = NULL, disclosure = NULL
            """))


def test_chat_connections_require_eligible_session_and_gate_unqualified_provider(chat_drivers):
    client, session, _, _, _, (_, driver_a), _ = chat_drivers
    assert client.get(CHAT).status_code == 401
    assert client.post(f"{CHAT}/chatgpt/link").status_code == 401
    _, unverified = session(verified=False)
    assert client.get(CHAT, headers=unverified).status_code == 403
    _, onboarding = session()
    assert client.get(CHAT, headers=onboarding).status_code == 403

    resp = client.get(CHAT, headers=driver_a)
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "private, no-store"
    assert resp.headers["x-request-id"]
    assert resp.json() == {
        "providers": [
            {
                "provider": "chatgpt",
                "qualification": "qualified",
                "connection": "disconnected",
                "consent": "required",
                "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
                "disclosure": DEFAULT_TEST_DISCLOSURE,
            },
            {
                "provider": "claude",
                "qualification": "notQualified",
                "connection": "unavailable",
                "consent": "required",
                "disclosureVersion": None,
                "disclosure": None,
            },
        ]
    }
    assert client.post(f"{CHAT}/claude/link", headers=driver_a).status_code == 409
    assert client.post(
        f"{CHAT}/claude/link/completion", headers=driver_a, json={"state": "s", "code": "local_test_primary_ok"}
    ).status_code == 409
    assert client.post(f"{CHAT}/other/link", headers=driver_a).status_code == 404


def test_link_initiation_single_use_state_owner_session_binding_and_encryption(chat_drivers):
    client, session, engine, migrate, _, (subject_a, driver_a), (subject_b, driver_b) = chat_drivers

    started = client.post(f"{CHAT}/chatgpt/link", headers=driver_a)
    assert started.status_code == 200
    assert started.headers["cache-control"] == "private, no-store"
    assert started.headers["x-request-id"]
    state = _extract_state(started.json()["authorizationUrl"])

    # Cross-owner and wrong-session attempts are rejected without leaking or modifying state.
    assert client.post(
        f"{CHAT}/chatgpt/link/completion", headers=driver_b, json={"state": state, "code": "local_test_primary_ok"}
    ).status_code == 400
    _, driver_a_other_session = session(subject=subject_a)
    assert client.post(
        f"{CHAT}/chatgpt/link/completion",
        headers=driver_a_other_session,
        json={"state": state, "code": "local_test_primary_ok"},
    ).status_code == 400

    # Concurrent replay race: only one succeeds, the other gets 409.
    def complete(_):
        return client.post(
            f"{CHAT}/chatgpt/link/completion",
            headers=driver_a,
            json={"state": state, "code": "local_test_primary_ok"},
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(complete, range(2)))
    assert sorted(r.status_code for r in results) == [200, 409]
    winner = next(r for r in results if r.status_code == 200)
    assert winner.json() == {
        "provider": "chatgpt",
        "qualification": "qualified",
        "connection": "connected",
        "consent": "required",
        "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
        "disclosure": DEFAULT_TEST_DISCLOSURE,
    }
    assert "token" not in winner.text
    assert "encrypted" not in winner.text

    # Replaying again is still rejected.
    assert complete(0).status_code == 409

    # Driver B remains disconnected.
    driver_b_list = client.get(CHAT, headers=driver_b).json()["providers"]
    assert driver_b_list[0]["connection"] == "disconnected"

    # Verify DB stores encrypted credentials bound to owner and RLS isolates rows.
    with engine.begin() as conn:
        assert conn.execute(text("SELECT id FROM rafiq_fixture.chat_connections")).all() == []
        conn.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"), {"subject": subject_a})
        row = conn.execute(text("""
            SELECT driver_id, provider, connection_status, encrypted_credentials, credential_generation
            FROM rafiq_fixture.chat_connections
        """)).mappings().one()
        assert row["connection_status"] == "connected"
        assert b"local-test-chatgpt-primary" not in bytes(row["encrypted_credentials"])
        key = derive_credential_key("sk_test_synthetic")
        decrypted = decrypt_credentials(
            key, row["driver_id"], row["provider"], row["credential_generation"], bytes(row["encrypted_credentials"])
        )
        assert decrypted["token"] == "local-test-chatgpt-primary"
        with pytest.raises(InvalidTag):
            decrypt_credentials(
                key, row["driver_id"], "claude", row["credential_generation"], bytes(row["encrypted_credentials"])
            )
        with pytest.raises(ProgrammingError, match="row-level security"):
            conn.execute(text("""
                INSERT INTO rafiq_fixture.chat_connections (driver_id, provider, connection_status)
                VALUES (gen_random_uuid(), 'chatgpt', 'disconnected')
            """))

    # Worker role cannot read chat_connections or chat_link_states.
    worker = engine_for("worker")
    try:
        with worker.begin() as conn, pytest.raises(ProgrammingError, match="permission denied"):
            conn.execute(text("SELECT id FROM rafiq_fixture.chat_connections"))
        with worker.begin() as conn, pytest.raises(ProgrammingError, match="permission denied"):
            conn.execute(text("SELECT state_digest FROM rafiq_fixture.chat_link_states"))
    finally:
        worker.dispose()

    # Per-owner per-provider uniqueness constraint enforced.
    with migrate.begin() as conn:
        owner_a_id = conn.execute(text(
            "SELECT id FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :s"
        ), {"s": subject_a}).scalar_one()
        with pytest.raises(IntegrityError):
            conn.execute(text("""
                INSERT INTO rafiq_fixture.chat_connections (driver_id, provider, connection_status)
                VALUES (:owner, 'chatgpt', 'disconnected')
            """), {"owner": owner_a_id})


def test_expired_state_provider_failures_and_outage_do_not_store_credentials(chat_drivers):
    client, _, _, migrate, adapter, (_, driver_a), _ = chat_drivers

    # Expired state is rejected.
    state_exp = _extract_state(client.post(f"{CHAT}/chatgpt/link", headers=driver_a).json()["authorizationUrl"])
    with migrate.begin() as conn:
        conn.execute(text("UPDATE rafiq_fixture.chat_link_states SET expires_at = clock_timestamp() - interval '1 minute'"))
    expired_resp = client.post(
        f"{CHAT}/chatgpt/link/completion", headers=driver_a, json={"state": state_exp, "code": "local_test_primary_ok"}
    )
    assert expired_resp.status_code == 409
    assert expired_resp.json()["code"] == "link_state_expired"

    # Cancelled, expired-at-provider, ineligible subscription, invalid code, and outage consume state & leave disconnected.
    for code, expected_status, expected_code in (
        ("local_test_cancelled", 409, "link_cancelled"),
        ("local_test_expired", 409, "link_state_expired"),
        ("local_test_ineligible", 422, "subscription_ineligible"),
        ("unknown_code", 400, "link_code_invalid"),
        ("local_test_outage", 503, "provider_unavailable"),
    ):
        state = _extract_state(client.post(f"{CHAT}/chatgpt/link", headers=driver_a).json()["authorizationUrl"])
        resp = client.post(
            f"{CHAT}/chatgpt/link/completion", headers=driver_a, json={"state": state, "code": code}
        )
        assert resp.status_code == expected_status
        assert resp.json()["code"] == expected_code
        # Consumed state cannot be replayed with a valid code afterwards.
        replay = client.post(
            f"{CHAT}/chatgpt/link/completion",
            headers=driver_a,
            json={"state": state, "code": "local_test_primary_ok"},
        )
        assert replay.status_code == 409
        assert client.get(CHAT, headers=driver_a).json()["providers"][0]["connection"] == "disconnected"

    # Provider outage during status read and link start.
    adapter.outage_providers.add("chatgpt")
    try:
        assert client.get(CHAT, headers=driver_a).json()["providers"][0]["connection"] == "unavailable"
        assert client.post(f"{CHAT}/chatgpt/link", headers=driver_a).status_code == 503
    finally:
        adapter.outage_providers.discard("chatgpt")


def test_reconnecting_replaced_external_account_requires_fresh_consent(chat_drivers):
    client, _, _, migrate, _, (subject_a, driver_a), _ = chat_drivers

    first_state = _extract_state(client.post(f"{CHAT}/chatgpt/link", headers=driver_a).json()["authorizationUrl"])
    assert client.post(
        f"{CHAT}/chatgpt/link/completion", headers=driver_a, json={"state": first_state, "code": "local_test_primary_ok"}
    ).status_code == 200

    # Simulate previously granted consent and expired connection for the same external account.
    with migrate.begin() as conn:
        conn.execute(text("""
            UPDATE rafiq_fixture.chat_connections
            SET connection_status = 'expired',
                consent_decision = 'granted',
                accepted_disclosure_version = :ver,
                consented_at = clock_timestamp()
            WHERE driver_id = (SELECT id FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :s)
              AND provider = 'chatgpt'
        """), {"s": subject_a, "ver": DEFAULT_TEST_DISCLOSURE_VERSION})

    same_state = _extract_state(client.post(f"{CHAT}/chatgpt/link", headers=driver_a).json()["authorizationUrl"])
    same_resp = client.post(
        f"{CHAT}/chatgpt/link/completion", headers=driver_a, json={"state": same_state, "code": "local_test_primary_ok"}
    )
    assert same_resp.status_code == 200
    assert same_resp.json()["connection"] == "connected"
    assert same_resp.json()["consent"] == "granted"

    # Reconnecting with a different external subscription account resets consent to required.
    replaced_state = _extract_state(client.post(f"{CHAT}/chatgpt/link", headers=driver_a).json()["authorizationUrl"])
    replaced_resp = client.post(
        f"{CHAT}/chatgpt/link/completion",
        headers=driver_a,
        json={"state": replaced_state, "code": "local_test_secondary_ok"},
    )
    assert replaced_resp.status_code == 200
    assert replaced_resp.json()["connection"] == "connected"
    assert replaced_resp.json()["consent"] == "required"


def _connect_provider(client, headers, provider="chatgpt", code="local_test_primary_ok"):
    state = _extract_state(client.post(f"{CHAT}/{provider}/link", headers=headers).json()["authorizationUrl"])
    resp = client.post(
        f"{CHAT}/{provider}/link/completion",
        headers=headers,
        json={"state": state, "code": code},
    )
    assert resp.status_code == 200
    return resp.json()


def test_versioned_consent_grant_validation_and_disclosure_version_change(chat_drivers):
    client, session, engine, migrate, adapter, (subject_a, driver_a), (_, driver_b) = chat_drivers

    # Auth, onboarding, and unknown-provider gates apply to consent and disconnect.
    assert client.put(f"{CHAT}/chatgpt/consent", json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 401
    assert client.delete(f"{CHAT}/chatgpt").status_code == 401
    _, unverified = session(verified=False)
    assert client.put(f"{CHAT}/chatgpt/consent", headers=unverified, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 403
    assert client.delete(f"{CHAT}/chatgpt", headers=unverified).status_code == 403
    _, onboarding = session()
    assert client.put(f"{CHAT}/chatgpt/consent", headers=onboarding, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 403
    assert client.delete(f"{CHAT}/chatgpt", headers=onboarding).status_code == 403
    assert client.put(f"{CHAT}/other/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 404
    assert client.delete(f"{CHAT}/other", headers=driver_a).status_code == 404

    # Cannot grant consent before linking or on an unqualified provider.
    assert client.put(f"{CHAT}/claude/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 409
    assert client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 409

    # Connect ChatGPT: consent starts required, and blank/extra fields are rejected with 422.
    linked = _connect_provider(client, driver_a)
    assert linked["connection"] == "connected"
    assert linked["consent"] == "required"

    blank_version = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": "   ",
    })
    assert blank_version.status_code == 422
    assert blank_version.json()["errors"] == [{"pointer": "/disclosureVersion", "code": "invalid"}]

    # Missing server disclosure or disclosure version prevents granting consent.
    prev_disclosure = adapter.disclosure
    adapter.disclosure = "   "
    try:
        missing_disclosure = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
            "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
        })
        assert missing_disclosure.status_code == 409
        assert missing_disclosure.json()["code"] == "disclosure_unavailable"
        assert client.get(CHAT, headers=driver_a).json()["providers"][0]["consent"] == "required"
    finally:
        adapter.disclosure = prev_disclosure

    # Stale disclosureVersion is rejected cleanly without persisting grant.
    stale = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": "chat-disclosure-0",
    })
    assert stale.status_code == 409
    assert stale.json()["code"] == "disclosure_version_changed"
    assert client.get(CHAT, headers=driver_a).json()["providers"][0]["consent"] == "required"

    # Exact match persists grant and returns consent: "granted".
    granted = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    })
    assert granted.status_code == 200
    assert granted.headers["cache-control"] == "private, no-store"
    assert granted.headers["x-request-id"]
    assert granted.json() == {
        "provider": "chatgpt",
        "qualification": "qualified",
        "connection": "connected",
        "consent": "granted",
        "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
        "disclosure": DEFAULT_TEST_DISCLOSURE,
    }

    # Two-driver isolation: Driver B remains disconnected/required and cannot mutate Driver A.
    driver_b_row = client.get(CHAT, headers=driver_b).json()["providers"][0]
    assert driver_b_row["connection"] == "disconnected"
    assert driver_b_row["consent"] == "required"
    assert client.put(f"{CHAT}/chatgpt/consent", headers=driver_b, json={
        "decision": "revoke", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).status_code == 409
    assert client.delete(f"{CHAT}/chatgpt", headers=driver_b).status_code == 204
    assert client.get(CHAT, headers=driver_a).json()["providers"][0]["consent"] == "granted"

    # Disclosure-version change invalidates prior grant and requires fresh consent.
    adapter.disclosure_version = "chat-disclosure-2"
    adapter.disclosure = "Updated provider data-handling terms for version 2."
    refreshed = client.get(CHAT, headers=driver_a).json()["providers"][0]
    assert refreshed["connection"] == "connected"
    assert refreshed["consent"] == "required"
    assert refreshed["disclosureVersion"] == "chat-disclosure-2"

    stale_regrant = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    })
    assert stale_regrant.status_code == 409
    assert stale_regrant.json()["code"] == "disclosure_version_changed"

    regranted = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": "chat-disclosure-2",
    })
    assert regranted.status_code == 200
    assert regranted.json()["consent"] == "granted"
    assert regranted.json()["disclosureVersion"] == "chat-disclosure-2"

    # Expired connection cannot grant consent.
    with migrate.begin() as conn:
        conn.execute(text("""
            UPDATE rafiq_fixture.chat_connections
            SET connection_status = 'expired'
            WHERE driver_id = (SELECT id FROM rafiq_fixture.driver_accounts WHERE clerk_subject = :s)
              AND provider = 'chatgpt'
        """), {"s": subject_a})
    expired_grant = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": "chat-disclosure-2",
    })
    assert expired_grant.status_code == 409
    assert expired_grant.json()["code"] == "connection_expired"


def test_revoke_sharing_vs_disconnect_outage_resilience_and_mcp_independence(chat_drivers, tmp_path):
    from base64 import urlsafe_b64encode
    from hashlib import sha256
    from fastapi.testclient import TestClient
    from fixture.mcp_local import create_app as create_mcp_app

    client, _, engine, _, adapter, (subject_a, driver_a), _ = chat_drivers

    _connect_provider(client, driver_a)
    assert client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
        "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
    }).json()["consent"] == "granted"

    # Seed active MCP read + author grants and verify chat mutations leave them untouched.
    mcp_origin = "http://127.0.0.1:8765"
    mcp_app = create_mcp_app(mcp_origin, tmp_path / "mcp.sqlite3")
    with TestClient(mcp_app, base_url=mcp_origin) as mcp_client:
        sign_in_resp = mcp_client.post(
            "/sign-in",
            data={"driver": "driver-a", "continue": "/account/connections"},
            headers={"Origin": mcp_origin},
            follow_redirects=False,
        )
        assert sign_in_resp.status_code == 303
        verifier = "a-valid-pkce-verifier-for-the-synthetic-client-123"
        challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
        auth_resp = mcp_client.get(
            "/oauth/authorize",
            params={
                "client_id": "https://reference-client.example/metadata.json",
                "redirect_uri": "http://127.0.0.1:8766/callback",
                "response_type": "code",
                "state": "mcp-independence-state",
                "code_challenge_method": "S256",
                "code_challenge": challenge,
                "resource": mcp_origin + "/mcp",
                "scope": "driving:read reports:author",
            },
            follow_redirects=False,
        )
        assert auth_resp.status_code == 303
        ticket_path = auth_resp.headers["location"]
        decide_resp = mcp_client.post(
            ticket_path,
            data={"decision": "allow", "scope": ["driving:read", "reports:author"], "attempt": "0"},
            headers={"Origin": mcp_origin},
            follow_redirects=False,
        )
        assert decide_resp.status_code == 303

        initial_mcp = mcp_client.get("/api/v1/connections/mcp")
        assert initial_mcp.status_code == 200
        initial_grants = initial_mcp.json()["grants"]
        assert {grant["scope"] for grant in initial_grants} == {"driving:read", "reports:author"}

        # Revoke sharing keeps the connection linked and encrypted credentials intact.
        revoked = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
            "decision": "revoke", "disclosureVersion": "stale-or-any-version",
        })
        assert revoked.status_code == 200
        assert revoked.json()["connection"] == "connected"
        assert revoked.json()["consent"] == "revoked"
        assert adapter.disconnect_calls == []

        with engine.begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.driver_subject', :s, true)"), {"s": subject_a})
            row_after_revoke = conn.execute(text("""
                SELECT connection_status, consent_decision, accepted_disclosure_version,
                       encrypted_credentials, revoked_at, disconnected_at
                FROM rafiq_fixture.chat_connections WHERE provider = 'chatgpt'
            """)).mappings().one()
            assert row_after_revoke["connection_status"] == "connected"
            assert row_after_revoke["consent_decision"] == "revoked"
            assert row_after_revoke["accepted_disclosure_version"] is None
            assert row_after_revoke["encrypted_credentials"] is not None
            assert row_after_revoke["revoked_at"] is not None
            assert row_after_revoke["disconnected_at"] is None

        # Re-grant consent, then disconnect cleanly: adapter disconnect runs and encrypted credentials are wiped.
        assert client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
            "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
        }).status_code == 200

        disconnected = client.delete(f"{CHAT}/chatgpt", headers=driver_a)
        assert disconnected.status_code == 204
        assert len(adapter.disconnect_calls) == 1
        assert adapter.disconnect_calls[0][0] == "chatgpt"
        assert adapter.disconnect_calls[0][1] == {"token": "local-test-chatgpt-primary", "kind": "local_test"}

        with engine.begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.driver_subject', :s, true)"), {"s": subject_a})
            row_after_disconnect = conn.execute(text("""
                SELECT connection_status, consent_decision, external_account_digest,
                       encrypted_credentials, accepted_disclosure_version, disconnected_at
                FROM rafiq_fixture.chat_connections WHERE provider = 'chatgpt'
            """)).mappings().one()
            assert row_after_disconnect["connection_status"] == "disconnected"
            assert row_after_disconnect["consent_decision"] == "revoked"
            assert row_after_disconnect["external_account_digest"] is None
            assert row_after_disconnect["encrypted_credentials"] is None
            assert row_after_disconnect["accepted_disclosure_version"] is None
            assert row_after_disconnect["disconnected_at"] is not None

        # Reconnecting after disconnect requires fresh consent (old grant is gone).
        reconnected = _connect_provider(client, driver_a)
        assert reconnected["connection"] == "connected"
        assert reconnected["consent"] == "required"

        # Disconnect during an upstream provider outage still deletes local credentials and revokes sharing.
        assert client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
            "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
        }).status_code == 200
        # Also create an unused link state to verify disconnect consumes pending states.
        assert client.post(f"{CHAT}/chatgpt/link", headers=driver_a).status_code == 200

        adapter.outage_providers.add("chatgpt")
        try:
            # Local revoke also works during provider outage.
            outage_revoke = client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
                "decision": "revoke", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
            })
            assert outage_revoke.status_code == 200
            assert outage_revoke.json()["connection"] == "unavailable"
            assert outage_revoke.json()["consent"] == "revoked"

            # Disconnect during outage completes local credential deletion cleanly.
            outage_disconnect = client.delete(f"{CHAT}/chatgpt", headers=driver_a)
            assert outage_disconnect.status_code == 204
            # Idempotent repeat delete also returns 204.
            assert client.delete(f"{CHAT}/chatgpt", headers=driver_a).status_code == 204
        finally:
            adapter.outage_providers.discard("chatgpt")

        listed = client.get(CHAT, headers=driver_a).json()["providers"][0]
        assert listed["connection"] == "disconnected"
        assert listed["consent"] == "required"
        with engine.begin() as conn:
            conn.execute(text("SELECT set_config('rafiq.driver_subject', :s, true)"), {"s": subject_a})
            final_row = conn.execute(text("""
                SELECT connection_status, encrypted_credentials
                FROM rafiq_fixture.chat_connections WHERE provider = 'chatgpt'
            """)).mappings().one()
            assert final_row["connection_status"] == "disconnected"
            assert final_row["encrypted_credentials"] is None
            unconsumed = conn.execute(text("""
                SELECT count(*) FROM rafiq_fixture.chat_link_states
                WHERE provider = 'chatgpt' AND consumed_at IS NULL
            """)).scalar_one()
            assert unconsumed == 0

        # Active MCP read/authoring grants remain completely unchanged.
        assert mcp_client.get("/api/v1/connections/mcp").json()["grants"] == initial_grants

        # Conversely, revoking an MCP grant never alters an active chat connection or consent.
        _connect_provider(client, driver_a)
        assert client.put(f"{CHAT}/chatgpt/consent", headers=driver_a, json={
            "decision": "grant", "disclosureVersion": DEFAULT_TEST_DISCLOSURE_VERSION,
        }).json()["consent"] == "granted"
        revoke_mcp = mcp_client.delete(
            f"/api/v1/connections/mcp/grants/{initial_grants[0]['grantId']}",
            headers={"Origin": mcp_origin},
        )
        assert revoke_mcp.status_code == 204
        assert len(mcp_client.get("/api/v1/connections/mcp").json()["grants"]) == 1
        chat_after_mcp_revoke = client.get(CHAT, headers=driver_a).json()["providers"][0]
        assert chat_after_mcp_revoke["connection"] == "connected"
        assert chat_after_mcp_revoke["consent"] == "granted"


def test_unqualified_providers_leave_signup_onboarding_and_mcp_unaffected(
    accounts, published_conditions, chat_adapter, tmp_path
):
    """When both chatgpt and claude are notQualified/unavailable, signup, onboarding, and MCP work cleanly."""
    from base64 import urlsafe_b64encode
    from hashlib import sha256
    from fastapi.testclient import TestClient
    from fixture.mcp_local import create_app as create_mcp_app

    chat_adapter.qualified_providers.clear()
    client, session, _ = accounts
    _, driver = session()
    initial = client.get(ACCOUNT, headers=driver)
    assert initial.status_code == 200
    assert initial.json()["status"] == "onboardingRequired"
    assert client.put(ACCOUNT + "/controlled-use", headers=driver, json={
        "version": "controlled-use-1", "accepted": True,
    }).status_code == 200
    assert client.get(ACCOUNT, headers=driver).json()["status"] == "active"

    providers = client.get(CHAT, headers=driver).json()["providers"]
    assert [(p["provider"], p["qualification"], p["connection"]) for p in providers] == [
        ("chatgpt", "notQualified", "unavailable"),
        ("claude", "notQualified", "unavailable"),
    ]
    assert client.post(f"{CHAT}/chatgpt/link", headers=driver).status_code == 409
    assert client.post(f"{CHAT}/claude/link", headers=driver).status_code == 409

    mcp_origin = "http://127.0.0.1:8765"
    mcp_app = create_mcp_app(mcp_origin, tmp_path / "mcp_unqualified.sqlite3")
    with TestClient(mcp_app, base_url=mcp_origin) as mcp_client:
        assert mcp_client.post(
            "/sign-in",
            data={"driver": "driver-a", "continue": "/account/connections"},
            headers={"Origin": mcp_origin},
            follow_redirects=False,
        ).status_code == 303
        verifier = "unqualified-chat-mcp-verifier-00000000000001"
        challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
        auth_resp = mcp_client.get(
            "/oauth/authorize",
            params={
                "client_id": "https://reference-client.example/metadata.json",
                "redirect_uri": "http://127.0.0.1:8766/callback",
                "response_type": "code",
                "state": "unqualified-mcp-state",
                "code_challenge_method": "S256",
                "code_challenge": challenge,
                "resource": mcp_origin + "/mcp",
                "scope": "driving:read reports:author",
            },
            follow_redirects=False,
        )
        assert auth_resp.status_code == 303
        assert mcp_client.post(
            auth_resp.headers["location"],
            data={"decision": "allow", "scope": ["driving:read", "reports:author"], "attempt": "0"},
            headers={"Origin": mcp_origin},
            follow_redirects=False,
        ).status_code == 303
        grants = mcp_client.get("/api/v1/connections/mcp").json()["grants"]
        assert {g["scope"] for g in grants} == {"driving:read", "reports:author"}
