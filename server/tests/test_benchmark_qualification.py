"""Tests for held-out benchmark qualification, scoring conversion and hosted release gating."""

import asyncio
from contextlib import nullcontext
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI
import httpx

from fixture import benchmark_publication
from fixture.benchmark_publication import (
    Benchmark,
    BenchmarkReadError,
    benchmark_fingerprint,
    read_benchmark,
    report_benchmark,
)
from fixture.benchmark_qualification import (
    BASELINE_BEHAVIORS,
    BenchmarkQualificationError,
    evaluate_sm_gates,
    qualify_and_stage_release,
    run_pinned_r_scoring,
)
from fixture.mcp_report_content import approved_report_benchmark, complete_benchmark


FIXTURE_DIR = Path(__file__).resolve().parents[1] / "fixture"


def load_synthetic_benchmark() -> dict:
    return json.loads((FIXTURE_DIR / "mcp_synthetic_benchmark.json").read_text(encoding="utf-8"))


def build_scoring_input(*, num_runs: int = 5, samples_per_run: int = 3000) -> dict:
    """Build a compact 10 Hz scoring input with 5 runs and 20 staged episodes per behavior."""
    runs = []
    for run_index in range(num_runs):
        timestamps = [i * 100 for i in range(samples_per_run)]
        ref_state = ["monitored"] * samples_per_run
        pred_state = ["usable"] * samples_per_run
        ref_behaviors = {b: ["absent"] * samples_per_run for b in BASELINE_BEHAVIORS}
        pred_behaviors = {b: ["absent"] * samples_per_run for b in BASELINE_BEHAVIORS}
        episodes = []
        warnings = []
        for b_idx, behavior in enumerate(BASELINE_BEHAVIORS):
            for ep in range(4):
                start_idx = 200 + b_idx * 400 + ep * 80
                end_idx = start_idx + 20
                for idx in range(start_idx, end_idx):
                    ref_behaviors[behavior][idx] = "present"
                    pred_behaviors[behavior][idx] = "present"
                start_ms = start_idx * 100
                qual_ms = start_ms + 500
                end_ms = end_idx * 100
                episodes.append({
                    "episodeId": f"ep-{run_index}-{behavior}-{ep}",
                    "behavior": behavior,
                    "startMs": start_ms,
                    "qualificationMs": qual_ms,
                    "endMs": end_ms,
                })
                warnings.append({
                    "warningId": f"warn-{run_index}-{behavior}-{ep}",
                    "visibleMs": qual_ms + 200,
                    "behaviors": [behavior],
                })
        runs.append({
            "runId": f"heldout-run-{run_index}",
            "reference": {"timestampMs": timestamps, "state": ref_state, "behaviors": ref_behaviors},
            "prediction": {"timestampMs": timestamps, "state": pred_state, "behaviors": pred_behaviors},
            "episodes": episodes,
            "warnings": warnings,
        })
    return {
        "method": {
            "version": "benchmark-scoring-v1",
            "predictedUnavailable": "excludeAndReport",
            "uncertainIntervals": "countUncertainAsFalse",
        },
        "versions": {
            "candidate": "sha-heldout-rc1",
            "dataset": "rafiq-heldout-v1",
            "labels": "rafiq-labels-v1",
            "catalog": "rafiq-catalog-v1",
            "annotationGuide": "rafiq-guide-v0.1",
            "bundle": "rafiq-bundle-v1",
            "policy": "rafiq-policy-v1",
            "runtime": "win11-chrome-132-cpu",
        },
        "setup": {
            "device": "win11-x64-4core-8gb-720p30",
            "browser": "chrome-132.0.0.0",
            "condition": "normal",
        },
        "runs": runs,
    }


