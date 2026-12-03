from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import text

from test_accounts import ACCOUNT, accounts, published_conditions


CLIPS = "/api/v1/clips"
VERSIONS = {"catalog": "fixture-catalog-1", "model": "fixture-model-1", "policy": "fixture-policy-1"}
CLIP_BEHAVIOR = "drowsiness"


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


def register_incident(client, headers, session_id, incident_id, behaviors=(CLIP_BEHAVIOR,)):
    response = client.put(
        f"/api/v1/sessions/{session_id}/incidents/{incident_id}",
        headers=headers,
        params={"behaviors": ",".join(behaviors)},
    )
    assert response.status_code == 200
    assert response.json() == {
        "sessionId": session_id,
        "incidentId": incident_id,
        "state": "registered",
    }


def enable_recording(client, headers, behaviors=None):
    consent = client.get("/api/v1/recording-consent", headers=headers).json()
    response = client.put("/api/v1/recording-consent", headers=headers, json={
        "expectedRevision": consent["revision"],
        "settings": {"enabled": True, "behaviors": behaviors or [CLIP_BEHAVIOR], "preSeconds": 3, "postSeconds": 3},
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


def clip_registration(incident_id, consent, **overrides):
    body = {
        "incidentId": str(incident_id),
        "consentRevision": consent,
        "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "durationMs": 10000,
        "byteLength": 128000,
        "truncated": False,
        **overrides,
    }
    return body


def padded_webm(duration_seconds=10, byte_length=128000):
    payload = valid_webm(duration_seconds)
    return payload + (b"0" * (byte_length - len(payload)))


def test_register_and_upload_idempotent_clip(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])

    clip_id = str(uuid4())
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)
    register_incident(client, headers, session_id, incident_id)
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
    assert validate_webm(valid_webm(30), 30000)
    assert not validate_webm(valid_webm(10).replace(b"V_VP8", b"A_VORBIS"), 10000)
    assert not validate_webm(valid_webm(10), 20000)
    # A declared 30-second clip cannot smuggle in a slightly longer container.
    assert not validate_webm(valid_webm(30.1), 30000)
    assert not validate_webm(b"not-a-webm", 10000)


def test_clip_rejects_nonexistent_incident(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())

    clip_id = str(uuid4())
    missing_incident = {
        "incidentId": incident_id,
        "consentRevision": consent["revision"],
        "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "durationMs": 10000,
        "byteLength": 128000,
        "truncated": False,
    }
    response = client.put(CLIPS + "/" + clip_id, headers=headers, json=missing_incident)
    assert response.status_code == 404
    assert response.json()["code"] == "resource_unavailable"


def test_clip_registration_rejects_expiry_conflict_and_cross_owner(accounts, published_conditions):
    client, session, _ = accounts
    _, headers_a = session()
    _, headers_b = session()
    for headers in (headers_a, headers_b):
        assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                          json={"version": "controlled-use-1", "accepted": True}).status_code == 200

    consent = enable_recording(client, headers_a)
    session_id = admitted_session(client, headers_a, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers_a, session_id, incident_id)
    clip_id = str(uuid4())
    registration = {
        "incidentId": incident_id,
        "consentRevision": consent["revision"],
        "capturedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        "durationMs": 30000,
        "byteLength": 20_000_000,
        "truncated": True,
    }

    assert client.put(CLIPS + "/" + clip_id, headers=headers_a, json=registration).status_code == 201
    changed = client.put(CLIPS + "/" + clip_id, headers=headers_a,
                         json={**registration, "durationMs": 1000}).status_code
    assert changed == 409
    assert client.put(CLIPS + "/" + clip_id, headers=headers_b, json=registration).status_code == 404

    # Even with a valid incident of their own, another driver cannot claim the ID.
    consent_b = enable_recording(client, headers_b)
    session_b = admitted_session(client, headers_b, consent=consent_b["revision"])
    incident_b = str(uuid4())
    register_incident(client, headers_b, session_b, incident_b)
    owned_elsewhere = {**registration, "incidentId": incident_b,
                       "consentRevision": consent_b["revision"]}
    assert client.put(CLIPS + "/" + clip_id, headers=headers_b, json=owned_elsewhere).status_code == 404

    expired = dict(registration)
    expired["capturedAt"] = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat(timespec="milliseconds")
    assert client.put(CLIPS + "/" + str(uuid4()), headers=headers_a, json=expired).status_code == 410


def test_identical_retry_after_expiry_returns_terminal_state(accounts, published_conditions):
    client, session, engine = accounts
    subject, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)
    clip_id = str(uuid4())
    registration = clip_registration(incident_id, consent["revision"])

    assert client.put(CLIPS + "/" + clip_id, headers=headers, json=registration).status_code == 201
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        connection.execute(text("""
            UPDATE rafiq_fixture.clips SET expires_at = now() - interval '1 second' WHERE id = :id
        """), {"id": clip_id})

    replay = client.put(CLIPS + "/" + clip_id, headers=headers, json=registration)
    assert replay.status_code == 200
    assert replay.json()["state"] == "unavailable"
    assert replay.json()["unavailableReason"] == "expired"

    content = CLIPS + "/" + clip_id + "/content"
    assert client.put(content, headers={**headers, "Content-Type": "video/webm"},
                      content=padded_webm()).status_code == 410
    assert client.get(CLIPS + "/" + clip_id, headers=headers).status_code == 410
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        row = connection.execute(text("""
            SELECT state, unavailable_reason, content FROM rafiq_fixture.clips WHERE id = :id
        """), {"id": clip_id}).mappings().one()
    assert row["state"] == "unavailable"
    assert row["unavailable_reason"] == "expired"
    assert row["content"] is None


