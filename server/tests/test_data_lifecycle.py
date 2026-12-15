import asyncio
from datetime import datetime, timedelta, timezone
import json
from time import monotonic
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import text

from fixture.database import engine_for
from test_accounts import ACCOUNT, CALLBACK, accounts, published_conditions, sign_delivery
from test_clips import CLIPS, admitted_session, clip_registration, enable_recording, padded_webm, register_incident
from test_sessions import SESSIONS, admitted_driver, start_body


def test_delete_scopes_are_durable_and_owner_bound(accounts, published_conditions):
    client, identity, _ = accounts
    driver, _ = admitted_driver(client, identity)
    other, _ = admitted_driver(client, identity)
    survivor = admitted_session(client, other, recording=False)
    revision = enable_recording(client, driver)["revision"]
    session = admitted_session(client, driver, consent=revision)
    session_path = f"{SESSIONS}/{session}"
    incident, clip = str(uuid4()), str(uuid4())
    register_incident(client, driver, session, incident)
    clip_path = f"{CLIPS}/{clip}"
    registration = clip_registration(incident, revision)
    assert client.put(clip_path, headers=driver, json=registration).status_code == 201
    upload = {**driver, "Content-Type": "video/webm"}
    assert client.put(clip_path + "/content", headers=upload, content=padded_webm()).status_code == 200

    assert client.delete(clip_path, headers=other).status_code == 404
    for _ in range(2):
        assert client.delete(clip_path, headers=driver).status_code == 204
    assert client.get(session_path, headers=driver).status_code == 200
    assert client.get(session_path + "/sync", headers=driver).json()["durableItemIds"] == [incident]
    blocked = client.get(clip_path + "/content", headers={**driver, "Range": "bytes=999999-"})
    assert blocked.status_code == 404 and "Content-Range" not in blocked.headers
    assert client.put(clip_path, headers=driver, json=registration).status_code == 404

    assert client.delete(session_path, headers=other).status_code == 404
    for _ in range(2):
        assert client.delete(session_path, headers=driver).status_code == 204
    for suffix in ("", "/sync", "/analytics"):
        assert client.get(session_path + suffix, headers=driver).status_code == 404
    assert client.get(SESSIONS, headers=driver).json()["items"] == []

    first = client.delete(ACCOUNT, headers=driver)
    assert first.status_code == 202 and first.json() == {"state": "accessRevoked"}
    assert client.get(ACCOUNT, headers=driver).status_code == 401
    assert client.get(ACCOUNT + "/deletion", headers=driver).json() == first.json()
    assert client.delete(ACCOUNT, headers=driver).json() == first.json()
    assert client.get(f"{SESSIONS}/{survivor}", headers=other).status_code == 200