def build_manifest(*, approved: bool = False, partial_behaviors: list[str] | None = None) -> dict:
    approvals: dict = {
        "independentReviewer": "reviewer-1" if approved else None,
        "reproducedDigest": None,
        "aliSamehApprovalRef": "REL-APPROVAL-2026-12-09" if approved else None,
        "approvedBehaviors": partial_behaviors,
        "partialReleaseApproved": bool(partial_behaviors and len(partial_behaviors) < 5 and approved),
    }
    return {
        "releaseId": "rafiq-heldout-rc1",
        "scope": "Controlled stationary held-out benchmark on Windows 11 CPU-only",
        "condition": "normal",
        "setting": "stationary",
        "institutionalApprovalRef": "IRB-2026-RAFIQ-01",
        "consentProtocolVersion": "consent-v1",
        "adjudicationLogRef": "adj-log-v1",
        "preScoringFreezeRef": "freeze-2026-12-09",
        "warningPolicyRef": "rafiq-policy-v1",
        "calibratedThresholds": {b: 0.7 for b in BASELINE_BEHAVIORS},
        "splits": {
            "developmentDrivers": [f"dev-{i}" for i in range(15)],
            "calibrationDrivers": [f"cal-{i}" for i in range(5)],
            "heldOutDrivers": [f"held-{i}" for i in range(5)],
            "stagedEpisodesByBehavior": {b: 20 for b in BASELINE_BEHAVIORS},
            "heldOutMonitoredHours": 5.0,
        },
        "chromeMatrix": [
            {
                "chromeMajor": 132,
                "chromeVersion": "132.0.6834.110",
                "osBuild": "Windows 11 24H2 (26100.2605)",
                "logicalCores": 4,
                "ramGb": 8.0,
                "cameraMode": "720p@30fps",
                "inferenceMode": "cpu-only",
                "runMinutes": 30.0,
            },
            {
                "chromeMajor": 131,
                "chromeVersion": "131.0.6778.205",
                "osBuild": "Windows 11 24H2 (26100.2605)",
                "logicalCores": 4,
                "ramGb": 8.0,
                "cameraMode": "720p@30fps",
                "inferenceMode": "cpu-only",
                "runMinutes": 30.0,
            },
        ],
        "approvals": approvals,
        "limitations": [
            "Controlled stationary benchmark; does not establish unsupervised on-road performance.",
            "Reaching remains separately gated and excluded from this release.",
        ],
    }


