from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from threading import Event
from uuid import uuid4

import pytest
from fastapi import Request

from fixture import emergency_dispatch
from resend_fixture import ResendInbox, resend_receipt
from test_accounts import accounts, published_conditions
from test_emergency_dispatch import add_fallback, begin, confirm_request, monitoring, synthetic_recipient

LOCATION = {"latitude": 0.125, "longitude": -0.25}
MAP_URL = "https://www.google.com/maps/search/?api=1&query=0.125%2C-0.25"
CONSENT = "/api/v1/emergency/location-consent"


@pytest.fixture
def resend_inbox():
    inbox = ResendInbox()
    with inbox.http:
        yield inbox


@pytest.mark.parametrize("consent, age, expected_map", [
    ("granted", timedelta(hours=24, milliseconds=-1), True),
    ("granted", timedelta(hours=24), False),
    ("granted", timedelta(milliseconds=-1), False),
    ("granted", None, False),
    ("missing", timedelta(), False),
])
def test_resend_observes_current_consent_and_location_expiry(
    monitoring, synthetic_recipient, resend_inbox, consent, age, expected_map,
):
    client, driver, other, path, _, sequence = monitoring
    if consent != "missing":
        assert client.put(CONSENT, headers=driver, json={"sharePreciseLocation": True}).status_code == 200
    target = begin(monitoring, synthetic_recipient)
    proof = confirm_request(monitoring, synthetic_recipient, target)
    now = synthetic_recipient.now()
    proof["observedAt"] = (now - timedelta(milliseconds=750)).isoformat()
    if age is not None:
        proof["location"] = {**LOCATION, "capturedAt": (now - age).isoformat()}
    result = client.post(path + "/attempts", headers=driver, json=proof)
    assert result.status_code == 202, result.json()
    assert result.json()["state"] == "accepted"
    message, = resend_inbox.messages
    assert datetime.fromisoformat(proof["observedAt"]).isoformat(timespec="seconds") in message["text"]
    assert synthetic_recipient.deliveries == []
    if expected_map:
        assert message["text"].endswith(f"Open location in maps\n{MAP_URL}")
        assert "api=1&amp;query=0.125%2C-0.25" in message["html"]
    else:
        assert message["text"].endswith("\n\nLocation unavailable.")
        assert '<p style="margin:0">Location unavailable.</p>' in message["html"]
        assert "maps/search" not in message["html"]
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409
    assert len(resend_inbox.messages) == 1
    review = path + "/attempts?incidentId=" + sequence["incidentId"]
    assert client.get(review, headers=other).status_code == 404
    assert client.get(review, headers=driver).json() == {"attempts": [result.json()]}
    assert MAP_URL not in client.get(review, headers=driver).text


def test_signed_suppression_with_provider_clock_skew_records_the_original_time(
    monitoring, synthetic_recipient, resend_inbox,
):
    client, driver, _, path, _, sequence = monitoring
    add_fallback(client, driver)
    target = begin(monitoring, synthetic_recipient)
    result = client.post(path + "/attempts", headers=driver,
                         json=confirm_request(monitoring, synthetic_recipient, target))
    assert result.json()["state"] == "accepted"
    message, = resend_inbox.messages
    occurred = synthetic_recipient.now() - timedelta(seconds=2)
    assert resend_receipt(client, message, "email.suppressed", occurred).status_code == 200
    review = path + "/attempts?incidentId=" + sequence["incidentId"]
    saved, = client.get(review, headers=driver).json()["attempts"]
    assert saved["state"] == "failed"
    assert datetime.fromisoformat(saved["updates"][0]["updatedAt"]) == occurred
    status = client.get(f"{path}/sequences/{sequence['sequenceId']}", headers=driver).json()
    assert status["nextTarget"]["contactOrder"] == 2
    assert len(resend_inbox.messages) == 1


