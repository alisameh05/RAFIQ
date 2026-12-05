from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from sqlalchemy import text

from test_accounts import ACCOUNT, accounts, published_conditions  # noqa: F401


EMERGENCY = "/api/v1/emergency"
CONTACT = {"name": "Synthetic Contact", "email": "contact@example.net", "whatsappNumber": None}


@pytest.fixture
def drivers(accounts, published_conditions):
    client, session, _ = accounts
    identities = [session()[1] for _ in range(2)]
    for headers in identities:
        assert client.put(ACCOUNT + "/controlled-use", headers=headers, json={
            "version": "controlled-use-1", "accepted": True,
        }).status_code == 200
    return client, *identities


def test_emergency_settings_are_private_and_consent_is_independent(drivers):
    client, driver_a, driver_b = drivers
    settings = EMERGENCY + "/settings"
    path = f"{EMERGENCY}/contacts/{uuid4()}"
    assert client.get(settings).status_code == 401
    assert client.get(settings, headers=driver_a).json()["contacts"] == []

    created = client.put(path, headers=driver_a, json=CONTACT)
    assert created.status_code == 201
    assert created.headers["cache-control"] == "private, no-store"
    assert client.put(path, headers=driver_a, json=CONTACT).json() == created.json()
    assert client.put(EMERGENCY + "/location-consent", headers=driver_a,
                      json={"sharePreciseLocation": True}).json() == {"sharePreciseLocation": True}

    assert client.get(settings, headers=driver_b).json()["contacts"] == []
    assert client.get(settings, headers=driver_b).json()["sharePreciseLocation"] is False
    assert client.put(path, headers=driver_b, json={**CONTACT, "name": "Driver B"}).status_code == 404
    assert client.delete(path, headers=driver_b).status_code == 404
    assert client.put(EMERGENCY + "/contact-order", headers=driver_b,
                      json={"contactIds": [created.json()["contactId"]]}).status_code == 409
    assert client.put(EMERGENCY + "/location-consent", headers=driver_b,
                      json={"sharePreciseLocation": False}).status_code == 200
    snapshot = client.get(settings, headers=driver_a).json()
    assert snapshot["contacts"] == [created.json()]
    assert snapshot["sharePreciseLocation"] is True
    assert snapshot["messageTemplate"] == (
        "RAFIQ observed sustained signs of drowsiness for [driver name] at [time]. "
        "Please call [driver name] to check on them."
    )


def test_capacity_order_destination_versions_and_removed_replays(drivers):
    client, driver, _ = drivers
    first, second, third = (str(uuid4()) for _ in range(3))
    paths = [f"{EMERGENCY}/contacts/{reference}" for reference in (first, second, third)]
    settings = EMERGENCY + "/settings"
    order = EMERGENCY + "/contact-order"
    assert client.put(paths[0], headers=driver, json={"name": "No destination"}).status_code == 422
    assert client.put(paths[0], headers=driver, json={**CONTACT, "email": "x@host..test"}).status_code == 422
    assert client.put(paths[0], headers=driver, json={**CONTACT, "whatsappNumber": "123"}).status_code == 422
    assert client.put(paths[0], headers=driver, json={**CONTACT, "driverId": second}).status_code == 422
    created = client.put(paths[0], headers=driver, json=CONTACT).json()

    def add(path):
        return client.put(path, headers=driver, json={**CONTACT, "name": "Second contact"})

    with ThreadPoolExecutor(max_workers=2) as callers:
        replies = list(callers.map(add, paths[1:]))
    assert sorted(reply.status_code for reply in replies) == [201, 409]
    saved_second = next(reply.json()["contactId"] for reply in replies if reply.status_code == 201)
    assert client.put(order, headers=driver, json={"contactIds": [first, first]}).status_code == 409
    swapped = client.put(order, headers=driver, json={"contactIds": [saved_second, first]})
    assert [entry["contactId"] for entry in swapped.json()["contacts"]] == [saved_second, first]
    assert swapped.json()["contacts"][1]["destinationVersion"] == created["destinationVersion"]

    updated = client.put(paths[0], headers=driver, json={
        **CONTACT, "email": "different@example.net",
    }).json()
    assert updated["destinationVersion"] != created["destinationVersion"]
    reverted = client.put(paths[0], headers=driver, json=CONTACT).json()
    assert reverted["destinationVersion"] not in {created["destinationVersion"], updated["destinationVersion"]}

    assert client.delete(f"{EMERGENCY}/contacts/{saved_second}", headers=driver).status_code == 204
    assert client.put(order, headers=driver, json={"contactIds": [first, saved_second]}).status_code == 409
    assert client.put(f"{EMERGENCY}/contacts/{saved_second}", headers=driver, json=CONTACT).status_code == 404
    assert [entry["contactId"] for entry in client.get(settings, headers=driver).json()["contacts"]] == [first]
    new_path = f"{EMERGENCY}/contacts/{uuid4()}"
    assert client.put(new_path, headers=driver, json=CONTACT).status_code == 201


