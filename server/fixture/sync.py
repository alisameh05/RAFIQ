"""MON-05 fixture record encryption, key custody, sync receipts and owner-scoped state."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timezone
import json
import math
from typing import Annotated, Literal
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap, aes_key_unwrap
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlalchemy.exc import IntegrityError

from fixture.database import DATASET_ROWS_SCHEMA_REVISIONS, schema_revision
from fixture.sessions import Label, SessionProblem, Uuid, Versions, owned_session

Token = Annotated[str, Field(min_length=32, max_length=8192)]
ItemKind = Literal[
    "observationInterval", "measurement", "detection",
    "incident", "warning", "warningAcknowledgment", "datasetRecord",
]
DATASET_BEHAVIORS = frozenset(("Normal", "Drowsy", "Distracted", "Using Phone", "Eating", "Drinking"))
DATASET_HEAD_POSES = frozenset(("Forward", "Down/Side", "Left", "Right"))
DATASET_ALERTS = frozenset(("ON", "OFF"))
# Fixture-only symmetric wrap key shared with the browser seam. This is not a
# production custody design and never appears in private record payloads.
FIXTURE_WRAP_KEY = b"rafiq-fixture-wrap-key-000000001"


class WrappedKey(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    keyId: Uuid
    deviceId: Uuid
    keyVersion: Label
    algorithm: Literal["aes-kw-fixture"]
    wrappedKey: Token

    @field_validator("wrappedKey")
    @classmethod
    def require_base64url(cls, value: str) -> str:
        if any(character not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for character in value):
            raise ValueError("wrappedKey must be base64url")
        return value


class KeyUnwrap(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    keyId: Uuid
    deviceId: Uuid
    keyVersion: Label
    algorithm: Literal["aes-kw-fixture"]
    wrappedKey: Token

    @field_validator("wrappedKey")
    @classmethod
    def require_base64url(cls, value: str) -> str:
        if any(character not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for character in value):
            raise ValueError("wrappedKey must be base64url")
        return value


class SyncItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    itemId: Uuid
    kind: ItemKind
    schemaVersion: Literal["local-item-1"]
    versions: Versions
    payload: Token
    endMs: Annotated[int, Field(ge=0)] | None = None

    @field_validator("payload")
    @classmethod
    def require_base64url(cls, value: str) -> str:
        if any(character not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for character in value):
            raise ValueError("payload must be base64url")
        return value


class SyncBatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    keyId: Uuid
    items: list[SyncItem] = Field(max_length=100)
    ending: bool = False


def decode_token(value: str) -> bytes:
    return urlsafe_b64decode(value + "=" * (-len(value) % 4))


def encode_token(value: bytes) -> str:
    return urlsafe_b64encode(value).decode().rstrip("=")


def wrapped_key_response(row) -> dict:
    return {
        "keyId": str(row["id"]),
        "deviceId": str(row["device_id"]),
        "keyVersion": row["key_version"],
        "algorithm": row["algorithm"],
        "wrappedKey": row["wrapped_key"],
    }


def receipt_response(row) -> dict:
    return {
        "itemId": str(row["item_id"]),
        "status": row["status"],
        "detail": row["detail"],
        "durableAt": row["durable_at"].isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


def conflict_response(item_id: UUID, detail: str) -> dict:
    return {
        "itemId": str(item_id), "status": "conflict", "detail": detail,
        "durableAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


def prior_items(connection: Connection, item_ids: list[UUID]) -> dict[UUID, dict]:
    if not item_ids:
        return {}
    rows = connection.execute(text("""
        SELECT i.session_id, i.driver_id, r.status, i.item_id, r.durable_at, r.detail,
               i.payload, i.kind, i.schema_version, i.versions, i.end_ms
        FROM rafiq_fixture.sync_receipts r
        JOIN rafiq_fixture.session_items i USING (item_id, session_id, driver_id)
        WHERE i.item_id = ANY(:ids)
    """), {"ids": item_ids}).mappings().all()
    return {row["item_id"]: dict(row) for row in rows}


def classify_prior_item(row, item: SyncItem, owner: UUID, session_id: UUID) -> tuple[str, str | None]:
    if row["session_id"] != session_id or row["driver_id"] != owner:
        return "conflict", "A record ID belongs to another owner or session"
    if row["payload"] != item.payload:
        return "conflict", "A different payload was already committed for this ID"
    metadata_differs = (
        row["kind"] != item.kind
        or row["schema_version"] != item.schemaVersion
        or dict(row["versions"]) != item.versions.model_dump()
        or row["end_ms"] != item.endMs
    )
    if metadata_differs:
        return "conflict", "A different record was already committed for this ID"
    if row["status"] == "committed":
        return "duplicate", None
    return row["status"], row["detail"]


def prior_receipt_response(row, item: SyncItem, owner: UUID, session_id: UUID) -> dict:
    status, detail = classify_prior_item(row, item, owner, session_id)
    return {**receipt_response(row), "status": status, "detail": detail}


def store_device_key(connection: Connection, owner: UUID, wrapped: WrappedKey) -> dict:
    existing = connection.execute(text("""
        SELECT id, device_id, key_version, algorithm, wrapped_key FROM rafiq_fixture.device_keys
        WHERE driver_id = :owner AND device_id = :device
    """), {"owner": owner, "device": wrapped.deviceId}).mappings().one_or_none()
    if existing:
        if (existing["id"] != wrapped.keyId or existing["key_version"] != wrapped.keyVersion
                or existing["device_id"] != wrapped.deviceId
                or existing["algorithm"] != wrapped.algorithm
                or existing["wrapped_key"] != wrapped.wrappedKey):
            raise SessionProblem(409, "device_key_conflict", "A different key is already bound to this device")
        return wrapped_key_response(existing)
    try:
        with connection.begin_nested():
            inserted = connection.execute(text("""
                INSERT INTO rafiq_fixture.device_keys (id, driver_id, device_id, key_version, algorithm, wrapped_key)
                VALUES (:id, :owner, :device, :version, :algorithm, :wrapped)
                ON CONFLICT (id) DO NOTHING
                RETURNING id, device_id, key_version, algorithm, wrapped_key
            """), {
                "id": wrapped.keyId, "owner": owner, "device": wrapped.deviceId,
                "version": wrapped.keyVersion, "algorithm": wrapped.algorithm, "wrapped": wrapped.wrappedKey,
            }).mappings().one_or_none()
    except IntegrityError:
        inserted = None
    if inserted:
        return wrapped_key_response(inserted)
    current = connection.execute(text("""
        SELECT id, device_id, key_version, algorithm, wrapped_key FROM rafiq_fixture.device_keys
        WHERE driver_id = :owner AND device_id = :device
    """), {"owner": owner, "device": wrapped.deviceId}).mappings().one_or_none()
    if current:
        if (current["id"] != wrapped.keyId or current["key_version"] != wrapped.keyVersion
                or current["algorithm"] != wrapped.algorithm
                or current["wrapped_key"] != wrapped.wrappedKey):
            raise SessionProblem(409, "device_key_conflict", "A different key is already bound to this device")
        return wrapped_key_response(current)
    reused = connection.execute(text("""
        SELECT id, device_id, key_version, algorithm, wrapped_key FROM rafiq_fixture.device_keys
        WHERE id = :id AND driver_id = :owner
    """), {"id": wrapped.keyId}).mappings().one_or_none()
    if reused:
        raise SessionProblem(409, "device_key_conflict", "The key ID was reused with different inputs")
    raise SessionProblem(409, "device_key_conflict", "The key is already bound elsewhere")


def device_key(connection: Connection, owner: UUID, key_id: UUID) -> dict:
    row = connection.execute(text("""
        SELECT id, device_id, key_version, algorithm, wrapped_key FROM rafiq_fixture.device_keys
        WHERE id = :id AND driver_id = :owner
    """), {"id": key_id, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise SessionProblem(404, "resource_unavailable", "Device key unavailable")
    return wrapped_key_response(row)


def unwrap_device_key(connection: Connection, owner: UUID, request: KeyUnwrap) -> dict:
    row = connection.execute(text("""
        SELECT id, device_id, key_version, algorithm, wrapped_key FROM rafiq_fixture.device_keys
        WHERE id = :id AND driver_id = :owner
    """), {"id": request.keyId, "owner": owner}).mappings().one_or_none()
    if row is None:
        raise SessionProblem(404, "resource_unavailable", "Device key unavailable")
    if (row["device_id"] != request.deviceId or row["key_version"] != request.keyVersion
            or row["algorithm"] != request.algorithm or row["wrapped_key"] != request.wrappedKey):
        raise SessionProblem(409, "device_key_conflict", "The key binding does not match this driver")
    try:
        raw = aes_key_unwrap(FIXTURE_WRAP_KEY, decode_token(request.wrappedKey))
    except (InvalidUnwrap, ValueError):
        raise SessionProblem(409, "device_key_unavailable", "The wrapped key could not be recovered") from None
    return {
        "keyId": str(row["id"]), "deviceId": str(row["device_id"]),
        "keyVersion": row["key_version"], "algorithm": row["algorithm"],
        "dataKey": encode_token(raw),
    }


def unwrap_aes_gcm(wrapped_key: str) -> AESGCM | None:
    try:
        return AESGCM(aes_key_unwrap(FIXTURE_WRAP_KEY, decode_token(wrapped_key)))
    except (InvalidUnwrap, ValueError):
        return None


def decrypt_item_payload(
    aes_key: AESGCM, owner: UUID, session_id: UUID, device_id: UUID,
    key_id: UUID, item_id: UUID, encoded_payload: str,
) -> dict | None:
    try:
        envelope = json.loads(decode_token(encoded_payload))
        iv = decode_token(envelope["iv"])
        if len(iv) != 12:
            return None
        aad = json.dumps({
            "ownerId": str(owner),
            "sessionId": str(session_id),
            "deviceId": str(device_id),
            "keyId": str(key_id),
            "itemId": str(item_id),
        }, separators=(",", ":")).encode("utf-8")
        decoded = json.loads(aes_key.decrypt(iv, decode_token(envelope["ciphertext"]), aad))
    except (InvalidTag, ValueError, KeyError, TypeError):
        return None
    return decoded if isinstance(decoded, dict) else None


def parse_dataset_record_payload(
    wrapped_key: str, owner: UUID, session_id: UUID, device_id: UUID, key_id: UUID, item: SyncItem,
) -> dict | None:
    """Decrypt and validate a client-encrypted datasetRecord item."""
    aes_key = unwrap_aes_gcm(wrapped_key)
    if aes_key is None:
        return None
    decoded = decrypt_item_payload(aes_key, owner, session_id, device_id, key_id, item.itemId, item.payload)
    if decoded is None:
        return None
    if (decoded.get("itemId") != str(item.itemId)
            or decoded.get("sessionId") != str(session_id)
            or decoded.get("kind") != "datasetRecord"
            or decoded.get("schemaVersion") != "local-item-1"
            or decoded.get("versions") != item.versions.model_dump()):
        return None
    at_ms = decoded.get("atMs")
    if type(at_ms) is not int or at_ms < 0 or at_ms > 2**53 - 1 or item.endMs != at_ms:
        return None
    capture_raw = decoded.get("captureTime")
    if not isinstance(capture_raw, str) or len(capture_raw) > 40:
        return None
    try:
        recorded_at = datetime.fromisoformat(capture_raw)
    except ValueError:
        return None
    if recorded_at.tzinfo is None or recorded_at.utcoffset() is None:
        return None
    behavior = decoded.get("behavior")
    ear = decoded.get("ear")
    head_pose = decoded.get("headPose")
    confidence = decoded.get("confidence")
    alert = decoded.get("alert")
    if behavior not in DATASET_BEHAVIORS or alert not in DATASET_ALERTS:
        return None
    if ear is not None and (type(ear) not in (int, float) or not math.isfinite(ear) or not 0 <= ear <= 2):
        return None
    if head_pose is not None and head_pose not in DATASET_HEAD_POSES:
        return None
    if type(confidence) not in (int, float) or not math.isfinite(confidence) or not 0 <= confidence <= 1:
        return None
    return {
        "recorded_at": recorded_at,
        "at_ms": at_ms,
        "behavior": behavior,
        "ear": float(ear) if ear is not None else None,
        "head_pose": head_pose,
        "confidence": float(confidence),
        "alert": alert,
    }


def sync_items(connection: Connection, owner: UUID, session_id: UUID, batch: SyncBatch) -> dict:
    session = owned_session(connection, owner, session_id, for_write=True)
    if session["state"] == "ended":
        raise SessionProblem(409, "session_ended", "This session has ended")
    key = connection.execute(text("""
        SELECT device_id, wrapped_key FROM rafiq_fixture.device_keys WHERE id = :id AND driver_id = :owner
    """), {"id": batch.keyId, "owner": owner}).mappings().one_or_none()
    if key is None or key["device_id"] != session["device_id"]:
        raise SessionProblem(409, "device_key_mismatch", "The key is not bound to this session device")
    if any(item.kind == "datasetRecord" for item in batch.items):
        if schema_revision(connection, "api") not in DATASET_ROWS_SCHEMA_REVISIONS:
            raise SessionProblem(503, "schema_upgrade_required", "Dataset sync requires database schema 0035_dataset_rows")

    if batch.ending and session["state"] == "active":
        connection.execute(text("""
            UPDATE rafiq_fixture.sessions SET state = 'syncing'
            WHERE id = :session AND driver_id = :owner
        """), {"session": session_id, "owner": owner})

    # The caller holds the driver's shared identity lock until commit, so the number of
    # round trips must not depend on the batch size. The first write of a record ID wins.
    settled = prior_items(connection, [item.itemId for item in batch.items])
    fresh: dict[UUID, SyncItem] = {}
    outcomes: dict[UUID, tuple[str, str | None]] = {}
    dataset_rows: dict[UUID, dict] = {}
    for item in batch.items:
        if item.itemId in settled or item.itemId in fresh:
            continue
        fresh[item.itemId] = item
        outcomes[item.itemId] = ("committed", None)
        if dict(session["versions"]) != item.versions.model_dump():
            outcomes[item.itemId] = ("invalid", "Versions are incompatible with this session")
        elif item.kind == "datasetRecord":
            dataset_row = parse_dataset_record_payload(
                key["wrapped_key"], owner, session_id, key["device_id"], batch.keyId, item,
            )
            if dataset_row is None:
                outcomes[item.itemId] = ("invalid", "Invalid dataset record payload")
            else:
                dataset_rows[item.itemId] = dataset_row

    written = insert_items(connection, owner, session_id, fresh, outcomes, dataset_rows)
    # A concurrent request may have committed the same ID first.
    settled |= prior_items(connection, [item_id for item_id in fresh if item_id not in written])

    receipts: list[dict] = []
    for item in batch.items:
        if item.itemId in written and fresh[item.itemId] is item:
            receipts.append(receipt_response(written[item.itemId]))
        elif prior := written.get(item.itemId) or settled.get(item.itemId):
            receipts.append(prior_receipt_response(prior, item, owner, session_id))
        else:
            receipts.append(conflict_response(item.itemId, "A record ID belongs to another owner or session"))
    return {"sessionId": str(session_id), "receipts": receipts}


def insert_items(connection: Connection, owner: UUID, session_id: UUID, fresh: dict[UUID, SyncItem],
                 outcomes: dict[UUID, tuple[str, str | None]], dataset_rows: dict[UUID, dict]) -> dict[UUID, dict]:
    """Store new records with their receipts and return them in the `prior_items` shape."""
    if not fresh:
        return {}
    scope = {"session": session_id, "owner": owner}
    # A stable order keeps overlapping concurrent batches from deadlocking.
    inserted = set(connection.execute(text("""
        INSERT INTO rafiq_fixture.session_items (
            item_id, session_id, driver_id, kind, schema_version, versions, payload, end_ms
        )
        SELECT item_id, :session, :owner, kind, schema_version, versions, payload, end_ms
        FROM jsonb_to_recordset(CAST(:items AS jsonb)) AS item(
            item_id uuid, kind text, schema_version text, versions jsonb, payload text, end_ms bigint
        ) ORDER BY item_id
        ON CONFLICT (item_id) DO NOTHING
        RETURNING item_id
    """), {**scope, "items": json.dumps([{
        "item_id": str(item.itemId), "kind": item.kind, "schema_version": item.schemaVersion,
        "versions": item.versions.model_dump(), "payload": item.payload, "end_ms": item.endMs,
    } for item in fresh.values()])}).scalars())
    stored_rows = [
        {"item_id": str(item_id), **row, "recorded_at": row["recorded_at"].isoformat()}
        for item_id, row in dataset_rows.items() if item_id in inserted
    ]
    if stored_rows:
        connection.execute(text("""
            INSERT INTO rafiq_fixture.session_dataset_rows (
                item_id, session_id, driver_id, recorded_at, at_ms, behavior, ear, head_pose, confidence, alert
            )
            SELECT item_id, :session, :owner, recorded_at, at_ms, behavior, ear, head_pose, confidence, alert
            FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS dataset_row(
                item_id uuid, recorded_at timestamptz, at_ms bigint, behavior text,
                ear double precision, head_pose text, confidence double precision, alert text
            )
            ON CONFLICT (item_id) DO NOTHING
        """), {**scope, "rows": json.dumps(stored_rows)})
    if not inserted:
        return {}
    receipts = connection.execute(text("""
        INSERT INTO rafiq_fixture.sync_receipts (item_id, session_id, driver_id, status, detail)
        SELECT item_id, :session, :owner, status, detail
        FROM jsonb_to_recordset(CAST(:receipts AS jsonb)) AS receipt(item_id uuid, status text, detail text)
        RETURNING item_id, status, detail, durable_at
    """), {**scope, "receipts": json.dumps([
        {"item_id": str(item_id), "status": outcomes[item_id][0], "detail": outcomes[item_id][1]}
        for item_id in inserted
    ])}).mappings().all()
    return {
        receipt["item_id"]: {
            **receipt, "session_id": session_id, "driver_id": owner,
            "payload": item.payload, "kind": item.kind, "schema_version": item.schemaVersion,
            "versions": item.versions.model_dump(), "end_ms": item.endMs,
        }
        for receipt in receipts for item in (fresh[receipt["item_id"]],)
    }


def session_sync_state(connection: Connection, owner: UUID, session_id: UUID) -> dict:
    owned_session(connection, owner, session_id)
    rows = connection.execute(text("""
        SELECT r.item_id, r.status, r.detail, r.durable_at
        FROM rafiq_fixture.sync_receipts r
        WHERE r.session_id = :id AND r.driver_id = :owner
        ORDER BY r.durable_at, r.item_id
    """), {"id": session_id, "owner": owner}).mappings().all()
    return {
        "sessionId": str(session_id),
        "receipts": [receipt_response(row) for row in rows],
        "durableItemIds": [str(row["item_id"]) for row in rows if row["status"] == "committed"],
    }


def required_items_committed(connection: Connection, owner: UUID, session_id: UUID,
                              required: list[UUID]) -> tuple[bool, int | None]:
    if not required:
        return False, None
    # Every committed kind on the current records route belongs in the manifest.
    # Cap the read at one extra row to detect omissions on oversized sessions.
    rows = connection.execute(text("""
        SELECT i.item_id, i.kind, i.end_ms
        FROM rafiq_fixture.session_items i
        JOIN rafiq_fixture.sync_receipts r USING (item_id, session_id, driver_id)
        WHERE i.session_id = :session AND i.driver_id = :owner AND r.status = 'committed'
        LIMIT :limit
    """), {"session": session_id, "owner": owner, "limit": len(required) + 1}).mappings().all()
    committed = {row["item_id"] for row in rows}
    if committed != set(required):
        return False, None
    ends = [row["end_ms"] for row in rows if row["kind"] == "observationInterval" and row["end_ms"] is not None]
    return True, max(ends) if ends else None