def test_upload_retry_converges_and_conflicting_bytes_are_rejected(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)
    clip_id = str(uuid4())
    assert client.put(CLIPS + "/" + clip_id, headers=headers,
                      json=clip_registration(incident_id, consent["revision"])).status_code == 201

    content = CLIPS + "/" + clip_id + "/content"
    media_headers = {**headers, "Content-Type": "video/webm"}
    first = client.put(content, headers=media_headers, content=padded_webm(10))
    replay = client.put(content, headers=media_headers, content=padded_webm(10))
    conflict = client.put(content, headers=media_headers, content=padded_webm(9.9))

    assert first.status_code == 200
    assert first.json()["state"] == "available"
    assert replay.status_code == 200
    assert replay.json() == first.json()
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "clip_conflict"


def test_local_byte_quota_marks_new_clip_unavailable_without_charging_it(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)

    for _ in range(5):
        body = clip_registration(incident_id, consent["revision"], byteLength=20_000_000)
        created = client.put(CLIPS + "/" + str(uuid4()), headers=headers, json=body)
        assert created.status_code == 201
        assert created.json()["state"] == "pending"

    over = client.put(CLIPS + "/" + str(uuid4()), headers=headers,
                      json=clip_registration(incident_id, consent["revision"], byteLength=1))
    still_over = client.put(CLIPS + "/" + str(uuid4()), headers=headers,
                            json=clip_registration(incident_id, consent["revision"], byteLength=1))
    assert over.status_code == 201
    assert over.json()["state"] == "unavailable"
    assert over.json()["unavailableReason"] == "storageLimit"
    assert still_over.status_code == 201
    assert still_over.json()["unavailableReason"] == "storageLimit"


def test_local_clip_count_limit_marks_new_clip_unavailable(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)

    for _ in range(20):
        body = clip_registration(incident_id, consent["revision"], durationMs=1, byteLength=1)
        assert client.put(CLIPS + "/" + str(uuid4()), headers=headers, json=body).status_code == 201

    over = client.put(CLIPS + "/" + str(uuid4()), headers=headers,
                      json=clip_registration(incident_id, consent["revision"], durationMs=1, byteLength=1))
    assert over.status_code == 201
    assert over.json()["state"] == "unavailable"
    assert over.json()["unavailableReason"] == "storageLimit"


def test_concurrent_identical_uploads_publish_once(accounts, published_conditions):
    client, session, engine = accounts
    subject, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)
    clip_id = str(uuid4())
    assert client.put(CLIPS + "/" + clip_id, headers=headers,
                      json=clip_registration(incident_id, consent["revision"])).status_code == 201

    content = CLIPS + "/" + clip_id + "/content"
    media_headers = {**headers, "Content-Type": "video/webm"}
    payload = padded_webm()
    with ThreadPoolExecutor(max_workers=2) as callers:
        responses = list(callers.map(
            lambda _: client.put(content, headers=media_headers, content=payload), range(2)
        ))

    assert [response.status_code for response in responses] == [200, 200]
    assert responses[0].json() == responses[1].json()
    assert responses[0].json()["state"] == "available"
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        published = connection.execute(text("""
            SELECT count(*) FROM rafiq_fixture.clips
            WHERE id = :id AND state = 'available' AND published_at IS NOT NULL
        """), {"id": clip_id}).scalar_one()
    assert published == 1


def test_concurrent_publications_enforce_public_quota_once(accounts, published_conditions, monkeypatch):
    from fixture import clips as clip_module

    client, session, engine = accounts
    subject, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id = str(uuid4())
    register_incident(client, headers, session_id, incident_id)
    clip_ids = [str(uuid4()), str(uuid4())]
    for clip_id in clip_ids:
        assert client.put(CLIPS + "/" + clip_id, headers=headers,
                          json=clip_registration(incident_id, consent["revision"])).status_code == 201

    payload = padded_webm()
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        used = connection.execute(text("""
            SELECT coalesce(sum(byte_length), 0) FROM rafiq_fixture.clips
            WHERE deleted_at IS NULL AND state = 'available'
        """)).scalar_one()
    monkeypatch.setattr(clip_module, "PUBLIC_QUOTA_BYTES", used + len(payload))

    media_headers = {**headers, "Content-Type": "video/webm"}
    with ThreadPoolExecutor(max_workers=2) as callers:
        responses = list(callers.map(
            lambda clip_id: client.put(CLIPS + "/" + clip_id + "/content",
                                       headers=media_headers, content=payload),
            clip_ids,
        ))

    assert sorted(response.status_code for response in responses) == [200, 413]
    assert [response.json().get("state") for response in responses].count("available") == 1
    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        rows = connection.execute(text("""
            SELECT state FROM rafiq_fixture.clips WHERE id = ANY(CAST(:ids AS uuid[]))
        """), {"ids": clip_ids}).scalars().all()
        total = connection.execute(text("""
            SELECT coalesce(sum(byte_length), 0) FROM rafiq_fixture.clips
            WHERE deleted_at IS NULL AND state = 'available'
        """)).scalar_one()
    assert sorted(rows) == ["available", "pending"]
    assert total <= used + len(payload)
