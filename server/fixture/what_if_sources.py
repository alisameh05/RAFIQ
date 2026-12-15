"""Owner-scoped source selection for the synthetic What-If measurement revision."""

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
import os
import json
import re
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap, aes_key_unwrap
from sqlalchemy import text

from fixture.analytics_jobs import BEHAVIORS, FIXTURE_VERSIONS, canonical, is_supported_versions
from fixture.data_lifecycle import session_eligibility
from fixture.sessions import SessionProblem, timestamp
from fixture.sync import FIXTURE_WRAP_KEY, decode_token, encode_token

SERIES_VERSION = "fixture-what-if-series-v1"
LABELED_SERIES_VERSION = "fixture-what-if-labeled-series-v1"
LOCAL_LIVE_CATALOG = "rafiq-phase2-catalog-1"
LOCAL_LIVE_POLICY = "rafiq-phase2-policy-1"
LOCAL_LIVE_SERIES_VERSION = "local-live-what-if-series-v1"
CADENCE_MS = 100
LOCAL_LIVE_CADENCE_MS = 250
MIN_SAMPLES = 10
MAX_ELAPSED_MS = 600_000
MAX_RECORDS = 128
LOCAL_LIVE_MAX_RECORDS = 2048
MAX_SAMPLES_PER_RECORD = 55
MAX_PAGE_SCAN = 50
SOURCE_FIELDS = """
    s.id, s.device_id, s.started_at, s.elapsed_ms, s.versions, s.finalization_fingerprint,
    k.id AS key_id, k.wrapped_key
"""
SOURCE_ROWS = f"""
    FROM rafiq_fixture.sessions s
    JOIN rafiq_fixture.device_keys k ON (k.driver_id, k.device_id) = (s.driver_id, s.device_id)
    WHERE s.driver_id = :owner AND s.state = 'ended' AND s.finalization_kind = 'normal'
      AND {session_eligibility('s')} AND s.elapsed_ms BETWEEN 1 AND {MAX_ELAPSED_MS}
      AND (
          s.versions = CAST(:versions AS jsonb)
          OR (
              s.versions->>'catalog' = :live_catalog
              AND s.versions->>'policy' = :live_policy
              AND s.versions ? 'model'
          )
      )
      AND EXISTS (
          SELECT 1 FROM rafiq_fixture.session_items i
          JOIN rafiq_fixture.sync_receipts r USING (item_id, session_id, driver_id)
          WHERE i.driver_id = :owner AND i.session_id = s.id
            AND i.kind = 'measurement' AND r.status = 'committed'
      )
"""
# Each policy version fixes its baseline thresholds at admission.
RECORDED_SCORE_POLICIES = {
    "fixture-policy-1": {"drowsiness": Decimal("0.80"), "phoneUse": Decimal("0.85")},
    LOCAL_LIVE_POLICY: {
        "drowsiness": Decimal("0.65"),
        "distraction": Decimal("0.65"),
        "phoneUse": Decimal("0.25"),
        "eating": Decimal("0.25"),
        "drinking": Decimal("0.25"),
    },
}
SCORE_TO_BEHAVIOR = {
    "drowsinessScore": "drowsiness",
    "distractionScore": "distraction",
    "phoneUseScore": "phoneUse",
    "eatingScore": "eating",
    "drinkingScore": "drinking",
}
THRESHOLD_BEHAVIORS = frozenset(SCORE_TO_BEHAVIOR.values())


def source_profile(versions):
    if versions == FIXTURE_VERSIONS:
        return (
            (SERIES_VERSION, LABELED_SERIES_VERSION),
            CADENCE_MS,
            MAX_RECORDS,
            RECORDED_SCORE_POLICIES["fixture-policy-1"],
        )
    if (is_supported_versions(versions) and versions["catalog"] == LOCAL_LIVE_CATALOG
            and versions["policy"] == LOCAL_LIVE_POLICY):
        return (
            (LOCAL_LIVE_SERIES_VERSION,),
            LOCAL_LIVE_CADENCE_MS,
            LOCAL_LIVE_MAX_RECORDS,
            RECORDED_SCORE_POLICIES[LOCAL_LIVE_POLICY],
        )
    return None


