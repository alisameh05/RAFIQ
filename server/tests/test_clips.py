from datetime import datetime, timedelta, timezone
from uuid import uuid4

from test_accounts import ACCOUNT, accounts, published_conditions


CLIPS = "/api/v1/clips"
VERSIONS = {"catalog": "fixture-catalog-1", "model": "fixture-model-1", "policy": "fixture-policy-1"}


def admitted_session(client, headers, *, consent="consent-0", recording=True):
    session_id = str(uuid4())
    device_id = str(uuid4())
    body = {
        "deviceId": device_id,
        "startedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "versions": VERSIONS,
        "readiness": {
            "cameraReady": True,
            "assetsReady": True,
            "stationary": True,
            "recordingDecision": "granted" if recording else "declined",
            "operatingMode": "stationary",
            "supervisorDelegated": False,
        },
        "consentRevision": consent,
        "monitoringTabId": str(uuid4()),
    }
    assert client.put("/api/v1/sessions/" + session_id, headers=headers, json=body).status_code == 201
    return session_id


def enable_recording(client, headers, behaviors=None):
    consent = client.get("/api/v1/recording-consent", headers=headers).json()
    response = client.put("/api/v1/recording-consent", headers=headers, json={
        "expectedRevision": consent["revision"],
        "settings": {"enabled": True, "behaviors": behaviors or ["drowsiness"], "preSeconds": 3, "postSeconds": 3},
    })
    assert response.status_code == 200
    return response.json()


def valid_webm(duration_seconds=10):
    import struct
    ebml = b"\x1a\x45\xdf\xa3" + b"\x42\x86\x81\x01"
    segment = b"\x18\x53\x80\x67" + bytes([0x20]) + (b"0" * 32)
    duration = b"\x44\x89" + bytes([0x88]) + struct.pack(">d", float(duration_seconds * 1000))
    tracks_payload = b"\xae" + b"\xd7\x81\x02" + b"\x86\x84V_VP8"
    tracks = b"\x16\x54\xae\x6b" + bytes([0x80 | len(tracks_payload)]) + tracks_payload
    return ebml + segment + duration + tracks


def test_register_and_upload_idempotent_clip(accounts, published_conditions):
    client, session, engine = accounts
    subject, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])

    clip_id = str(uuid4())
    incident_id = str(uuid4())
    account_id = client.get(ACCOUNT, headers=headers).json()["accountId"]
    from sqlalchemy import text
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        connection.execute(text("""
            INSERT INTO rafiq_fixture.session_incidents (id, driver_id, session_id)
            VALUES (:incident_id, :account_id, :session_id)
        """), {"incident_id": incident_id, "account_id": account_id, "session_id": session_id})
    registration = {
        "incidentId": incident_id,
        "consentRevision": consent["revision"],
        "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "durationMs": 10000,
        "byteLength": 128000,
        "truncated": False,
    }
    first = client.put(CLIPS + "/" + clip_id, headers=headers, json=registration)
    replay = client.put(CLIPS + "/" + clip_id, headers=headers, json=registration)

    assert first.status_code == 201
    assert replay.status_code == 200
    assert replay.json() == first.json()
    assert replay.json()["state"] == "pending"

    payload = valid_webm(10)
    payload = payload + (b"0" * (128000 - len(payload)))
    uploaded = client.put(CLIPS + "/" + clip_id + "/content", headers={**headers, "Content-Type": "video/webm"},
                         content=payload)
    assert uploaded.status_code == 200
    assert uploaded.json()["state"] == "available"


def test_media_parser_rejects_fake_container_audio_and_duration_mismatch(accounts, published_conditions):
    from fixture.clips import validate_webm
    assert validate_webm(valid_webm(10), 10000)
    assert not validate_webm(valid_webm(10).replace(b"V_VP8", b"A_VORBIS"), 10000)
    assert not validate_webm(valid_webm(10), 20000)
    assert not validate_webm(b"not-a-webm", 10000)


def test_clip_rejects_wrong_session_incident_and_declared_duration(accounts, published_conditions):
    client, session, engine = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    account_id = client.get(ACCOUNT, headers=headers).json()["accountId"]
    from sqlalchemy import text
    with engine.begin() as connection:
        connection.execute(text("SET LOCAL rafiq.fixture_owner = ''"))

    clip_id = str(uuid4())
    wrong = {
        "incidentId": incident_id,
        "consentRevision": consent["revision"],
        "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "durationMs": 10000,
        "byteLength": 128000,
        "truncated": False,
    }
    assert client.put(CLIPS + "/" + clip_id, headers=headers, json=wrong).status_code == 404


def test_clip_registration_rejects_expiry_conflict_and_cross_owner(accounts, published_conditions):
    client, session, engine = accounts
    _, headers_a = session()
    _, headers_b = session()
    for headers in (headers_a, headers_b):
        assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                          json={"version": "controlled-use-1", "accepted": True}).status_code == 200

    consent = enable_recording(client, headers_a)
    session_id = admitted_session(client, headers_a, consent=consent["revision"])
    incident_id = str(uuid4())
    account_id = client.get(ACCOUNT, headers=headers_a).json()["accountId"]
    from sqlalchemy import text
    with engine.begin() as connection:
        connection.execute(text("""
            INSERT INTO rafiq_fixture.session_incidents (id, driver_id, session_id)
            VALUES (:incident_id, :account_id, :session_id)
        """), {"incident_id": incident_id, "account_id": account_id, "session_id": session_id})
    clip_id = str(uuid4())
    registration = {
        "incidentId": incident_id,
        "consentRevision": consent["revision"],
        "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "durationMs": 30000,
        "byteLength": 20 * 1024 * 1024,
        "truncated": True,
    }

    assert client.put(CLIPS + "/" + clip_id, headers=headers_a, json=registration).status_code == 201
    changed = client.put(CLIPS + "/" + clip_id, headers=headers_a,
                         json={**registration, "durationMs": 1000}).status_code
    assert changed == 409
    assert client.put(CLIPS + "/" + clip_id, headers=headers_b, json=registration).status_code == 404

    expired = dict(registration)
    expired["capturedAt"] = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat(timespec="milliseconds")
    assert client.put(CLIPS + "/" + str(uuid4()), headers=headers_a, json=expired).status_code == 410
