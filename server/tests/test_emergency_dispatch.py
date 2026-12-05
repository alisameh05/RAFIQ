from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import ProgrammingError

from test_accounts import accounts, published_conditions
from test_sessions import SESSIONS, admitted_driver, start_body


class Recipient:
    def __init__(self):
        self.time = datetime.now(timezone.utc)
        self.deliveries = []

    def now(self):
        return self.time

    def allows_driver(self, _owner):
        return True

    def accepts(self, channel, destination):
        return (channel, destination) in {("email", "eme03@example.net"), ("whatsapp", "+12025550101")}

    def send(self, *, channel, destination, message):
        self.deliveries.append((channel, destination, message))


@pytest.fixture
def synthetic_recipient():
    return Recipient()


@pytest.fixture
def monitoring(accounts, published_conditions, synthetic_recipient):
    client, identity, _ = accounts
    driver, _ = admitted_driver(client, identity)
    other, _ = admitted_driver(client, identity)
    session_id, contact_id, sequence_id, incident_id = (str(uuid4()) for _ in range(4))
    path = f"{SESSIONS}/{session_id}/emergency"
    start = start_body()
    start["readiness"].update(operatingMode="supervised", supervisorDelegated=True)
    assert client.put(f"{SESSIONS}/{session_id}", headers=driver, json=start).status_code == 201
    assert client.put(f"{SESSIONS}/{session_id}/incidents/{incident_id}", headers=driver,
                      params={"behaviors": "drowsiness"}).status_code == 200
    with published_conditions.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'eligible'
            WHERE channel = 'email'
        """))
    contact = client.put(f"/api/v1/emergency/contacts/{contact_id}", headers=driver, json={
        "name": "Synthetic Contact", "email": "eme03@example.net", "whatsappNumber": None,
    }).json()
    try:
        yield client, driver, other, path, contact, {
            "sequenceId": sequence_id, "monitoringTabId": start["monitoringTabId"], "incidentId": incident_id,
        }
    finally:
        with published_conditions.begin() as connection:
            connection.execute(text("""
                UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'notQualified'
            """))


def begin(monitoring, recipient):
    client, driver, _, path, contact, sequence = monitoring
    opened = client.put(f"{path}/sequences/{sequence['sequenceId']}", headers=driver, json={
        "monitoringTabId": sequence["monitoringTabId"], "incidentId": sequence["incidentId"],
    })
    assert opened.status_code == 200, opened.json()
    assert opened.json()["state"] == "active"
    target = {
        "sequenceId": sequence["sequenceId"], "monitoringTabId": sequence["monitoringTabId"],
        "contactId": contact["contactId"], "destinationVersion": contact["destinationVersion"],
        "channel": "email", "countdownStartedAt": opened.json()["countdownStartedAt"],
    }
    early = client.post(path + "/confirmation", headers=driver, json=target)
    assert early.status_code == 409
    recipient.time += timedelta(seconds=15)
    return target


def confirm_request(monitoring, recipient, target):
    client, driver, _, path, _, _ = monitoring
    prepared = client.post(path + "/confirmation", headers=driver, json=target)
    assert prepared.status_code == 200, prepared.json()
    assert datetime.fromisoformat(prepared.json()["expiresAt"]) - recipient.time == timedelta(seconds=2)
    return {
        "challenge": prepared.json()["challenge"], "target": target,
        "observedAt": recipient.time.isoformat(), "usableCamera": True,
        "qualifyingDrowsiness": True, "supervisorAuthorized": True, "uncanceled": True, "location": None,
    }


def sync_fixture_batch(client, driver, session_path):
    from test_sync import DEVICE_KEYS, registration, sync_item

    context = client.get("/api/v1/account/session-context", params={
        "sessionId": session_path.rsplit("/", 1)[1], "destination": "session",
    }, headers=driver).json()
    key = registration(context["deviceId"])
    assert client.put(DEVICE_KEYS, headers=driver, json=key).status_code == 200
    batch = {"keyId": key["keyId"], "items": [sync_item(uuid4())]}
    result = client.put(session_path + "/sync", headers=driver, json=batch)
    assert result.json()["receipts"][0]["status"] == "committed"
    return batch


def test_active_tab_claims_one_attempt_and_can_read_the_durable_result(monitoring, synthetic_recipient):
    client, driver, other, path, _, sequence = monitoring
    target = begin(monitoring, synthetic_recipient)
    confirmation = confirm_request(monitoring, synthetic_recipient, target)
    sent = client.post(path + "/attempts", headers=driver, json=confirmation)
    assert sent.status_code == 202, sent.json()
    assert sent.json()["state"] == "accepted"
    assert len(synthetic_recipient.deliveries) == 1
    channel, destination, message = synthetic_recipient.deliveries[0]
    assert channel == "email"
    assert destination == "eme03@example.net"
    assert message.startswith("RAFIQ observed sustained signs of drowsiness")
    assert synthetic_recipient.now().isoformat(timespec="seconds") in message
    assert message.endswith("Location unavailable.")

    status = f"{path}/sequences/{sequence['sequenceId']}"
    assert client.get(status, headers=driver).json()["attempts"] == [sent.json()]
    assert client.get(status, headers=other).status_code == 404
    incident_status = path + "/attempts?incidentId=" + sequence["incidentId"]
    assert client.get(incident_status, headers=driver).json()["attempts"] == [sent.json()]
    assert client.get(incident_status, headers=other).status_code == 404
    assert client.post(path + "/attempts", headers=driver, json=confirmation).status_code == 409
    assert len(synthetic_recipient.deliveries) == 1

@pytest.mark.parametrize("change", [
    "otherTab", "expired", "staleCamera", "cameraLost", "revoked", "canceled", "recovered",
    "paused", "disconnected", "end", "edited", "restricted",
])
def test_changed_authority_withholds_the_provider(monitoring, synthetic_recipient, published_conditions, change):
    client, driver, other, path, contact, sequence = monitoring
    target = begin(monitoring, synthetic_recipient)
    proof = confirm_request(monitoring, synthetic_recipient, target)
    expected = 409
    if change == "otherTab":
        proof["target"] = {**target, "monitoringTabId": str(uuid4())}
        assert client.post(path + "/attempts", headers=other, json=proof).status_code == 404
    elif change == "expired":
        synthetic_recipient.time += timedelta(seconds=2)
        proof["observedAt"] = synthetic_recipient.now().isoformat()
    elif change == "staleCamera":
        proof["observedAt"] = (synthetic_recipient.now() - timedelta(milliseconds=1001)).isoformat()
    elif change == "cameraLost":
        proof["usableCamera"] = False
    elif change in ("revoked", "canceled", "recovered", "paused", "disconnected"):
        invalidation = f"{path}/sequences/{sequence['sequenceId']}/invalidation"
        response = client.put(invalidation, headers=driver, json={
            "monitoringTabId": sequence["monitoringTabId"], "reason": change,
        })
        assert response.status_code == 204, response.json()
    elif change == "end":
        session_path = path.removesuffix("/emergency")
        batch = sync_fixture_batch(client, driver, session_path)
        end = client.put(session_path + "/finalization", headers=driver, json={
            "kind": "interrupted", "endedAt": None, "elapsedMs": None,
            "requiredItemIds": [batch["items"][0]["itemId"]],
        })
        assert end.status_code == 200, end.json()
    elif change == "edited":
        edited = client.put(f"/api/v1/emergency/contacts/{contact['contactId']}", headers=driver, json={
            "name": "Edited fixture", "email": "eme03@example.net", "whatsappNumber": None,
        })
        assert edited.json()["destinationVersion"] != contact["destinationVersion"]
    elif change == "restricted":
        owner = client.get("/api/v1/account", headers=driver).json()["accountId"]
        with published_conditions.begin() as connection:
            connection.execute(text("UPDATE rafiq_fixture.driver_accounts SET restricted = true WHERE id = :owner"),
                               {"owner": owner})
        expected = 403
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == expected
    assert synthetic_recipient.deliveries == []


def test_competing_confirmations_produce_one_provider_call(monitoring, synthetic_recipient):
    from concurrent.futures import ThreadPoolExecutor

    client, driver, _, path, _, sequence = monitoring
    target = begin(monitoring, synthetic_recipient)
    proofs = [confirm_request(monitoring, synthetic_recipient, target) for _ in range(2)]
    assert proofs[0]["challenge"] != proofs[1]["challenge"]
    with ThreadPoolExecutor(max_workers=2) as calls:
        results = list(calls.map(lambda body: client.post(path + "/attempts", headers=driver, json=body), proofs))
    assert sorted(reply.status_code for reply in results) == [202, 409]
    status = client.get(f"{path}/sequences/{sequence['sequenceId']}", headers=driver).json()
    assert [attempt["state"] for attempt in status["attempts"]] == ["accepted"]
    assert len(synthetic_recipient.deliveries) == 1


def test_opt_out_invalidates_an_outstanding_whatsapp_challenge(monitoring, synthetic_recipient, published_conditions):
    client, driver, _, path, contact, _ = monitoring
    target = begin(monitoring, synthetic_recipient)
    owner = client.get("/api/v1/account", headers=driver).json()["accountId"]
    updated = client.put(f"/api/v1/emergency/contacts/{contact['contactId']}", headers=driver, json={
        "name": "Synthetic Contact", "email": None, "whatsappNumber": "+12025550101",
    }).json()
    with published_conditions.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'eligible' WHERE channel = 'whatsapp'
        """))
        connection.execute(text("""
            INSERT INTO rafiq_fixture.emergency_whatsapp_permissions VALUES (:owner, '+12025550101', true)
        """), {"owner": owner})
    proof = confirm_request(monitoring, synthetic_recipient, {
        **target, "channel": "whatsapp", "destinationVersion": updated["destinationVersion"],
    })
    for opted_in in (False, True):
        with published_conditions.begin() as connection:
            connection.execute(text("""
                UPDATE rafiq_fixture.emergency_whatsapp_permissions SET opted_in = :value WHERE driver_id = :owner
            """), {"owner": owner, "value": opted_in})
        assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409
    assert synthetic_recipient.deliveries == []