def source_unavailable():
    return SessionProblem(404, "resource_unavailable", "What-If source unavailable")


class IncompatibleSeries(ValueError):
    """The retained rows do not meet the supported fixture revision."""


def require(condition):
    if not condition:
        raise IncompatibleSeries()


@dataclass(frozen=True)
class Observation:
    start: int
    end: int
    observable: frozenset[str]


def decode_record(key, aad, row, versions):
    envelope = json.loads(decode_token(row.payload))
    iv = decode_token(envelope["iv"])
    require(len(iv) == 12)
    authenticated = json.dumps({**aad, "itemId": str(row.item_id)}, separators=(",", ":")).encode()
    item = json.loads(key.decrypt(iv, decode_token(envelope["ciphertext"]), authenticated))
    captured_at = datetime.fromisoformat(item["captureTime"])
    require(captured_at.utcoffset() is not None and item["itemId"] == str(row.item_id)
            and item["sessionId"] == aad["sessionId"] and item["schemaVersion"] == "local-item-1"
            and item["kind"] == row.kind and item["versions"] == versions)
    return item


def read_observation(item, end_ms, elapsed):
    start, end = item["startMs"], item["endMs"]
    require(type(start) is int and type(end) is int and end == end_ms and 0 <= start < end <= elapsed)
    state, codes = item["status"], item["observableBehaviors"]
    require(state in ("usable", "observationLoss", "deliberatePause")
            and type(codes) is list and set(codes) <= set(BEHAVIORS)
            and len(set(codes)) == len(codes) and (state == "usable" or not codes))
    return Observation(start, end, frozenset(codes))


def add_measurements(item, end_ms, elapsed, recorded, series_versions, *, allowed_series, cadence_ms,
                     allowed_behaviors):
    samples = item["samples"]
    version = item["seriesVersion"]
    require(version in allowed_series)
    series_versions.add(version)
    require(len(series_versions) == 1 and end_ms is None
            and type(samples) is list and 1 <= len(samples) <= MAX_SAMPLES_PER_RECORD)
    previous = -1
    for sample in samples:
        fields = {"atMs", "code", "unit", "value"}
        if version == LABELED_SERIES_VERSION:
            fields.add("referenceLabel")
        require(type(sample) is dict and sample.keys() == fields)
        reference = sample.get("referenceLabel")
        label = reference if type(reference) is bool else None
        at, score = sample["atMs"], sample["value"]
        behavior = SCORE_TO_BEHAVIOR[sample["code"]]
        require(behavior in allowed_behaviors and type(at) is int and previous < at < elapsed
                and at % cadence_ms == 0 and sample["unit"] == "score"
                and type(score) in (int, float) and 0 <= score <= 1 and at not in recorded[behavior])
        recorded[behavior][at] = {"atMs": at, "score": score, "label": label}
        previous = at