def test_eligibility_comes_from_current_channel_and_exact_recipient(drivers, published_conditions):
    client, driver_a, driver_b = drivers
    owner = client.get(ACCOUNT, headers=driver_a).json()["accountId"]
    other = client.get(ACCOUNT, headers=driver_b).json()["accountId"]
    path = f"{EMERGENCY}/contacts/{uuid4()}"
    first_number, second_number = "+12025550101", "+12025550102"
    draft = {**CONTACT, "whatsappNumber": first_number}
    initial = client.put(path, headers=driver_a, json=draft).json()
    assert initial["channels"] == [
        {"channel": "email", "status": "notQualified"}, {"channel": "whatsapp", "status": "notQualified"},
    ]
    try:
        with published_conditions.begin() as connection:
            connection.execute(text("""
                UPDATE rafiq_fixture.emergency_channel_qualification
                SET status = CASE WHEN channel = 'email' THEN 'unavailable' ELSE 'eligible' END
            """))
            connection.execute(text("""
                INSERT INTO rafiq_fixture.emergency_whatsapp_permissions VALUES
                    (:owner, :first, true), (:other, :second, true)
            """), {"owner": owner, "other": other, "first": first_number, "second": second_number})

        def channels():
            return client.get(EMERGENCY + "/settings", headers=driver_a).json()["contacts"][0]["channels"]

        assert channels() == [{"channel": "email", "status": "unavailable"}, {"channel": "whatsapp", "status": "eligible"}]
        changed = client.put(path, headers=driver_a, json={**draft, "whatsappNumber": second_number}).json()
        assert changed["destinationVersion"] != initial["destinationVersion"]
        assert changed["channels"][1] == {"channel": "whatsapp", "status": "optInRequired"}
        with published_conditions.begin() as connection:
            connection.execute(text("""
                INSERT INTO rafiq_fixture.emergency_whatsapp_permissions VALUES (:owner, :number, false)
            """), {"owner": owner, "number": second_number})
        assert channels()[1] == {"channel": "whatsapp", "status": "optedOut"}
        spoofed = {**draft, "channels": [{"channel": "whatsapp", "status": "eligible"}]}
        assert client.put(path, headers=driver_a, json=spoofed).status_code == 422
    finally:
        with published_conditions.begin() as connection:
            connection.execute(text("UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'notQualified'"))


def test_recovery_rejects_stale_destinations_and_requires_new_location_consent(drivers, published_conditions):
    from fixture.lifecycle_operator import begin_recovery, replay_batch, reopen_reads

    client, driver, _ = drivers
    location = EMERGENCY + "/location-consent"
    settings = EMERGENCY + "/settings"
    contact_path = f"{EMERGENCY}/contacts/{uuid4()}"
    previous = client.put(contact_path, headers=driver, json=CONTACT).json()
    assert client.delete(contact_path, headers=driver).status_code == 204
    assert client.put(location, headers=driver, json={"sharePreciseLocation": "true"}).status_code == 422
    assert client.put(location, headers=driver, json={"sharePreciseLocation": True}).status_code == 200
    begin_recovery(published_conditions)
    try:
        assert client.get(settings, headers=driver).status_code == 503
        with published_conditions.begin() as connection:
            connection.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
            connection.execute(text("""
                UPDATE rafiq_fixture.emergency_contacts
                SET name = :name, email = :email, position = 1, destination_version = :destinationVersion
                WHERE id = :contactId
            """), previous)
        while replay_batch(published_conditions):
            pass
    finally:
        reopen_reads(published_conditions)
    restored = client.get(settings, headers=driver).json()
    assert restored["sharePreciseLocation"] is False
    assert restored["contacts"] == []
    assert client.put(contact_path, headers=driver, json=CONTACT).status_code == 404