def test_account_deletion_withdraws_the_registered_email_from_staff_lookup(accounts, published_conditions):
    """A returning driver reuses an email while the deleted account still awaits its purge."""
    from fixture.lifecycle_operator import begin_recovery, reopen_reads, replay_batch

    client, identity, _ = accounts
    operator = published_conditions
    email = f"returning-{uuid4().hex}@example.net"
    _, deleted_headers = identity(email=email)
    deleted = client.get(ACCOUNT, headers=deleted_headers).json()["accountId"]
    assert client.delete(ACCOUNT, headers=deleted_headers).status_code == 202
    _, returning_headers = identity(email=email)
    returning = client.get(ACCOUNT, headers=returning_headers).json()["accountId"]

    def staff_matches():
        with engine_for("admin_support").connect() as connection:
            return [str(account) for account in connection.execute(text("""
                SELECT account_id FROM rafiq_fixture.m01_support_accounts WHERE lower(registered_email) = :email
            """), {"email": email}).scalars()]

    assert staff_matches() == [returning]

    # A snapshot taken before the deletion brings the email back until the journal replays.
    with operator.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.driver_accounts SET registered_email = :email, email_verified = true WHERE id = :id
        """), {"email": email, "id": deleted})
    begin_recovery(operator)
    while replay_batch(operator):
        pass
    reopen_reads(operator)
    assert staff_matches() == [returning]


def test_restore_replays_after_interruption_and_retries_active_purge(accounts, published_conditions, tmp_path):
    """A separate synthetic snapshot restores actual clip bytes while the journal stays current."""
    from fixture.lifecycle_operator import begin_recovery, purge_batch, reopen_reads, replay_batch

    client, identity, _ = accounts
    operator = published_conditions
    subject, credentials = identity()
    driver, owner = admitted_driver(client, lambda: (subject, credentials))
    other, _ = admitted_driver(client, identity)
    revision = enable_recording(client, driver)["revision"]
    other_revision = enable_recording(client, other)["revision"]

    def hosted(headers, consent):
        session_id = admitted_session(client, headers, consent=consent)
        incident, clip_id = str(uuid4()), str(uuid4())
        register_incident(client, headers, session_id, incident)
        body = clip_registration(incident, consent)
        path = f"{CLIPS}/{clip_id}"
        assert client.put(path, headers=headers, json=body).status_code == 201
        assert client.put(path + "/content", headers={**headers, "Content-Type": "video/webm"},
                          content=padded_webm()).status_code == 200
        return session_id, incident, clip_id, body

    removed_session, removed_incident, removed, registration = hosted(driver, revision)
    expiry_session, _, expired, _ = hosted(driver, revision)
    _, _, survivor, _ = hosted(other, other_revision)
    aged_session = str(uuid4())
    aged_path = f"{SESSIONS}/{aged_session}"
    anchored_end = datetime.now(timezone.utc) - timedelta(days=90)
    assert client.put(aged_path, headers=driver,
                      json=start_body(device=aged_session,
                                      startedAt=(anchored_end - timedelta(minutes=1)).isoformat())).status_code == 201
    link = str(uuid4())
    backup = tmp_path / "synthetic-restore.json"
    snapshot_at = datetime.now(timezone.utc)
    with operator.begin() as connection:
        connection.execute(text("""
            INSERT INTO rafiq_fixture.workspace_links (id, driver_id, expires_at)
            VALUES (:id, :owner, statement_timestamp() + interval '1 hour')
        """), {"id": link, "owner": owner})
        snapshot = {"clips": connection.execute(text("""
            SELECT row_to_json(c) FROM rafiq_fixture.clips c WHERE id IN (:removed, :expired, :survivor)
        """), {"removed": removed, "expired": expired, "survivor": survivor}).scalars().all()}
        for table, condition in (
            ("sessions", "id IN (:session, :aged)"), ("session_incidents", "session_id = :session"),
            ("session_items", "session_id = :session"),
        ):
            snapshot[table] = connection.execute(text(f"""
                SELECT row_to_json(record) FROM rafiq_fixture.{table} record WHERE {condition}
            """), {"session": removed_session, "aged": aged_session}).scalars().all()
    backup.write_text(json.dumps(snapshot), encoding="utf-8")
    assert backup.stat().st_size > 3 * len(padded_webm())

    assert client.get(f"{ACCOUNT}/links/{link}", headers=driver).status_code == 200
    assert client.delete(f"{SESSIONS}/{removed_session}", headers=driver).status_code == 204
    with operator.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.clips SET captured_at = statement_timestamp() - interval '168 hours' + interval '30 seconds',
                expires_at = statement_timestamp() + interval '30 seconds' WHERE id = :id
        """), {"id": expired})
    assert client.get(f"{CLIPS}/{expired}/content", headers=driver).content == padded_webm()
    with operator.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.clips SET captured_at = statement_timestamp() - interval '168 hours',
                expires_at = statement_timestamp() WHERE id = :id
        """), {"id": expired})
        connection.execute(text("""
            UPDATE rafiq_fixture.workspace_links SET deleted_at = clock_timestamp() WHERE id = :id
        """), {"id": link})
        connection.execute(text("""
            CREATE FUNCTION rafiq_fixture.dat03_fail_purge() RETURNS trigger
            LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic active-store fault'; END $$;
            CREATE TRIGGER dat03_fail_purge BEFORE DELETE ON rafiq_fixture.clips
            FOR EACH ROW EXECUTE FUNCTION rafiq_fixture.dat03_fail_purge();
        """))
    assert client.get(f"{CLIPS}/{expired}/content", headers=driver).status_code == 404
    try:
        assert purge_batch(operator)["failed"] >= 1
    finally:
        with operator.begin() as connection:
            connection.execute(text("""
                DROP TRIGGER dat03_fail_purge ON rafiq_fixture.clips;
                DROP FUNCTION rafiq_fixture.dat03_fail_purge();
            """))
    assert purge_batch(operator)["failed"] == 0
    # The old copy shows this session as active. Its later finalization is
    # already at the retention deadline and the purge sweep has not seen it.
    aged_incident = str(uuid4())
    register_incident(client, driver, aged_session, aged_incident)
    assert client.put(aged_path + "/finalization", headers=driver, json={
        "kind": "normal", "endedAt": (datetime.now(timezone.utc) - timedelta(days=90, seconds=-30)).isoformat(),
        "elapsedMs": 60_000, "requiredItemIds": [aged_incident],
    }).status_code == 200
    assert client.get(aged_path, headers=driver).status_code == 200
    with operator.begin() as connection:
        connection.execute(text("""
            UPDATE rafiq_fixture.sessions SET ended_at = statement_timestamp() - interval '2160 hours' WHERE id = :id
        """), {"id": aged_session})
    assert client.get(aged_path, headers=driver).status_code == 404

    # Keep the provider reachable but preserve the restriction in the durable lifecycle.
    user = client.app.state.synthetic_users[subject]
    provider_revision = user["updated_at"]
    user.update(banned=True, updated_at=provider_revision + 100)
    event, signature = sign_delivery(subject, "user.updated", provider_revision + 100, banned=True)
    assert client.post(CALLBACK, content=event, headers=signature).status_code == 200
    user.update(banned=False, updated_at=provider_revision + 200)

    recovery_point_seconds = (datetime.now(timezone.utc) - snapshot_at).total_seconds()
    recovered_at = monotonic()
    begin_recovery(operator)
    media = f"{CLIPS}/{survivor}/content"
    try:
        assert client.get(media, headers=other).status_code == 503
        with operator.begin() as connection:
            connection.execute(text("SELECT set_config('rafiq.lifecycle_replay', 'on', true)"))
            connection.execute(text("""
                DELETE FROM rafiq_fixture.driver_identity_lifecycle WHERE clerk_subject = :subject
            """), {"subject": subject})
            connection.execute(text("DELETE FROM rafiq_fixture.session_incidents WHERE session_id = :id"),
                               {"id": aged_session})
            connection.execute(text("DELETE FROM rafiq_fixture.sessions WHERE id = :id"), {"id": aged_session})
            # Restore the older session and media, including the still-eligible control.
            restored = json.loads(backup.read_text(encoding="utf-8"))
            for table in ("sessions", "session_incidents", "session_items", "clips"):
                for row in restored[table]:
                    connection.execute(text(f"""
                        INSERT INTO rafiq_fixture.{table}
                        SELECT * FROM json_populate_record(NULL::rafiq_fixture.{table}, CAST(:row AS json))
                        ON CONFLICT DO NOTHING
                    """), {"row": json.dumps(row)})
            connection.execute(text("""
                INSERT INTO rafiq_fixture.workspace_links (id, driver_id, expires_at)
                VALUES (:id, :owner, clock_timestamp() + interval '1 hour')
            """), {"id": link, "owner": owner})
        assert replay_batch(operator, limit=1) == 1
        with pytest.raises(RuntimeError, match="Finish lifecycle replay"):
            reopen_reads(operator)
        assert client.get(media, headers=other).status_code == 503
        while replay_batch(operator, limit=2):
            pass
        assert client.get(media, headers=other).status_code == 503
    finally:
        while replay_batch(operator, limit=100):
            pass
        reopen_reads(operator)
    assert monotonic() - recovered_at < 15 * 60
    assert recovery_point_seconds < 5 * 60
    assert client.get(media, headers=other).content == padded_webm()
    assert client.get(ACCOUNT, headers=driver).json()["code"] == "account_restricted"

    event, signature = sign_delivery(subject, "user.updated", provider_revision + 200)
    assert client.post(CALLBACK, content=event, headers=signature).status_code == 200
    _, fresh = identity(subject=subject, created_at=provider_revision + 201)
    assert client.get(f"{ACCOUNT}/links/{link}", headers=fresh).status_code == 404
    assert client.get(f"{SESSIONS}/{removed_session}", headers=fresh).status_code == 404
    assert client.get(aged_path, headers=fresh).status_code == 404
    assert client.put(f"{SESSIONS}/{removed_session}/sync", headers=fresh, json={
        "keyId": removed_session, "items": []
    }).status_code == 404
    assert client.put(f"{CLIPS}/{removed}", headers=fresh, json=registration).status_code == 404
    assert client.get(f"{CLIPS}/{removed}/content", headers=fresh).status_code == 404
    assert client.get(f"{CLIPS}/{expired}/content", headers=fresh).status_code == 404
    assert client.get(f"{SESSIONS}/{expiry_session}", headers=fresh).status_code == 200
    assert client.get(f"{SESSIONS}/{removed_session}/incidents/{removed_incident}/clip", headers=fresh).status_code == 404
    outcome = purge_batch(operator)
    assert outcome["failed"] == 0 and outcome["overdue"] == 0
    with operator.begin() as connection:
        evidence = connection.execute(text("""
            SELECT purge_attempts, active_purged_at <= deadline
            FROM rafiq_fixture.lifecycle_events
            WHERE kind = 'clip' AND reference = :id
        """), {"id": expired}).one()
        assert evidence[0] >= 3 and evidence[1]
        assert not connection.execute(text("SELECT 1 FROM rafiq_fixture.clips WHERE id = :id"),
                                      {"id": expired}).first()
    backup.unlink()
    assert not backup.exists()
    print(f"DAT-03 synthetic restore: RTO={monotonic() - recovered_at:.2f}s, RPO={recovery_point_seconds:.2f}s")


@pytest.mark.parametrize("interruption", ["withdraw", "delete_clip", "delete_session", "expire"])
def test_in_flight_body_cannot_publish_after_lifecycle_change(accounts, published_conditions, interruption):
    client, identity, _ = accounts
    driver, owner = admitted_driver(client, identity)
    consent = enable_recording(client, driver)
    session_id = admitted_session(client, driver, consent=consent["revision"])
    incident, clip = str(uuid4()), str(uuid4())
    register_incident(client, driver, session_id, incident)
    path = f"{CLIPS}/{clip}"
    body = clip_registration(incident, consent["revision"])
    assert client.put(path, headers=driver, json=body).status_code == 201
    data = padded_webm()

    async def interrupted_upload():
        staged = asyncio.Event()
        resume = asyncio.Event()

        async def chunks():
            yield data[:4096]
            staged.set()
            await resume.wait()
            yield data[4096:]

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=client.app), base_url="http://testserver") as api:
            upload = asyncio.create_task(api.put(path + "/content",
                                                 headers={**driver, "Content-Type": "video/webm"}, content=chunks()))
            try:
                await asyncio.wait_for(staged.wait(), 5)
                expected = await asyncio.to_thread(change_authority)
            finally:
                resume.set()
                result = await asyncio.wait_for(upload, 5)
            assert result.status_code == expected

    def change_authority():
        if interruption == "withdraw":
            assert client.put("/api/v1/recording-consent", headers=driver, json={
                "expectedRevision": consent["revision"],
                "settings": {**consent["settings"], "enabled": False},
            }).status_code == 200
            return 409
        if interruption == "expire":
            with published_conditions.begin() as connection:
                connection.execute(text("""
                    UPDATE rafiq_fixture.clips SET captured_at = clock_timestamp() - interval '24 hours' + interval '30 seconds',
                        expires_at = clock_timestamp() + interval '30 seconds' WHERE id = :clip AND driver_id = :owner
                """), {"clip": clip, "owner": owner})
            assert client.get(path, headers=driver).json()["state"] == "pending"
            with published_conditions.begin() as connection:
                connection.execute(text("""
                    UPDATE rafiq_fixture.clips SET expires_at = clock_timestamp()
                    WHERE id = :clip AND driver_id = :owner
                """), {"clip": clip, "owner": owner})
            return 410
        target = path if interruption == "delete_clip" else f"{SESSIONS}/{session_id}"
        assert client.delete(target, headers=driver).status_code == 204
        return 404

    asyncio.run(interrupted_upload())
    playback = client.get(path + "/content", headers=driver)
    assert playback.status_code == 404 and playback.headers["content-type"] == "application/problem+json"