def prepare_measurements(owner, source, rows, *, allowed_series, cadence_ms, policy_thresholds):
    elapsed = source.elapsed_ms
    aad = {"ownerId": str(owner), "sessionId": str(source.id), "deviceId": str(source.device_id),
           "keyId": str(source.key_id)}
    key = AESGCM(aes_key_unwrap(FIXTURE_WRAP_KEY, decode_token(source.wrapped_key)))
    observations = []
    allowed_behaviors = frozenset(policy_thresholds)
    recorded = {behavior: {} for behavior in allowed_behaviors}
    series_versions = set()
    for row in rows:
        item = decode_record(key, aad, row, source.versions)
        if row.kind == "observationInterval":
            observations.append(read_observation(item, row.end_ms, elapsed))
        else:
            add_measurements(item, row.end_ms, elapsed, recorded, series_versions,
                             allowed_series=allowed_series, cadence_ms=cadence_ms,
                             allowed_behaviors=allowed_behaviors)
    end = 0
    expected = {behavior: set() for behavior in allowed_behaviors}
    exposure = dict.fromkeys(allowed_behaviors, 0)
    segment = dict.fromkeys(allowed_behaviors, 0)
    prior = frozenset()
    for interval in sorted(observations, key=lambda value: value.start):
        require(interval.start == end)
        end = interval.end
        first_tick = -(-interval.start // cadence_ms) * cadence_ms
        for behavior in interval.observable & allowed_behaviors:
            if behavior not in prior:
                segment[behavior] += 1
            ticks = range(first_tick, end, cadence_ms)
            expected[behavior].update(ticks)
            exposure[behavior] += interval.end - interval.start
            for tick in ticks:
                if tick in recorded[behavior]:
                    recorded[behavior][tick]["segment"] = segment[behavior]
        prior = interval.observable
    require(end == elapsed and all(recorded[key].keys() <= expected[key] for key in recorded))
    thresholds = [
        {"behavior": behavior, "min": 0, "max": 1, "step": 0.01, "precision": 2, "initial": float(initial)}
        for behavior, initial in policy_thresholds.items()
        if len(expected[behavior]) >= MIN_SAMPLES and recorded[behavior].keys() == expected[behavior]
    ]
    if not thresholds:
        raise IncompatibleSeries()
    evidence = {
        row["behavior"]: {
            "observableMs": exposure[row["behavior"]],
            "samples": [sample for _, sample in sorted(recorded[row["behavior"]].items())],
        } for row in thresholds
    }
    return thresholds, next(iter(series_versions)), evidence


def project(connection, owner, source):
    profile = source_profile(source.versions)
    if profile is None:
        return None
    allowed_series, cadence_ms, max_records, policy_thresholds = profile
    rows = connection.execute(text("""
        SELECT i.item_id, i.kind, i.end_ms, i.payload
        FROM rafiq_fixture.session_items i
        JOIN rafiq_fixture.sync_receipts r USING (item_id, session_id, driver_id)
        WHERE i.session_id = :session AND i.driver_id = :owner AND r.status = 'committed'
          AND i.kind IN ('observationInterval', 'measurement')
        ORDER BY i.item_id LIMIT :limit
    """), {"session": source.id, "owner": owner, "limit": max_records + 1}).all()
    if not rows or len(rows) > max_records:
        return None
    try:
        thresholds, version, evidence = prepare_measurements(
            owner, source, rows, allowed_series=allowed_series,
            cadence_ms=cadence_ms, policy_thresholds=policy_thresholds,
        )
    except (ValueError, KeyError, TypeError, InvalidTag, InvalidUnwrap):
        return None
    digest = sha256(source.finalization_fingerprint.encode())
    for row in rows:
        digest.update(row.item_id.bytes)
        digest.update(sha256(row.payload.encode()).digest())
    return {
        "sessionId": str(source.id), "startedAt": timestamp(source.started_at),
        "versions": source.versions, "seriesVersion": version, "sourceRevision": "sha256:" + digest.hexdigest(),
        "hasReferenceLabels": any(sample["label"] is not None for row in evidence.values() for sample in row["samples"]),
        "thresholds": thresholds,
        "adjustableBehaviors": [entry["behavior"] for entry in thresholds],
    }, evidence, cadence_ms


def read_evidence(connection, owner, session_id, *, lock=False):
    try:
        reference = UUID(session_id)
    except ValueError:
        raise source_unavailable() from None
    locking = "FOR SHARE OF s" if lock else ""
    source = connection.execute(text(f"""
        SELECT {SOURCE_FIELDS} {SOURCE_ROWS} AND s.id = :session {locking}
    """), {
        "owner": owner, "versions": canonical(FIXTURE_VERSIONS),
        "live_catalog": LOCAL_LIVE_CATALOG, "live_policy": LOCAL_LIVE_POLICY,
        "session": reference,
    }).one_or_none()
    result = project(connection, owner, source) if source is not None else None
    if result is None:
        raise source_unavailable()
    display, evidence, cadence_ms = result
    return display, evidence, source.finalization_fingerprint, cadence_ms


def read_source(connection, owner, session_id):
    return read_evidence(connection, owner, session_id)[0]


def parse_cursor(cursor, secret, owner):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,512}", cursor):
        raise source_unavailable()
    try:
        encoded = decode_token(cursor)
        if encode_token(encoded) != cursor:
            raise ValueError()
        body = AESGCM(secret).decrypt(encoded[:12], encoded[12:], owner.bytes)
        started_at, session_id = json.loads(body)
        return datetime.fromisoformat(started_at), UUID(session_id)
    except (TypeError, ValueError, InvalidTag):
        raise source_unavailable() from None


