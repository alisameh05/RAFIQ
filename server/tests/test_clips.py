from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import text

from test_accounts import ACCOUNT, accounts, published_conditions
from test_sync import registration, sync_item


CLIPS = "/api/v1/clips"
VERSIONS = {"catalog": "fixture-catalog-1", "model": "fixture-model-1", "policy": "fixture-policy-1"}
CLIP_BEHAVIOR = "drowsiness"


def admitted_session(client, headers, *, consent="consent-0", recording=True):
    session_id = str(uuid4())
    device_id = session_id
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


def register_incident(client, headers, session_id, incident_id, behaviors=(CLIP_BEHAVIOR,), *, durable=True):
    if durable:
        key = registration(session_id, key_id=session_id)
        assert client.put("/api/v1/device-keys", headers=headers, json=key).status_code == 200
        item = {**sync_item(incident_id, versions=VERSIONS), "kind": "incident"}
        sync = client.put(f"/api/v1/sessions/{session_id}/sync", headers=headers,
                          json={"keyId": key["keyId"], "items": [item]})
        assert sync.status_code == 200
        assert sync.json()["receipts"][0]["status"] in ("committed", "duplicate")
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


def ebml(tag, payload):
    width = max(1, ((len(payload) + 1).bit_length() + 6) // 7)
    size = (len(payload) | (1 << (width * 7))).to_bytes(width)
    return tag.to_bytes((tag.bit_length() + 7) // 8) + size + payload


def valid_webm(duration_seconds=10):
    from struct import pack

    header = ebml(0x1A45DFA3, ebml(0x4282, b"webm"))
    info = ebml(0x1549A966, ebml(0x4489, pack(">d", duration_seconds * 1000)))
    track = ebml(0xAE, ebml(0xD7, b"\x01") + ebml(0x83, b"\x01") + ebml(0x86, b"V_VP8"))
    keyframe = b"\x81\x00\x00\x80\x00\x00\x00\x9d\x01\x2a\x20\x00\x20\x00"
    cluster = ebml(0x1F43B675, ebml(0xE7, b"\x00") + ebml(0xA3, keyframe))
    return header + b"\x18\x53\x80\x67\xff" + info + ebml(0x1654AE6B, track) + cluster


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
    padding = byte_length - len(payload) - 4
    result = payload + ebml(0xEC, b"\x00" * padding)
    assert len(result) == byte_length
    return result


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

    payload = padded_webm()
    uploaded = client.put(CLIPS + "/" + clip_id + "/content", headers={**headers, "Content-Type": "video/webm"},
                         content=payload)
    assert uploaded.status_code == 200
    assert uploaded.json()["state"] == "available"


def test_playback_rechecks_ownership_before_returning_range_headers(accounts, published_conditions):
    client, session, _ = accounts
    subject, headers = session()
    _, other = session()
    for driver in (headers, other):
        assert client.put(ACCOUNT + "/controlled-use", headers=driver,
                          json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id, clip_id = str(uuid4()), str(uuid4())
    register_incident(client, headers, session_id, incident_id, ("drowsiness", "phoneUse"))
    clip = f"{CLIPS}/{clip_id}"
    path = clip + "/content"
    payload = padded_webm()
    assert client.put(clip, headers=headers, json=clip_registration(incident_id, consent["revision"])).status_code == 201
    assert client.get(path, headers={**headers, "Range": "bytes=999999-"}).status_code == 409
    assert client.put(path, headers={**headers, "Content-Type": "video/webm"}, content=payload).status_code == 200

    for header, status, expected, content_range in (
        (None, 200, payload, None),
        ("bytes=3-21", 206, payload[3:22], "bytes 3-21/128000"),
        ("bytes=-9", 206, payload[-9:], "bytes 127991-127999/128000"),
        ("bytes=127999-999999", 206, payload[-1:], "bytes 127999-127999/128000"),
        ("bytes=127999-", 206, payload[-1:], "bytes 127999-127999/128000"),
    ):
        response = client.get(path, headers={**headers, **({"Range": header} if header else {})})
        assert (response.status_code, response.content) == (status, expected)
        assert response.headers.get("Content-Range") == content_range
        assert response.headers["Cache-Control"] == "private, no-store"
        assert response.headers["Content-Type"] == "video/webm"
        assert response.headers["Accept-Ranges"] == "bytes"
        assert int(response.headers["Content-Length"]) == len(expected)

    for header in ("bytes=128000-", "bytes=-0", "bytes=20-10", "bytes=0-1,3-4", "things=0-1", "broken"):
        response = client.get(path, headers={**headers, "Range": header})
        assert response.status_code == 416
        assert response.headers["Content-Range"] == "bytes */128000"
        assert response.headers["Cache-Control"] == "private, no-store"
    for driver, status in ((other, 404), ({}, 401)):
        response = client.get(path, headers={**driver, "Range": "bytes=999999-"})
        assert response.status_code == status
        assert "Content-Range" not in response.headers and "Accept-Ranges" not in response.headers
        assert b"128000" not in response.content

    client.app.state.synthetic_users[subject]["banned"] = True
    response = client.get(path, headers={**headers, "Range": "bytes=999999-"})
    assert response.status_code == 403
    assert "Content-Range" not in response.headers
    client.app.state.synthetic_users[subject]["banned"] = False
    assert client.delete(clip, headers=headers).status_code == 204
    response = client.get(path, headers={**headers, "Range": "bytes=999999-"})
    assert response.status_code == 404
    assert "Content-Range" not in response.headers


def test_library_intersects_scope_and_keeps_exact_capture_cursor(accounts, published_conditions):
    client, identity, engine = accounts
    subject, headers = identity()
    _, other = identity()
    for driver in (headers, other):
        assert client.put(ACCOUNT + "/controlled-use", headers=driver,
                          json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    initial = client.get(CLIPS, headers=headers)
    assert initial.json() == {"items": [], "nextCursor": None, "hasClipHistory": False}
    consent = enable_recording(client, headers)
    first_session = admitted_session(client, headers, consent=consent["revision"])
    second_session = admitted_session(client, headers, consent=consent["revision"])
    begin = (datetime.now(timezone.utc) - timedelta(minutes=1)).replace(microsecond=123400)
    end = begin + timedelta(microseconds=1000)
    # Register against current time, then seed precise capture dates in the durable private store.
    incidents = {}

    def seed(source, when, behaviors, *, uploaded=False):
        incident_id, clip_id = str(uuid4()), str(uuid4())
        register_incident(client, headers, source, incident_id, behaviors)
        route = f"/api/v1/sessions/{source}/incidents/{incident_id}"
        assert client.put(route, params={"startMs": 500}, headers=headers).status_code == 200
        path = f"{CLIPS}/{clip_id}"
        body = clip_registration(incident_id, consent["revision"], truncated=uploaded)
        assert client.put(path, headers=headers, json=body).status_code == 201
        if uploaded:
            assert client.put(path + "/content", headers={**headers, "Content-Type": "video/webm"},
                              content=padded_webm()).status_code == 200
        with engine.begin() as connection:
            connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                               {"subject": subject})
            connection.execute(text("UPDATE rafiq_fixture.clips SET captured_at = :when WHERE id = :id"),
                               {"when": when, "id": clip_id})
        incidents[clip_id] = incident_id
        return clip_id

    pair = ("drowsiness", "phoneUse")
    seed(first_session, begin - timedelta(microseconds=1), pair)
    oldest = seed(first_session, begin, pair)
    tied = [seed(first_session, end - timedelta(microseconds=1), pair, uploaded=True) for _ in range(2)]
    seed(first_session, end, pair)
    seed(first_session, begin, ("drowsiness",))
    seed(second_session, begin, pair)
    scope = {"from": begin.isoformat(), "before": end.isoformat(), "sessionId": first_session,
             "behavior": "phoneUse", "limit": 1}
    cursor = None
    order = sorted(tied, reverse=True) + [oldest]
    for expected in order:
        params = {**scope, **({"cursor": cursor} if cursor else {})}
        page = client.get(CLIPS, headers=headers, params=params)
        assert page.status_code == 200, page.content
        assert page.headers["Cache-Control"] == "private, no-store"
        body = page.json()
        assert body["hasClipHistory"] is True
        assert len(body["items"]) == 1
        item = body["items"][0]
        assert item["clipId"] == expected and item["behaviors"] == list(pair)
        assert item["incidentStartedAt"] < item["incidentEndedAt"]
        assert item["truncated"] is (expected in tied)
        assert item["state"] == ("available" if expected in tied else "pending")
        cursor = body["nextCursor"]
        if cursor:
            assert client.get(CLIPS, headers=other, params={**scope, "cursor": cursor}).status_code == 422
            assert client.get(CLIPS, headers=headers,
                              params={**scope, "behavior": "drowsiness", "cursor": cursor}).status_code == 422
    assert cursor is None
    assert client.get(CLIPS, headers=other, params=scope).json()["items"] == []
    incident_path = f"/api/v1/sessions/{first_session}/incidents/{incidents[tied[0]]}/clip"
    assert client.get(incident_path, headers=headers).json()["clipId"] == tied[0]
    assert client.get(incident_path, headers=other).status_code == 404
    assert client.get(incident_path.replace(first_session, second_session), headers=headers).status_code == 404

    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        connection.execute(text("UPDATE rafiq_fixture.clips SET expires_at = now() WHERE id = :id"),
                           {"id": tied[0]})
    expired = client.get(f"{CLIPS}/{tied[0]}/content", headers={**headers, "Range": "bytes=999999-"})
    assert expired.status_code == 404 and "Content-Range" not in expired.headers
    assert client.get(incident_path, headers=headers).status_code == 404

    with engine.begin() as connection:
        connection.execute(text("SELECT set_config('rafiq.driver_subject', :subject, true)"),
                           {"subject": subject})
        connection.execute(text("""
            UPDATE rafiq_fixture.sessions SET started_at = now() - interval '92 days',
                ended_at = now() - interval '91 days', state = 'ended' WHERE id = :id
        """), {"id": first_session})
    parent_expired = client.get(f"{CLIPS}/{tied[1]}/content", headers={**headers, "Range": "bytes=999999-"})
    assert parent_expired.status_code == 404 and "Content-Range" not in parent_expired.headers
    assert client.get(CLIPS, headers=headers, params=scope).json()["items"] == []


def test_media_parser_rejects_fake_container_audio_and_duration_mismatch():
    from fixture.clips import validate_webm
    assert validate_webm(valid_webm(10), 10000)
    assert validate_webm(valid_webm(30), 30000)
    assert not validate_webm(valid_webm(10).replace(b"V_VP8", b"A_AAC"), 10000)
    assert not validate_webm(valid_webm(10), 20000)
    # A declared 30-second clip cannot smuggle in a slightly longer container.
    assert not validate_webm(valid_webm(30.1), 30000)
    assert not validate_webm(b"not-a-webm", 10000)
    assert not validate_webm(valid_webm(10)[:-1], 10000)
    sample = valid_webm(10)
    audio = ebml(0xAE, ebml(0xD7, b"\x02") + ebml(0x83, b"\x02") + ebml(0x86, b"A_OPUS"))
    video_track = ebml(0xAE, ebml(0xD7, b"\x01") + ebml(0x83, b"\x01") + ebml(0x86, b"V_VP8"))
    assert not validate_webm(sample.replace(ebml(0x1654AE6B, video_track),
                                            ebml(0x1654AE6B, video_track + audio)), 10000)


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

    session_id = admitted_session(client, headers, consent=consent["revision"])
    register_incident(client, headers, session_id, incident_id, durable=False)
    pending = client.put(CLIPS + "/" + clip_id, headers=headers,
                         json=clip_registration(incident_id, consent["revision"]))
    assert pending.status_code == 409 and pending.json()["code"] == "incident_pending"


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
    conflict = client.put(content, headers=media_headers, content=padded_webm()[:-1] + b"\x01")

    assert first.status_code == 200
    assert first.json()["state"] == "available"
    assert replay.status_code == 200
    assert replay.json() == first.json()
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "clip_conflict"


def test_clip_requires_granted_session_with_matching_revision(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    started = admitted_session(client, headers, consent=consent["revision"], recording=False)
    incident = str(uuid4())
    register_incident(client, headers, started, incident)
    response = client.put(CLIPS + "/" + str(uuid4()), headers=headers,
                          json=clip_registration(incident, consent["revision"]))
    assert response.status_code == 409
    assert response.json()["code"] == "recording_consent_changed"

    active = admitted_session(client, headers, consent=consent["revision"])
    incident = str(uuid4())
    register_incident(client, headers, active, incident, ("phoneUse",))
    response = client.put(CLIPS + "/" + str(uuid4()), headers=headers,
                          json=clip_registration(incident, consent["revision"]))
    assert response.status_code == 409
    assert response.json()["code"] == "recording_category_changed"


def test_registration_replay_fences_withdrawal_and_preserves_the_rejected_outcome(accounts, published_conditions):
    client, session, _ = accounts
    _, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    incident_id, clip_id = str(uuid4()), str(uuid4())
    register_incident(client, headers, session_id, incident_id)
    body = clip_registration(incident_id, consent["revision"])
    assert client.put(CLIPS + "/" + clip_id, headers=headers, json=body).status_code == 201

    withdrawn = client.put("/api/v1/recording-consent", headers=headers, json={
        "expectedRevision": consent["revision"],
        "settings": {**consent["settings"], "enabled": False},
    })
    assert withdrawn.status_code == 200
    replay = client.put(CLIPS + "/" + clip_id, headers=headers, json=body)
    assert replay.status_code == 200
    assert replay.json()["state"] == "unavailable"
    assert replay.json()["unavailableReason"] == "revoked"
    enable_recording(client, headers)
    assert client.get(CLIPS + "/" + clip_id, headers=headers).json() == replay.json()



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


def test_concurrent_publications_enforce_initial_quota_once(accounts, published_conditions, monkeypatch):
    from fixture import clips as clip_module

    client, session, engine = accounts
    subject, headers = session()
    assert client.put(ACCOUNT + "/controlled-use", headers=headers,
                      json={"version": "controlled-use-1", "accepted": True}).status_code == 200
    consent = enable_recording(client, headers)
    session_id = admitted_session(client, headers, consent=consent["revision"])
    clip_ids = [str(uuid4()), str(uuid4())]
    for clip_id in clip_ids:
        incident_id = str(uuid4())
        register_incident(client, headers, session_id, incident_id)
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
    monkeypatch.setattr(clip_module, "INITIAL_QUOTA_BYTES", used + len(payload))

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
    assert sorted(rows) == ["available", "unavailable"]
    assert total <= used + len(payload)
