"""Prepare encrypted fixture records, verify R output, and commit one fenced result."""

from bisect import bisect_right
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from hashlib import sha256
import json
import logging
import math
from pathlib import Path
import subprocess
from tempfile import TemporaryFile
from time import monotonic

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap, aes_key_unwrap
import numpy as np
import pandas as pd
from sqlalchemy import text

from fixture.analytics import BehaviorAnalysis, parse_validated_analytics
from fixture.analytics_jobs import (
    BEHAVIOR_ANALYSIS_VERSION, BEHAVIORS, FIXTURE_VERSIONS, FORMAT_VERSION, MAX_DATASET_ROWS, MAX_R_BYTES,
    MAX_R_INPUT_BYTES, METHOD_VERSION, PREVIOUS_BEHAVIOR_ANALYSIS_VERSIONS, RESULT_VERSION, canonical,
    is_supported_versions,
)
from fixture.sync import FIXTURE_WRAP_KEY, decode_token

R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "session_analytics.R"
R_TIMEOUT_SECONDS = 10
EPSILON = 0.000001


BEHAVIOR_LABELS = {
    "Normal": "normal",
    "Drowsy": "drowsiness",
    "Distracted": "distraction",
    "Using Phone": "phoneUse",
    "Eating": "eating",
    "Drinking": "drinking",
}


def require(condition: bool):
    if not condition:
        raise ValueError("Incompatible fixture analytics data")


def bounded_int(value, maximum):
    return type(value) is int and 0 <= value <= maximum


def dataset_columns(value):
    """Return (atMs, behavior, confidence) lists from columnar or row-record dataset rows."""
    if type(value) is dict:
        require(set(value) == {"atMs", "behavior", "confidence"}
                and all(type(column) is list for column in value.values())
                and len({len(column) for column in value.values()}) == 1)
        return value["atMs"], value["behavior"], value["confidence"]
    require(type(value) is list and all(type(row) is dict for row in value))
    return ([row.get("atMs") for row in value], [row.get("behavior") for row in value],
            [row.get("confidence") for row in value])


def normalize_dataset_rows(value, elapsed):
    """Validate either stored shape and return the columnar form sent to R."""
    if type(value) is list:
        require(all(type(row) is dict and set(row) == {"atMs", "behavior", "confidence"} for row in value))
    at_ms, behaviors, confidences = dataset_columns(value)
    require(len(at_ms) <= MAX_DATASET_ROWS)
    for at, behavior, confidence in zip(at_ms, behaviors, confidences, strict=True):
        require(bounded_int(at, elapsed) and behavior in BEHAVIOR_LABELS
                and type(confidence) in (float, int) and math.isfinite(confidence) and 0 <= confidence <= 1)
    return {"atMs": list(at_ms), "behavior": list(behaviors), "confidence": list(confidences)}


