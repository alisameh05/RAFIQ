from dataclasses import replace

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import text

from fixture.accounts import AccountSettings, create_account_app
from fixture.admin_operator import bootstrap_first_owner
from fixture.admin_routes import AdminEngines
from test_admin_entry_mfa import ADMIN, admin_env  # noqa: F401

LOCAL_LIVE = {
    "RAFIQ_MODE": "local-live",
    "RAFIQ_WEB_ORIGIN": "http://127.0.0.1:3000",
    "RAFIQ_ACCOUNT_API_ORIGIN": "http://127.0.0.1:8000",
    "CLERK_ISSUER": "https://identity.example",
    "CLERK_SECRET_KEY": "sk_test_synthetic",
    "RAFIQ_CONTROLLED_USE_VERSION": "controlled-use-1",
    "RAFIQ_ADMIN_PASSWORD_ONLY": "true",
}


@pytest.fixture
def password_only(admin_env):  # noqa: F811
    app = create_account_app(
        replace(admin_env["settings"], admin_password_only=True),
        admin_env["api_engine"],
        admin_env["client"].app.state.clerk,
        admin_engines=AdminEngines(auth=admin_env["auth_engine"]),
    )
    with TestClient(app) as client:
        yield {**admin_env, "password_client": client}


def _owner(env):
    subject, _, headers = env["issue_session"](email="owner@example.net")
    admin_id = bootstrap_first_owner(env["migrate_engine"], clerk_subject=subject, email="owner@example.net")
    return str(admin_id), headers


def test_password_only_is_off_by_default(admin_env):  # noqa: F811
    assert admin_env["settings"].admin_password_only is False
    _, headers = _owner(admin_env)
    client = admin_env["client"]
    assert client.get(f"{ADMIN}/entry", headers=headers).json()["state"] == "enrollmentRequired"
    assert client.get(f"{ADMIN}/session", headers=headers).json()["code"] == "mfa_enrollment_required"


@pytest.mark.parametrize("change", [
    {"RAFIQ_MODE": "local-fixture"},
    {"RAFIQ_MODE": "hosted", "RAFIQ_WEB_ORIGIN": "https://rafiq.example", "RAFIQ_ACCOUNT_API_ORIGIN": "https://api.rafiq.example"},
    {"RAFIQ_WEB_ORIGIN": "https://rafiq.example"},
    {"RAFIQ_ACCOUNT_API_ORIGIN": "https://api.rafiq.example"},
    {"RAFIQ_MCP_PUBLIC_ORIGIN": "https://tunnel.example"},
])
def test_password_only_refuses_any_reachable_configuration(change):
    with pytest.raises(ValueError, match="RAFIQ_ADMIN_PASSWORD_ONLY"):
        AccountSettings.from_environment({**LOCAL_LIVE, **change})


def test_password_only_owner_signs_in_and_acts_without_an_authenticator(password_only):
    admin_id, headers = _owner(password_only)
    client = password_only["password_client"]

    entry = client.get(f"{ADMIN}/entry", headers=headers).json()
    assert (entry["state"], entry["role"]) == ("active", "owner")
    assert sorted(entry["permissions"]) == ["accountSupport", "suspension", "viewMetrics"]
    session = client.get(f"{ADMIN}/session", headers=headers).json()
    assert session["passwordOnly"] is True and session["freshMfa"] is False
    assert client.get(f"{ADMIN}/staff", headers=headers).status_code == 200
    invite = client.post(f"{ADMIN}/invitations", headers=headers,
                         json={"registeredEmail": "staff@example.net", "permissions": ["viewMetrics"]})
    assert invite.status_code == 201

    # The exception is never stored: the same session needs enrollment once the setting is off.
    assert password_only["client"].get(f"{ADMIN}/entry", headers=headers).json()["state"] == "enrollmentRequired"
    assert password_only["client"].get(f"{ADMIN}/staff", headers=headers).status_code == 403

    # The only Owner cannot lock themselves out.
    removal = client.put(f"{ADMIN}/staff/{admin_id}/access", headers=headers,
                         json={"role": "owner", "permissions": [], "enabled": False})
    assert (removal.status_code, removal.json()["code"]) == (409, "last_owner_required")


def test_password_only_keeps_identity_role_and_revocation_checks(password_only):
    admin_id, headers = _owner(password_only)
    client = password_only["password_client"]
    assert client.get(f"{ADMIN}/session").status_code == 401

    _, _, stranger = password_only["issue_session"](email="driver@example.net")
    assert client.get(f"{ADMIN}/entry", headers=stranger).json()["state"] == "invitationRequired"
    assert client.get(f"{ADMIN}/staff", headers=stranger).json()["code"] == "staff_access_required"

    with password_only["migrate_engine"].begin() as connection:
        connection.execute(text("UPDATE rafiq_fixture.admin_principals SET role = 'staff' WHERE id = :id"), {"id": admin_id})
    assert client.get(f"{ADMIN}/staff", headers=headers).json()["code"] == "owner_required"

    with password_only["migrate_engine"].begin() as connection:
        connection.execute(text("UPDATE rafiq_fixture.admin_principals SET state = 'revoked' WHERE id = :id"), {"id": admin_id})
    assert client.get(f"{ADMIN}/entry", headers=headers).json()["state"] == "accessRevoked"
    assert client.get(f"{ADMIN}/session", headers=headers).json()["code"] == "staff_access_revoked"