class BenchmarkHostedAndWithdrawalTests(unittest.TestCase):
    def test_hosted_defaults_to_pending_and_rejects_synthetic_reference(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("RAFIQ_BENCHMARK_REGISTRY", None)
            self.assertEqual(read_benchmark(local_fixture=False), {"state": "pending"})
            self.assertEqual(
                read_benchmark(local_fixture=False, release_id="synthetic-controlled-release-v1"),
                {"state": "missing"},
            )
            self.assertIsNone(report_benchmark(local_fixture=False, release_id="synthetic-controlled-release-v1"))

    def test_withdrawn_release_resolves_as_withheld_and_blocks_reports(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            artifact = load_synthetic_benchmark()
            artifact["releaseId"] = "heldout-release-v1"
            artifact["datasetVersion"] = "rafiq-heldout-v1"
            artifact["scope"] = "Controlled stationary held-out benchmark"
            artifact_path = root / "heldout-release-v1.json"
            artifact_path.write_text(json.dumps(artifact), encoding="utf-8")
            registry = root / "releases.json"
            registry.write_text(json.dumps({
                "current": "heldout-release-v1",
                "releases": {
                    "heldout-release-v1": {
                        "state": "approved",
                        "artifact": "heldout-release-v1.json",
                        "digest": benchmark_fingerprint(artifact),
                    }
                },
            }), encoding="utf-8")

            approved = read_benchmark(local_fixture=False, registry_path=registry)
            self.assertEqual(approved["state"], "approved")
            self.assertEqual(approved["result"]["releaseId"], "heldout-release-v1")
            self.assertEqual(
                approved_report_benchmark(artifact, local_fixture=False, registry_path=registry),
                artifact,
            )
            self.assertTrue(complete_benchmark(artifact, local_fixture=False, registry_path=registry))

            # Withdraw the release after approval
            index = json.loads(registry.read_text(encoding="utf-8"))
            index["releases"]["heldout-release-v1"]["state"] = "withdrawn"
            registry.write_text(json.dumps(index), encoding="utf-8")

            self.assertEqual(read_benchmark(local_fixture=False, registry_path=registry), {"state": "withheld"})
            self.assertEqual(
                read_benchmark(local_fixture=False, release_id="heldout-release-v1", registry_path=registry),
                {"state": "withheld"},
            )
            self.assertIsNone(report_benchmark(local_fixture=False, release_id="heldout-release-v1", registry_path=registry))
            self.assertFalse(complete_benchmark(artifact, local_fixture=False, registry_path=registry))

    def test_hosted_rejects_synthetic_artifact_even_if_configured(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            artifact = load_synthetic_benchmark()
            (root / "synthetic.json").write_text(json.dumps(artifact), encoding="utf-8")
            registry = root / "releases.json"
            registry.write_text(json.dumps({
                "current": "synthetic-controlled-release-v1",
                "releases": {
                    "synthetic-controlled-release-v1": {
                        "state": "approved",
                        "artifact": "synthetic.json",
                        "digest": benchmark_fingerprint(artifact),
                    }
                },
            }), encoding="utf-8")

            self.assertEqual(
                read_benchmark(local_fixture=False, release_id="synthetic-controlled-release-v1", registry_path=registry),
                {"state": "missing"},
            )
            with self.assertRaises(BenchmarkReadError):
                read_benchmark(local_fixture=False, registry_path=registry)


def scale_r_result_to_five_hours(r_result: dict) -> dict:
    """Extend a clean R result with additional monitored TN frames to represent 5.0 monitored hours."""
    scaled = json.loads(json.dumps(r_result))
    target_samples = 180_000
    extra = target_samples - int(scaled["exposure"]["monitoredSamples"])
    for field in ("samples", "monitoredSamples", "bothFeedsUsableSamples", "warningExposureSamples"):
        scaled["exposure"][field] += extra
    cov = scaled["overallCoverage"]
    cov["numerator"] += extra
    cov["denominator"] += extra
    cov["value"] = cov["numerator"] / cov["denominator"]
    for behavior_result in scaled["byBehavior"].values():
        behavior_result["confusion"]["tn"] += extra
        behavior_result["counts"]["jointlyObservable"] += extra
        behavior_result["counts"]["scored"] += extra
        acc = behavior_result["accuracy"]
        acc["numerator"] = behavior_result["confusion"]["tp"] + behavior_result["confusion"]["tn"]
        acc["denominator"] = behavior_result["counts"]["scored"]
        acc["value"] = acc["numerator"] / acc["denominator"]
        b_cov = behavior_result["coverage"]
        b_cov["numerator"] = behavior_result["counts"]["jointlyObservable"]
        b_cov["denominator"] = target_samples
        b_cov["value"] = b_cov["numerator"] / b_cov["denominator"]
    scaled["warnings"]["exposureMs"] = target_samples * 100
    false_rate = scaled["warnings"]["falsePerMonitoredHour"]
    false_rate["denominator"] = 5.0
    false_rate["value"] = false_rate["numerator"] / 5.0
    return scaled


class BenchmarkQualificationPipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.compact_input = build_scoring_input()
        cls.compact_r = run_pinned_r_scoring(cls.compact_input)
        cls.five_hour_input = cls.compact_input
        cls.five_hour_r = scale_r_result_to_five_hours(cls.compact_r)

    def test_rejects_overlapping_driver_splits_and_below_minimum_heldout(self):
        manifest = build_manifest()
        manifest["splits"]["heldOutDrivers"][0] = "dev-0"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(BenchmarkQualificationError):
                qualify_and_stage_release(
                    manifest, self.compact_input,
                    output_dir=root, registry_path=root / "releases.json",
                    independent_r_result=self.compact_r,
                )

        manifest = build_manifest()
        manifest["splits"]["heldOutDrivers"] = ["held-0", "held-1", "held-2", "held-3"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(BenchmarkQualificationError):
                qualify_and_stage_release(
                    manifest, self.compact_input,
                    output_dir=root, registry_path=root / "releases.json",
                    independent_r_result=self.compact_r,
                )

        # Real R run under 5 monitored hours is rejected for normal release qualification
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(BenchmarkQualificationError):
                qualify_and_stage_release(
                    build_manifest(), self.compact_input,
                    output_dir=root, registry_path=root / "releases.json",
                )

    def test_pinned_r_scoring_stages_pending_until_approved_then_publishes_to_hosted_and_reports(self):
        manifest = build_manifest(approved=False)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "releases.json"
            with patch("fixture.benchmark_qualification.run_pinned_r_scoring", return_value=self.five_hour_r):
                staged = qualify_and_stage_release(
                    manifest, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )
                self.assertEqual(staged["state"], "pending")
                self.assertTrue(staged["gates"]["passed"])
                self.assertEqual(read_benchmark(local_fixture=False, registry_path=registry), {"state": "pending"})

                approved_manifest = build_manifest(approved=True)
                approved_manifest["approvals"]["reproducedDigest"] = staged["digest"]
                published = qualify_and_stage_release(
                    approved_manifest, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )
            self.assertEqual(published["state"], "approved")
            self.assertEqual(published["digest"], staged["digest"])

            hosted = read_benchmark(local_fixture=False, registry_path=registry)
            self.assertEqual(hosted["state"], "approved")
            validated = Benchmark.model_validate(hosted["result"])
            self.assertEqual(validated.releaseId, "rafiq-heldout-rc1")
            self.assertEqual(len(validated.classes), 5)
            self.assertEqual(validated.monitoredHours, 5.0)
            self.assertEqual(validated.warningDelayP95Ms.value, 200.0)
            self.assertTrue(complete_benchmark(hosted["result"], local_fixture=False, registry_path=registry))

    def test_failed_class_withholds_release_unless_partial_approval_granted(self):
        scoring_input = build_scoring_input()
        for idx in range(2500, 2600):
            scoring_input["runs"][0]["prediction"]["behaviors"]["drinking"][idx] = "present"
        r_result = scale_r_result_to_five_hours(run_pinned_r_scoring(scoring_input))
        gates = evaluate_sm_gates(r_result, condition="normal", evaluated_behaviors=BASELINE_BEHAVIORS)
        self.assertFalse(gates["passed"])
        self.assertFalse(gates["classDispositions"]["drinking"]["passed"])
        self.assertTrue(gates["classDispositions"]["drowsiness"]["passed"])

        manifest = build_manifest(approved=True)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "releases.json"
            with patch("fixture.benchmark_qualification.run_pinned_r_scoring", return_value=r_result):
                withheld = qualify_and_stage_release(
                    manifest, scoring_input, output_dir=root, registry_path=registry,
                    independent_r_result=r_result,
                )
            self.assertEqual(withheld["state"], "withheld")
            self.assertEqual(read_benchmark(local_fixture=False, registry_path=registry), {"state": "pending"})
            self.assertEqual(
                read_benchmark(local_fixture=False, release_id="rafiq-heldout-rc1", registry_path=registry),
                {"state": "withheld"},
            )

        partial_manifest = build_manifest(approved=True, partial_behaviors=["drowsiness", "distraction", "phoneUse", "eating"])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "releases.json"
            pending_manifest = build_manifest(approved=False, partial_behaviors=["drowsiness", "distraction", "phoneUse", "eating"])
            with patch("fixture.benchmark_qualification.run_pinned_r_scoring", return_value=r_result):
                staged = qualify_and_stage_release(
                    pending_manifest, scoring_input, output_dir=root, registry_path=registry,
                    independent_r_result=r_result,
                )
                partial_manifest["approvals"]["reproducedDigest"] = staged["digest"]
                approved = qualify_and_stage_release(
                    partial_manifest, scoring_input, output_dir=root, registry_path=registry,
                    independent_r_result=r_result,
                )
            self.assertEqual(approved["state"], "approved")
            hosted = read_benchmark(local_fixture=False, registry_path=registry)
            drinking = next(item for item in hosted["result"]["classes"] if item["behavior"] == "drinking")
            self.assertEqual(drinking["tp"], "withheld")
            self.assertEqual(drinking["precision"]["status"], "withheld")

    def test_rejects_reaching_mismatched_reproduction_single_chrome_and_supports_withdraw(self):
        with self.assertRaises(BenchmarkQualificationError):
            evaluate_sm_gates(self.five_hour_r, condition="normal", evaluated_behaviors=("reaching",))  # type: ignore[arg-type]

        tampered = json.loads(json.dumps(self.five_hour_r))
        tampered["byBehavior"]["drowsiness"]["confusion"]["tp"] += 1
        manifest = build_manifest(approved=False)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "releases.json"
            with patch("fixture.benchmark_qualification.run_pinned_r_scoring", return_value=self.five_hour_r):
                with self.assertRaises(BenchmarkQualificationError):
                    qualify_and_stage_release(
                        manifest, self.five_hour_input, output_dir=root, registry_path=registry,
                        independent_r_result=tampered,
                    )

                single_chrome = build_manifest(approved=True)
                single_chrome["chromeMatrix"] = single_chrome["chromeMatrix"][:1]
                staged = qualify_and_stage_release(
                    manifest, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )
                single_chrome["approvals"]["reproducedDigest"] = staged["digest"]
                pending = qualify_and_stage_release(
                    single_chrome, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )
                self.assertEqual(pending["state"], "pending")

                non_adjacent = build_manifest(approved=True)
                non_adjacent["chromeMatrix"][1]["chromeMajor"] = 130
                non_adjacent["approvals"]["reproducedDigest"] = staged["digest"]
                self.assertEqual(qualify_and_stage_release(
                    non_adjacent, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )["state"], "pending")

                unapproved_partial = build_manifest(approved=True)
                unapproved_partial["approvals"]["approvedBehaviors"] = ["drowsiness", "distraction", "phoneUse", "eating"]
                unapproved_partial["approvals"]["partialReleaseApproved"] = False
                unapproved_partial["approvals"]["reproducedDigest"] = staged["digest"]
                self.assertEqual(qualify_and_stage_release(
                    unapproved_partial, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )["state"], "withheld")

                degraded_registry = root / "degraded_releases.json"
                degraded = build_manifest(approved=True)
                degraded["condition"] = "degraded"
                degraded["approvals"]["reproducedDigest"] = staged["digest"]
                degraded_result = qualify_and_stage_release(
                    degraded, self.five_hour_input, output_dir=root, registry_path=degraded_registry,
                    independent_r_result=self.five_hour_r,
                )
                self.assertEqual(degraded_result["state"], "withheld")
                self.assertEqual(read_benchmark(local_fixture=False, registry_path=degraded_registry), {"state": "pending"})

                full_approval = build_manifest(approved=True)
                full_approval["approvals"]["reproducedDigest"] = staged["digest"]
                approved = qualify_and_stage_release(
                    full_approval, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )
                self.assertEqual(approved["state"], "approved")
                self.assertTrue(any(
                    "Setting: stationary; condition: normal;" in line
                    for line in approved["aggregate"]["limitations"]
                ))
                withdrawn = qualify_and_stage_release(
                    full_approval, self.five_hour_input, output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r, withdraw=True,
                )
                self.assertEqual(withdrawn["state"], "withdrawn")
                self.assertEqual(read_benchmark(local_fixture=False, registry_path=registry), {"state": "withheld"})

    def test_hosted_fastapi_route_gates_and_publishes_via_registry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "releases.json"
            with patch("fixture.benchmark_qualification.run_pinned_r_scoring", return_value=self.five_hour_r):
                staged = qualify_and_stage_release(
                    build_manifest(approved=False), self.five_hour_input,
                    output_dir=root, registry_path=registry,
                    independent_r_result=self.five_hour_r,
                )

                app = FastAPI()
                benchmark_publication.register(app, lambda _req, _auth: nullcontext(),
                                               local_fixture=False, registry_path=registry)

                async def exercise():
                    transport = httpx.ASGITransport(app=app)
                    async with httpx.AsyncClient(transport=transport, base_url="https://hosted.example") as client:
                        pending = await client.get("/api/v1/analysis/benchmark")
                        self.assertEqual(pending.status_code, 200)
                        self.assertEqual(pending.json(), {"state": "pending"})

                        approved_manifest = build_manifest(approved=True)
                        approved_manifest["approvals"]["reproducedDigest"] = staged["digest"]
                        qualify_and_stage_release(
                            approved_manifest, self.five_hour_input,
                            output_dir=root, registry_path=registry,
                            independent_r_result=self.five_hour_r,
                        )
                        approved = await client.get("/api/v1/analysis/benchmark")
                        self.assertEqual(approved.status_code, 200)
                        body = approved.json()
                        self.assertEqual(body["state"], "approved")
                        self.assertEqual(body["result"]["releaseId"], "rafiq-heldout-rc1")

                        synthetic = await client.get("/api/v1/analysis/benchmark?releaseId=synthetic-controlled-release-v1")
                        self.assertEqual(synthetic.status_code, 200)
                        self.assertEqual(synthetic.json(), {"state": "missing"})

                        qualify_and_stage_release(
                            approved_manifest, self.five_hour_input,
                            output_dir=root, registry_path=registry,
                            independent_r_result=self.five_hour_r, withdraw=True,
                        )
                        withdrawn = await client.get("/api/v1/analysis/benchmark")
                        self.assertEqual(withdrawn.status_code, 200)
                        self.assertEqual(withdrawn.json(), {"state": "withheld"})

                asyncio.run(exercise())


if __name__ == "__main__":
    unittest.main()