def prepare(snapshot, input_revision, scope):
    require("sha256:" + sha256(canonical(snapshot).encode()).hexdigest() == input_revision)
    require(is_supported_versions(snapshot["versions"]) and snapshot["fixtureVersion"] == "session-fixture-v1")
    require(scope == {"behaviors": BEHAVIORS})
    elapsed = snapshot["elapsedMs"]
    require(bounded_int(elapsed, 2**53 - 1))
    key = AESGCM(aes_key_unwrap(FIXTURE_WRAP_KEY, decode_token(snapshot["wrappedKey"])))
    session = {name: snapshot[name] for name in ("sessionId", "versions", "startedAt", "endedAt", "elapsedMs")}
    session.update(intervals=[], detections=[], incidents=[], warnings=[], emergencies=[])
    if "datasetRows" in snapshot:
        session["datasetRows"] = normalize_dataset_rows(snapshot["datasetRows"], elapsed)
    acknowledgments = {}
    for stored in snapshot["items"]:
        aad = {name: snapshot[name] for name in ("ownerId", "sessionId", "deviceId", "keyId")}
        aad["itemId"] = stored["id"]
        envelope = json.loads(decode_token(stored["payload"]))
        iv = decode_token(envelope["iv"])
        require(len(iv) == 12)
        decoded = key.decrypt(iv, decode_token(envelope["ciphertext"]),
                              json.dumps(aad, separators=(",", ":")).encode())
        item = json.loads(decoded)
        kind = stored["kind"]
        require(item["itemId"] == stored["id"] and item["sessionId"] == snapshot["sessionId"]
                and item["kind"] == kind and item["schemaVersion"] == "local-item-1"
                and item["versions"] == snapshot["versions"])
        end = item.get("endMs", item.get("atMs"))
        require(end == stored["endMs"] and bounded_int(end, elapsed))
        if kind in ("observationInterval", "detection", "incident"):
            require(bounded_int(item["startMs"], elapsed) and item["startMs"] < end)
            span = {"startMs": item["startMs"], "endMs": end}
        if kind == "observationInterval":
            require(item["status"] in ("usable", "observationLoss", "deliberatePause"))
            observable = item["observableBehaviors"]
            require(type(observable) is list and len(observable) == len(set(observable))
                    and set(observable) <= set(BEHAVIORS) and (not observable or item["status"] == "usable"))
            reason = item["reason"]
            require(reason is None or isinstance(reason, str))
            if item["status"] != "observationLoss":
                reason = None
            elif reason not in ("cameraLost", "poorLight", "obstructed", "lowConfidence", "otherUnusable"):
                reason = "otherUnusable"
            session["intervals"].append({
                **span, "state": item["status"], "reason": reason, "observableBehaviors": observable,
            })
        elif kind == "detection":
            require(item["behavior"] in BEHAVIORS and type(item["confidence"]) in (float, int)
                    and 0 <= item["confidence"] <= 1)
            session["detections"].append({
                **span, "detectionId": item["itemId"], "behavior": item["behavior"],
                "confidence": item["confidence"], "measurements": [],
            })
        elif kind == "incident":
            session["incidents"].append({**span, "incidentId": item["itemId"], "detectionIds": item["detectionIds"]})
        elif kind == "warning":
            require(type(item["level"]) is int and item["level"] in (1, 2))
            session["warnings"].append({
                "warningId": item["itemId"], "incidentId": item["incidentId"], "detectionIds": item["detectionIds"],
                "elapsedMs": end, "severity": "initial" if item["level"] == 1 else "urgent",
            })
        elif kind == "warningAcknowledgment":
            prior = acknowledgments.get(item["warningId"], end)
            acknowledgments[item["warningId"]] = min(end, prior)

    detection_ids = {item["detectionId"] for item in session["detections"]}
    incident_ids = {item["incidentId"] for item in session["incidents"]}
    for item in [*session["incidents"], *session["warnings"]]:
        members = item["detectionIds"]
        require(type(members) is list and bool(members) and len(members) == len(set(members))
                and set(members) <= detection_ids)
    for warning in session["warnings"]:
        acknowledged = acknowledgments.get(warning["warningId"])
        require(warning["incidentId"] in incident_ids and (acknowledged is None or acknowledged >= warning["elapsedMs"]))
        warning["acknowledgedAtMs"] = acknowledged

    intervals = pd.DataFrame.from_records(session["intervals"]).sort_values("startMs", kind="stable")
    starts = intervals["startMs"].to_numpy(dtype=np.int64)
    ends = intervals["endMs"].to_numpy(dtype=np.int64)
    require(starts[0] == 0 and ends[-1] == elapsed and bool(np.array_equal(starts[1:], ends[:-1])))
    # Reorder the original records so pandas does not coerce nullable reasons to NaN.
    session["intervals"] = [session["intervals"][index] for index in intervals.index]
    durations = ends - starts
    monitored = int(durations[intervals["state"].to_numpy() != "deliberatePause"].sum())
    usable = int(durations[intervals["state"].to_numpy() == "usable"].sum())
    exposed = {behavior: int(durations[intervals["observableBehaviors"].map(lambda values: behavior in values)].sum())
               for behavior in BEHAVIORS}
    return session, monitored, usable, exposed