def test_revocation_after_the_claim_omits_location(monitoring, synthetic_recipient, resend_inbox):
    client, driver, _, path, _, _ = monitoring
    assert client.put(CONSENT, headers=driver, json={"sharePreciseLocation": True}).status_code == 200
    proof = confirm_request(monitoring, synthetic_recipient, begin(monitoring, synthetic_recipient))
    proof["location"] = {**LOCATION, "capturedAt": synthetic_recipient.now().isoformat()}
    claimed, proceed = Event(), Event()
    identity_checks = 0

    def delay_final_identity_check(request):
        nonlocal identity_checks
        if not request.url.path.startswith("/v1/sessions/"):
            return
        identity_checks += 1
        if identity_checks == 2:
            claimed.set()
            assert proceed.wait(5)

    hooks = client.app.state.clerk.event_hooks["request"]
    hooks.append(delay_final_identity_check)
    try:
        with ThreadPoolExecutor(max_workers=1) as live:
            pending = live.submit(client.post, path + "/attempts", headers=driver, json=proof)
            try:
                assert claimed.wait(5)
                assert client.put(CONSENT, headers=driver, json={"sharePreciseLocation": False}).status_code == 200
            finally:
                proceed.set()
            assert pending.result().json()["state"] == "accepted"
    finally:
        hooks.remove(delay_final_identity_check)
    message, = resend_inbox.messages
    assert message["text"].endswith("\n\nLocation unavailable.")
    assert "maps/search" not in message["html"]


def test_disconnect_during_final_consent_read_prevents_send(
    monitoring, synthetic_recipient, resend_inbox, monkeypatch,
):
    client, driver, _, path, _, _ = monitoring
    assert client.put(CONSENT, headers=driver, json={"sharePreciseLocation": True}).status_code == 200
    proof = confirm_request(monitoring, synthetic_recipient, begin(monitoring, synthetic_recipient))
    proof["location"] = {**LOCATION, "capturedAt": synthetic_recipient.now().isoformat()}
    read_consent = emergency_dispatch.location_sharing_allowed
    disconnected = False

    def consent_then_disconnect(connection, owner):
        nonlocal disconnected
        value = read_consent(connection, owner)
        disconnected = True
        return value

    async def is_disconnected(_request):
        return disconnected

    monkeypatch.setattr(emergency_dispatch, "location_sharing_allowed", consent_then_disconnect)
    monkeypatch.setattr(Request, "is_disconnected", is_disconnected)
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409
    assert disconnected
    assert not resend_inbox.messages


@pytest.mark.parametrize("reply, initial", [(200, "accepted"), (None, "pending"), (503, "pending"), (422, "failed")])
def test_signed_resend_evidence_reconciles_only_the_correlated_attempt(
    monitoring, synthetic_recipient, resend_inbox, reply, initial,
):
    client, driver, _, path, _, sequence = monitoring
    add_fallback(client, driver)
    resend_inbox.reply = reply
    target = begin(monitoring, synthetic_recipient)
    proof = confirm_request(monitoring, synthetic_recipient, target)
    result = client.post(path + "/attempts", headers=driver, json=proof)
    assert result.status_code == (503 if initial == "pending" else 202)
    message, = resend_inbox.messages
    review = path + "/attempts?incidentId=" + sequence["incidentId"]
    assert client.get(review, headers=driver).json()["attempts"][0]["state"] == initial
    if initial == "failed":
        return
    assert client.get(f"{path}/sequences/{sequence['sequenceId']}", headers=driver).json()["nextTarget"] is None
    assert resend_receipt(client, message, "email.delivered", synthetic_recipient.now(), corrupt_body=True).status_code == 400
    assert resend_receipt(client, message, "email.delivery_delayed", synthetic_recipient.now()).status_code == 200
    if initial == "pending":
        synthetic_recipient.time += timedelta(seconds=105)
        assert client.get(review, headers=driver).json()["attempts"][0]["state"] == "unconfirmed"

    synthetic_recipient.time += timedelta(seconds=1)
    now = synthetic_recipient.now()
    event = f"msg_{uuid4().hex}"
    if reply == 200:
        assert resend_receipt(client, {**message, "id": str(uuid4())}, "email.bounced", now).status_code == 409
    assert resend_receipt(client, message, "email.delivered", now, event_id=event).status_code == 200
    assert resend_receipt(client, message, "email.delivered", now, event_id=event).status_code == 200
    assert resend_receipt(client, message, "email.sent", now - timedelta(milliseconds=500)).status_code == 200
    saved, = client.get(review, headers=driver).json()["attempts"]
    assert saved["state"] == "delivered"
    assert [update["state"] for update in saved["updates"]] == ["accepted", "delivered"]

    synthetic_recipient.time += timedelta(seconds=1)
    assert resend_receipt(client, message, "email.bounced", synthetic_recipient.now()).status_code == 200
    assert client.get(review, headers=driver).json()["attempts"][0]["state"] == "failed"
    assert client.get(f"{path}/sequences/{sequence['sequenceId']}", headers=driver).json()["state"] == "closed"
    assert len(resend_inbox.messages) == 1