def test_cancellation_after_claim_wins_before_the_recipient_call(monitoring, synthetic_recipient):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    client, driver, _, path, _, sequence = monitoring
    proof = confirm_request(monitoring, synthetic_recipient, begin(monitoring, synthetic_recipient))
    after_claim, resume_confirmation = Event(), Event()
    checks = 0

    def pause_second_identity_check(request):
        nonlocal checks
        if not request.url.path.startswith("/v1/sessions/"):
            return
        checks += 1
        if checks == 2:
            after_claim.set()
            assert resume_confirmation.wait(5)

    hooks = client.app.state.clerk.event_hooks["request"]
    hooks.append(pause_second_identity_check)
    try:
        with ThreadPoolExecutor(max_workers=1) as live:
            result = live.submit(client.post, path + "/attempts", headers=driver, json=proof)
            try:
                assert after_claim.wait(5)
                response = client.put(f"{path}/sequences/{sequence['sequenceId']}/invalidation", headers=driver, json={
                    "monitoringTabId": sequence["monitoringTabId"], "reason": "canceled",
                })
                assert response.status_code == 204
            finally:
                resume_confirmation.set()
            assert result.result().status_code == 409
    finally:
        hooks.remove(pause_second_identity_check)
    state = client.get(f"{path}/sequences/{sequence['sequenceId']}", headers=driver).json()
    assert state["state"] == "canceled" and state["attempts"][0]["state"] == "pending"
    assert synthetic_recipient.deliveries == []