def run_r(payload: bytes | Iterable[bytes], timeout: float, *, script: Path | None = None,
          max_total_bytes: int | None = None) -> object:
    # The overview sends a header followed by bounded session records. Session
    # Detail continues to send one JSON request within the per-record limit.
    # Check the stream budget before R starts so an oversized input fails
    # without filling the worker's temporary storage.
    frames = (payload,) if isinstance(payload, bytes) else payload
    command = ["Rscript", "--vanilla", str(script if script is not None else R_SCRIPT)]
    deadline = monotonic() + timeout
    with TemporaryFile() as input_file:
        total = 0
        for frame in frames:
            total += len(frame)
            require(len(frame) <= MAX_R_INPUT_BYTES and (max_total_bytes is None or total <= max_total_bytes))
            input_file.write(frame)
        input_file.seek(0)
        with subprocess.Popen(command, stdin=input_file, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
            assert child.stdout is not None
            with ThreadPoolExecutor(max_workers=1) as pool:
                read = pool.submit(child.stdout.read, MAX_R_BYTES + 1)
                try:
                    body = read.result(timeout=max(0, deadline - monotonic()))
                    require(len(body) <= MAX_R_BYTES)
                    status = child.wait(timeout=max(0, deadline - monotonic()))
                    if status:
                        raise subprocess.CalledProcessError(status, command)
                except TimeoutError:
                    raise subprocess.TimeoutExpired(command, timeout) from None
                finally:
                    if child.poll() is None:
                        child.kill()
    return json.loads(body)


def metric(value, unit, denominator, *, expected=None, maximum=None):
    require(type(value) is dict and set(value) == {"status", "value", "unit", "denominator", "sampleSize", "reason"})
    require(value["unit"] == unit and value["denominator"] == denominator)
    number = value["value"]
    if expected is None and maximum is None:
        require(value["status"] == "unavailable" and number is None
                and value["sampleSize"] is None and value["reason"] == "insufficientData")
        return None
    require(value["status"] == "available" and type(value["sampleSize"]) is int
            and value["sampleSize"] == 1 and value["reason"] is None)
    require(type(number) in (int, float) and math.isfinite(number) and number >= 0)
    if unit in ("count", "ms"):
        require(number == int(number) and (expected is None or number == expected))
    elif expected is not None:
        require(abs(number - expected) <= EPSILON)
    require(maximum is None or number <= maximum)
    return number


def extract_confidence_scores(session, behaviors):
    categories = ["normal", *behaviors]
    scores = {cat: [] for cat in categories}
    intervals = sorted(session["intervals"], key=lambda item: item["startMs"])
    if not intervals:
        return scores
    ends = [item["endMs"] for item in intervals]
    dataset_rows = session.get("datasetRows")
    at_ms, labels, confidences = dataset_columns(dataset_rows) if dataset_rows else ([], [], [])
    if at_ms:
        for at, label, confidence in zip(at_ms, labels, confidences, strict=True):
            code = BEHAVIOR_LABELS.get(label)
            if code not in scores:
                continue
            interval = intervals[min(len(intervals) - 1, bisect_right(ends, at))]
            eligible = interval["state"] == "usable" if code == "normal" else code in interval["observableBehaviors"]
            if eligible and type(confidence) in (float, int) and math.isfinite(confidence):
                scores[code].append(float(confidence))
    else:
        observed = {code: any(code in interval["observableBehaviors"] for interval in intervals) for code in behaviors}
        for detection in session["detections"]:
            code = detection["behavior"]
            val = detection.get("confidence")
            if code in scores and observed.get(code) and type(val) in (float, int) and math.isfinite(val):
                scores[code].append(float(val))
    return scores


def validate_confidence_distributions(rows, expected_scores, eligible_by_category, behaviors):
    categories = ["normal", *behaviors]
    require(type(rows) is list and [row.get("behavior") for row in rows if isinstance(row, dict)] == categories)
    for row in rows:
        require(set(row) == {"behavior", "status", "count", "min", "q1", "median", "mean", "q3", "max", "bins"})
        cat = row["behavior"]
        if not eligible_by_category[cat]:
            require(
                row["status"] == "unavailable"
                and row["count"] is None
                and row["bins"] is None
                and all(row[k] is None for k in ("min", "q1", "median", "mean", "q3", "max"))
            )
            continue
        scores = expected_scores[cat]
        require(row["status"] == "available" and row["count"] == len(scores))
        if not scores:
            require(
                row["bins"] == [0, 0, 0, 0, 0]
                and all(row[k] is None for k in ("min", "q1", "median", "mean", "q3", "max"))
            )
            continue
        arr = np.asarray(scores, dtype=np.float64)
        expected_stats = {
            "min": float(arr.min()),
            "q1": float(np.quantile(arr, 0.25)),
            "median": float(np.quantile(arr, 0.5)),
            "mean": float(arr.mean()),
            "q3": float(np.quantile(arr, 0.75)),
            "max": float(arr.max()),
        }
        for key, exp in expected_stats.items():
            actual = row[key]
            require(type(actual) in (int, float) and math.isfinite(actual) and abs(actual - exp) <= EPSILON)
        expected_bins = [0] * 5
        for score in scores:
            expected_bins[bisect_right((0.2, 0.4, 0.6, 0.8), score)] += 1
        require(row["bins"] == expected_bins)


def validate_behavior_analysis(value, session, exposed, usable, *, require_confidence_distributions=False):
    analysis = BehaviorAnalysis.model_validate(value)
    require(analysis.confidenceDistributions is not None or not require_confidence_distributions)
    detections = session["detections"]
    require([row.behavior for row in analysis.breakdown] == BEHAVIORS)
    durations = {behavior: [] for behavior in BEHAVIORS if exposed[behavior]}
    for detection in detections:
        behavior = detection["behavior"]
        if behavior in durations:
            durations[behavior].append(detection["endMs"] - detection["startMs"])
    for row in analysis.breakdown:
        if row.behavior not in durations:
            require(row.count is None and row.durationMs is None)
        else:
            require(row.count == len(durations[row.behavior]) and row.durationMs is not None
                    and row.durationMs <= min(exposed[row.behavior], sum(durations[row.behavior])))
    distribution = analysis.distribution
    sample_size = sum(map(len, durations.values()))
    require(distribution.sampleSize == sample_size)
    if distribution.kind == "individual":
        require([(sample.behavior, sample.durationMs) for sample in distribution.samples] == [
            (behavior, duration) for behavior, samples in durations.items() for duration in sorted(samples)
        ])
    else:
        require([row.behavior for row in distribution.bins] == list(durations))
        for row in distribution.bins:
            counts = [0] * 5
            for duration in durations[row.behavior]:
                counts[bisect_right((2000, 5000, 10000, 30000), duration)] += 1
            require(row.counts == counts)
    if analysis.confidenceDistributions is not None:
        expected_scores = extract_confidence_scores(session, BEHAVIORS)
        eligible = {"normal": usable > 0, **{b: bool(exposed[b]) for b in BEHAVIORS}}
        validate_confidence_distributions(value["confidenceDistributions"], expected_scores, eligible, BEHAVIORS)
    return analysis.model_dump()


def validate_response(response, request, prepared, *, require_behavior_analysis: bool,
                      require_confidence_distributions: bool = False):
    session, monitored, usable, exposed = prepared
    expected_envelope = {field: request[field] for field in ("schemaVersion", "kind", "lease", "methodVersion")}
    require(type(response) is dict and set(response) == {*expected_envelope, "state", "result"}
            and response["state"] == "computed"
            and canonical({key: response[key] for key in expected_envelope}) == canonical(expected_envelope))
    result = response["result"]
    fields = {"sessionId", "versions", "behaviors", "elapsedMs", "kpis"}
    has_analysis = "behaviorAnalysis" in result
    require(set(result) == (fields | {"behaviorAnalysis"} if has_analysis else fields)
            and (has_analysis or not require_behavior_analysis))
    require(all(result[key] == session[key] for key in ("sessionId", "versions", "elapsedMs"))
            and result["behaviors"] == BEHAVIORS and bounded_int(result["elapsedMs"], session["elapsedMs"]))
    kpis = result["kpis"]
    require(set(kpis) == {"monitoredMs", "incidents", "behaviorDurationMs", "coverage", "warnings"}
            and bounded_int(kpis["monitoredMs"], monitored) and kpis["monitoredMs"] == monitored)
    coverage = kpis["coverage"]
    require(set(coverage) == {"overall", "belowTarget", "byBehavior"})
    require(coverage["belowTarget"] is (usable / monitored < 0.9 if monitored else None))
    require([entry["behavior"] for entry in coverage["byBehavior"]] == BEHAVIORS)
    observed = any(exposed.values())
    available = [
        ("monitoredMs", kpis["monitoredMs"], "ms", None),
        ("incidents", metric(kpis["incidents"], "count", None,
                             expected=len(session["incidents"]) if observed else None), "count", None),
        ("behaviorDurationMs", metric(kpis["behaviorDurationMs"], "ms", None,
                                      maximum=usable if observed else None), "ms", None),
        ("warnings", metric(kpis["warnings"], "count", None, expected=len(session["warnings"])), "count", None),
        ("coverage", metric(coverage["overall"], "ratio", monitored or None,
                            expected=usable / monitored if monitored else None, maximum=1 if monitored else None),
         "ratio", monitored or None),
    ]
    for entry in coverage["byBehavior"]:
        require(set(entry) == {"behavior", "coverage"})
        code = entry["behavior"]
        value = metric(entry["coverage"], "ratio", monitored or None,
                       expected=exposed[code] / monitored if monitored else None, maximum=1 if monitored else None)
        available.append((f"coverage.{code}", value, "ratio", monitored or None))
    metrics = [{"code": code, "value": value, "unit": unit, "denominator": denominator}
               for code, value, unit, denominator in available if value is not None]
    return metrics, (validate_behavior_analysis(result["behaviorAnalysis"], session, exposed, usable,
                                                require_confidence_distributions=require_confidence_distributions)
                     if has_analysis else None)


def calculate(claim, source, runner=run_r):
    require(source.method_version == METHOD_VERSION)
    # Jobs queued before an upgrade keep the contract of their marker: version 1
    # requires behaviorAnalysis and version 2 also requires confidence distributions.
    require_behavior_analysis = "behaviorAnalysisVersion" in source.snapshot
    version = source.snapshot.get("behaviorAnalysisVersion")
    if require_behavior_analysis:
        require(type(version) is int
                and version in (*PREVIOUS_BEHAVIOR_ANALYSIS_VERSIONS, BEHAVIOR_ANALYSIS_VERSION))
    checks = {"require_behavior_analysis": require_behavior_analysis,
              "require_confidence_distributions": version == BEHAVIOR_ANALYSIS_VERSION}
    prepared = prepare(source.snapshot, source.input_revision, source.scope)
    session, *_ = prepared
    request = {
        "schemaVersion": FORMAT_VERSION, "kind": "sessionDetail", "methodVersion": METHOD_VERSION,
        "lease": {"jobId": str(claim.job_id), "leaseGeneration": claim.lease_generation,
                  "leaseExpiresAt": claim.lease_until.isoformat(), "inputRevision": source.input_revision},
        "inputs": {"session": session, "filter": source.scope},
    }
    payload = canonical(request).encode()
    require(len(payload) <= MAX_R_INPUT_BYTES)
    deadline = monotonic() + R_TIMEOUT_SECONDS
    first, analysis = validate_response(runner(payload, R_TIMEOUT_SECONDS), request, prepared, **checks)
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired("Rscript", R_TIMEOUT_SECONDS)
    second, verified_analysis = validate_response(runner(payload, remaining), request, prepared, **checks)
    require(len(first) == len(second) and analysis == verified_analysis)
    max_error = 0.0
    for left, right in zip(first, second, strict=True):
        require({**left, "value": None} == {**right, "value": None})
        error = abs(left["value"] - right["value"])
        require(error == 0 if left["unit"] in ("count", "ms") else error <= EPSILON)
        max_error = max(max_error, error)

    return parse_validated_analytics({
        "sessionId": session["sessionId"], "versions": session["versions"], "behaviors": BEHAVIORS,
        "metrics": first, "behaviorAnalysis": analysis,
        "limitations": ["Synthetic fixture session." if session["versions"] == FIXTURE_VERSIONS else "Monitored session."],
        "provenance": {
            "inputRevision": source.input_revision, "methodVersion": METHOD_VERSION,
            "analysisVersion": RESULT_VERSION, "observationUnit": "session", "seed": None,
            "validation": {
                "independentRerun": True, "matchingCounts": True, "maxAbsoluteError": float(max_error),
                "reviewer": "Automated fixture validation", "reviewedAt": datetime.now(timezone.utc).isoformat(),
                "publicationRevision": str(claim.job_id),
            },
        },
    }).model_dump_json()


def claim_analysis(connection):
    return connection.execute(text("SELECT * FROM rafiq_fixture.claim_session_analysis()")).one_or_none()


def process_analysis_claim(engine, claim, *, runner=run_r, is_stopping: Callable[[], bool] = lambda: False):
    params = {"id": claim.job_id, "holder": claim.lease_generation}
    with engine.begin() as connection:
        source = connection.execute(text("SELECT * FROM rafiq_fixture.read_session_analysis(:id, :holder)"),
                                    params).one_or_none()
    payload, failure, retryable = None, "source_unavailable", False
    if source is not None:
        try:
            payload, failure = calculate(claim, source, runner), None
        except subprocess.TimeoutExpired:
            failure, retryable = "runtime_timeout", True
        except (subprocess.SubprocessError, OSError):
            failure, retryable = "runtime_failure", True
        except (ValueError, AttributeError, KeyError, TypeError, OverflowError, RecursionError, InvalidTag, InvalidUnwrap):
            failure = "invalid_output"
    if is_stopping():
        return None
    if failure is not None:
        logging.warning("Fixture analytics attempt ended with %s", failure)
    with engine.begin() as connection:
        return connection.execute(text("""
            SELECT rafiq_fixture.finish_session_analysis(:id, :holder, CAST(:payload AS jsonb), :failure, :retryable)
        """), {**params, "payload": payload, "failure": failure, "retryable": retryable}).scalar_one()