def page_cursor(secret, owner, source):
    body = canonical([source.started_at.isoformat(), str(source.id)]).encode()
    nonce = os.urandom(12)
    return encode_token(nonce + AESGCM(secret).encrypt(nonce, body, owner.bytes))


def list_sources(connection, owner, secret, limit, cursor):
    params = {
        "owner": owner, "versions": canonical(FIXTURE_VERSIONS),
        "live_catalog": LOCAL_LIVE_CATALOG, "live_policy": LOCAL_LIVE_POLICY,
        "scan": MAX_PAGE_SCAN + 1,
    }
    before = ""
    if cursor is not None:
        params["before_at"], params["before_id"] = parse_cursor(cursor, secret, owner)
        before = "AND (s.started_at, s.id) < (:before_at, :before_id)"
    candidates = connection.execute(text(f"""
        SELECT {SOURCE_FIELDS} {SOURCE_ROWS} {before} ORDER BY s.started_at DESC, s.id DESC LIMIT :scan
    """), params).all()
    items = []
    last_scanned = None
    for index, source in enumerate(candidates):
        if index == MAX_PAGE_SCAN:
            break
        result = project(connection, owner, source)
        if result is not None and len(items) == limit:
            return {"items": items, "nextCursor": page_cursor(secret, owner, last_scanned)}
        if result is not None:
            items.append(result[0])
        last_scanned = source
    return {
        "items": items,
        "nextCursor": page_cursor(secret, owner, last_scanned) if len(candidates) > MAX_PAGE_SCAN else None,
    }


def validate_thresholds(source, draft):
    def invalid(pointer, reason):
        error = {"pointer": pointer, "code": reason}
        raise SessionProblem(422, "validation_failed", "Check the simulation thresholds", field_errors=[error])

    if type(draft) is not dict or set(draft) != {"sourceRevision", "thresholds"}:
        invalid("/thresholds", "invalid")
    if draft["sourceRevision"] != source["sourceRevision"]:
        raise source_unavailable()
    thresholds = draft["thresholds"]
    eligible = {row["behavior"]: row for row in source["thresholds"]}
    if type(thresholds) is not list or not 1 <= len(thresholds) <= len(THRESHOLD_BEHAVIORS):
        invalid("/thresholds", "invalid")
    seen = set()
    for index, row in enumerate(thresholds):
        pointer = f"/thresholds/{index}"
        if type(row) is not dict or set(row) != {"behavior", "score"} or type(row["behavior"]) is not str:
            invalid(pointer, "invalid")
        behavior, score = row["behavior"], row["score"]
        if behavior not in eligible or behavior in seen:
            invalid(pointer + "/behavior", "invalid")
        seen.add(behavior)
        limits = eligible[behavior]
        if type(score) not in (Decimal, int) or not limits["min"] <= score <= limits["max"]:
            invalid(pointer + "/score", "invalid")
        value = Decimal(score)
        if value.as_tuple().exponent < -limits["precision"] or value % Decimal(str(limits["step"])):
            invalid(pointer + "/score", "invalid")