def test_disconnect_after_claim_never_redrives_on_sync_or_restore(
    monitoring, synthetic_recipient, published_conditions, monkeypatch,
):
    from fastapi import Request
    from fixture.database import engine_for
    from fixture.lifecycle_operator import begin_recovery, reopen_reads, replay_batch
    from fixture.worker import CLAIM

    client, driver, other, path, _, sequence = monitoring
    target = begin(monitoring, synthetic_recipient)
    proof = confirm_request(monitoring, synthetic_recipient, target)
    status_path = f"{path}/sequences/{sequence['sequenceId']}"
    session_path = path.removesuffix("/emergency")
    with published_conditions.connect() as connection:
        snapshot = dict(connection.execute(text("""
            SELECT * FROM rafiq_fixture.emergency_confirmations WHERE sequence_id = :id
        """), {"id": sequence["sequenceId"]}).mappings().one())
    # The first ASGI check runs before claim, the second just before provider dispatch.
    checks = iter((False, True))

    async def disconnected(_request):
        return next(checks)

    with monkeypatch.context() as transport:
        transport.setattr(Request, "is_disconnected", disconnected)
        assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409
    state = client.get(status_path, headers=driver).json()
    assert [attempt["state"] for attempt in state["attempts"]] == ["pending"]
    assert client.get(status_path, headers=other).status_code == 404

    batch = sync_fixture_batch(client, driver, session_path)
    replay = client.put(session_path + "/sync", headers=driver, json=batch)
    assert replay.json()["receipts"][0]["status"] == "duplicate"
    worker = engine_for("worker")
    try:
        for _ in range(2):
            with worker.begin() as connection:
                connection.execute(CLAIM, {"lease_seconds": 0}).all()
        with worker.begin() as connection, pytest.raises(ProgrammingError):
            connection.execute(text("SELECT id FROM rafiq_fixture.emergency_attempts"))
    finally:
        worker.dispose()
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409

    begin_recovery(published_conditions)
    assert client.get(status_path, headers=driver).status_code == 503
    # Model a pre-claim backup by taking out the attempt before replay.
    with published_conditions.begin() as connection:
        connection.execute(text("DELETE FROM rafiq_fixture.emergency_attempts WHERE sequence_id = :id"),
                           {"id": sequence["sequenceId"]})
        connection.execute(text("""
            INSERT INTO rafiq_fixture.emergency_confirmations
                (digest, session_id, sequence_id, contact_id, destination_version, channel,
                 eligibility_stamp, expires_at)
            VALUES (:digest, :session_id, :sequence_id, :contact_id, :destination_version, :channel,
                    :eligibility_stamp, :expires_at)
        """), snapshot)
    while replay_batch(published_conditions):
        pass
    reopen_reads(published_conditions)
    with published_conditions.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.emergency_channel_qualification SET status = 'eligible' WHERE channel = 'email'
        """))
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409
    assert client.post(path + "/confirmation", headers=driver, json=target).status_code == 409
    assert client.put(f"{path}/sequences/{uuid4()}", headers=driver, json={
        "monitoringTabId": sequence["monitoringTabId"], "incidentId": sequence["incidentId"],
    }).status_code == 409
    assert synthetic_recipient.deliveries == []


def test_ambiguous_transport_result_expires_without_retry(monitoring, synthetic_recipient, monkeypatch):
    client, driver, _, path, _, sequence = monitoring
    target = begin(monitoring, synthetic_recipient)
    proof = confirm_request(monitoring, synthetic_recipient, target)
    actual_send = synthetic_recipient.send

    def lose_reply(**attempt):
        actual_send(**attempt)
        raise TimeoutError

    monkeypatch.setattr(synthetic_recipient, "send", lose_reply)
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 503
    status_path = f"{path}/sequences/{sequence['sequenceId']}"
    assert client.get(status_path, headers=driver).json()["attempts"][0]["state"] == "pending"
    assert client.post(path + "/attempts", headers=driver, json=proof).status_code == 409
    synthetic_recipient.time += timedelta(seconds=105)
    status = client.get(status_path, headers=driver).json()
    assert status["state"] == "closed" and status["attempts"][0]["state"] == "unconfirmed"
    assert len(synthetic_recipient.deliveries) == 1
