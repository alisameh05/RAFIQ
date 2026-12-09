from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography.exceptions import InvalidTag
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, ProgrammingError

from fixture.accounts import AccountSettings, create_account_app
from fixture.chat_adapters import (
    DEFAULT_TEST_DISCLOSURE,
    DEFAULT_TEST_DISCLOSURE_VERSION,
    LocalTestChatAdapter,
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


def test_hosted_mode_rejects_synthetic_adapter_and_defaults_providers_unavailable(published_conditions):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    ).decode()
    settings = AccountSettings.from_environment({
        "RAFIQ_MODE": "hosted-validation",
        "RAFIQ_WEB_ORIGIN": WEB,
        "CLERK_ISSUER": "https://identity.example",
        "CLERK_JWT_KEY": public,
        "CLERK_SECRET_KEY": "sk_test_synthetic",
        "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
    })
    engine = engine_for("api")
    try:
        with pytest.raises(ValueError, match="Synthetic chat adapter"):
            create_account_app(settings, engine, chat_adapter=LocalTestChatAdapter(qualified_providers={"chatgpt"}))
    finally:
        engine.dispose()


@pytest.mark.hosted_chat
@pytest.mark.parametrize("accounts", ["hosted-validation", None], indirect=True)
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
