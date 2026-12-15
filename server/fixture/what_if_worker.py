"""Validate the fenced fixture replay and publish only its aggregate comparison."""

import json
import logging
import math
import subprocess
from pathlib import Path
from time import monotonic

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import text

from fixture.analytics_jobs import MAX_R_BYTES, canonical
from fixture.analytics_worker import EPSILON, R_TIMEOUT_SECONDS, require, run_r
from fixture.sync import FIXTURE_WRAP_KEY, decode_token
from fixture.what_if_jobs import RESULT_VERSION, SUPPORTED_METHOD_VERSIONS, replay_revision


R_SCRIPT = Path(__file__).resolve().parents[1] / "r" / "what_if.R"


def check_metrics(actual, expected):
    require(type(actual) is dict and actual.keys() == expected.keys())
    for key, value in expected.items():
        observed = actual[key]
        if value is None:
            require(observed is None)
        elif type(value) is int:
            require(type(observed) is int and observed == value)
        else:
            require(type(observed) in (int, float) and math.isfinite(observed)
                    and observed >= 0 and abs(observed - value) <= EPSILON)


def validate_comparison(response, request):
    envelope = {key: request[key] for key in ("schemaVersion", "kind", "methodVersion", "lease")}
    require(type(response) is dict and response.keys() == {*envelope, "state", "comparison"}
            and response["state"] == "computed"
            and canonical({key: response[key] for key in envelope}) == canonical(envelope))
    rows, scope = response["comparison"], request["inputs"]["scope"]
    require(type(rows) is list and len(rows) == len(scope))
    cadence = request["inputs"]["cadenceMs"]
    for row, accepted in zip(rows, scope, strict=True):
        samples = accepted["samples"]
        require(type(row) is dict and row.keys() == {
            "behavior", "sampleSize", "observableMs", "baseline", "simulated", "quality",
        } and row["behavior"] == accepted["behavior"] and type(row["sampleSize"]) is int
                and row["sampleSize"] == len(samples) and type(row["observableMs"]) is int
                and row["observableMs"] == accepted["observableMs"])
        labeled = [(index, sample["label"]) for index, sample in enumerate(samples) if sample["label"] is not None]
        quality = row["quality"]
        if labeled:
            require(type(quality) is dict and quality.keys() == {"sampleSize", "baseline", "simulated"}
                    and type(quality["sampleSize"]) is int and quality["sampleSize"] == len(labeled))
        else:
            require(quality is None)
        for side, threshold in (("baseline", accepted["baseline"]), ("simulated", accepted["proposed"])):
            positive = [sample["score"] >= threshold for sample in samples]
            episodes = sum(flag and (index == 0 or not positive[index - 1]
                                     or samples[index]["atMs"] - samples[index - 1]["atMs"] != cadence
                                     or samples[index]["segment"] != samples[index - 1]["segment"])
                           for index, flag in enumerate(positive))
            check_metrics(row[side], {"positiveSamples": sum(positive), "episodes": episodes,
                                     "episodesPerHour": episodes * 3_600_000 / row["observableMs"]})
            if labeled:
                tp = sum(positive[index] and label for index, label in labeled)
                predicted = sum(positive[index] for index, _ in labeled)
                reference = sum(label for _, label in labeled)
                fp, fn = predicted - tp, reference - tp
                check_metrics(quality[side], {
                    "precision": tp / predicted if predicted else None,
                    "recall": tp / reference if reference else None,
                    "accuracy": (len(labeled) - fp - fn) / len(labeled),
                    "falseAlarms": fp, "missedDetections": fn,
                    "predictedPositive": predicted, "referencePositive": reference,
                })
    return rows


def calculate_replay(claim, job, runner=run_r):
    method_version = job.input["methodVersion"]
    require(method_version in SUPPORTED_METHOD_VERSIONS and job.input["analysisVersion"] == RESULT_VERSION)
    ciphertext = decode_token(job.snapshot)
    payload = AESGCM(FIXTURE_WRAP_KEY).decrypt(
        ciphertext[:12], ciphertext[12:], f"rafiq/what-if:{job.input_revision}".encode(),
    )
    inputs = json.loads(payload)
    require(replay_revision(job.input, inputs) == job.input_revision)
    request = {
        "schemaVersion": 1, "kind": "whatIf", "methodVersion": method_version,
        "lease": {"jobId": str(claim.job_id), "leaseGeneration": claim.holder,
                  "leaseExpiresAt": claim.expires.isoformat(), "inputRevision": job.input_revision},
        "inputs": inputs,
    }
    encoded = canonical(request).encode()
    require(len(encoded) <= MAX_R_BYTES)
    deadline = monotonic() + R_TIMEOUT_SECONDS
    first = validate_comparison(runner(encoded, R_TIMEOUT_SECONDS, script=R_SCRIPT), request)
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired("Rscript", R_TIMEOUT_SECONDS)
    second = validate_comparison(runner(encoded, remaining, script=R_SCRIPT), request)
    # Repeat identical inputs. Each validation already checks counts and denominators.
    for left, right in zip(first, second, strict=True):
        for side in ("baseline", "simulated"):
            check_metrics(right[side], left[side])
            if left["quality"] is not None:
                check_metrics(right["quality"][side], left["quality"][side])
    return canonical({"inputRevision": job.input_revision, "comparison": first, "reproduced": True})


def claim_replay(connection):
    return connection.execute(text("SELECT * FROM rafiq_fixture.claim_what_if()")).one_or_none()


def process_replay_claim(engine, claim, *, runner=run_r, is_stopping=lambda: False):
    params = {"id": claim.job_id, "holder": claim.holder}
    with engine.begin() as connection:
        job = connection.execute(text("SELECT * FROM rafiq_fixture.read_what_if(:id, :holder)"), params).one_or_none()
    result, state = None, "unavailable"
    if job is not None:
        try:
            result, state = calculate_replay(claim, job, runner), "ready"
        except (subprocess.SubprocessError, OSError):
            state = "retryable"
        except (ValueError, TypeError, KeyError, OverflowError, RecursionError, InvalidTag):
            state = "invalid"
        if state != "ready":
            logging.warning("Fixture What-If calculation ended in state %s", state)
    if is_stopping():
        return None
    with engine.begin() as connection:
        return connection.execute(text("""
            SELECT rafiq_fixture.finish_what_if(:id, :holder, :state, CAST(:result AS jsonb))
        """), {**params, "state": state, "result": result}).scalar_one()
