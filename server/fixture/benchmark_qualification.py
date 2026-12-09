"""Qualify held-out benchmark runs in pinned R and stage versioned releases."""

import argparse
import json
from math import isclose
from pathlib import Path
import shutil
import subprocess
import tempfile
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, ValidationError, model_validator

from fixture.benchmark_publication import (
    Benchmark,
    Release,
    ReleaseIndex,
    benchmark_fingerprint,
)


BASELINE_BEHAVIORS = ("drowsiness", "distraction", "phoneUse", "eating", "drinking")
Behavior = Literal["drowsiness", "distraction", "phoneUse", "eating", "drinking"]
Version = Annotated[str, Field(min_length=1, max_length=64)]
NonEmptyText = Annotated[str, Field(min_length=1, max_length=250)]

# PRD §8.3 / TRD §8 baseline targets (precision, recall)
CLASS_TARGETS: dict[Behavior, tuple[float, float]] = {
    "drowsiness": (0.90, 0.90),
    "distraction": (0.85, 0.85),
    "phoneUse": (0.85, 0.80),
    "eating": (0.85, 0.80),
    "drinking": (0.85, 0.80),
}
MAX_FALSE_WARNINGS_PER_HOUR = 2.0
MAX_WARNING_DELAY_P95_MS = 750.0
MIN_NORMAL_OVERALL_COVERAGE = 0.90
MIN_HELD_OUT_DRIVERS = 5
MIN_STAGED_EPISODES_PER_CLASS = 20
MIN_HELD_OUT_MONITORED_HOURS = 5.0
MIN_CHROME_RUN_MINUTES = 30.0
MIN_LOGICAL_CORES = 4
MIN_RAM_GB = 8.0


class BenchmarkQualificationError(Exception):
    """Raised when freeze, split, R scoring, reproduction or approval checks fail."""


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class SplitManifest(StrictModel):
    developmentDrivers: Annotated[list[Version], Field(min_length=1)]
    calibrationDrivers: Annotated[list[Version], Field(min_length=1)]
    heldOutDrivers: Annotated[list[Version], Field(min_length=1)]
    stagedEpisodesByBehavior: dict[Behavior, Annotated[int, Field(ge=0)]]
    heldOutMonitoredHours: Annotated[FiniteFloat, Field(gt=0)]

    @model_validator(mode="after")
    def check_splits(self):
        dev = set(self.developmentDrivers)
        cal = set(self.calibrationDrivers)
        held = set(self.heldOutDrivers)
        if len(dev) != len(self.developmentDrivers) or len(cal) != len(self.calibrationDrivers) or len(held) != len(self.heldOutDrivers):
            raise ValueError("Driver identifiers within a split must be distinct")
        if (dev & cal) or (dev & held) or (cal & held):
            raise ValueError("Development, calibration and held-out splits must be driver-disjoint")
        if len(held) < MIN_HELD_OUT_DRIVERS:
            raise ValueError(f"At least {MIN_HELD_OUT_DRIVERS} held-out drivers are required")
        if self.heldOutMonitoredHours < MIN_HELD_OUT_MONITORED_HOURS:
            raise ValueError(f"At least {MIN_HELD_OUT_MONITORED_HOURS} held-out monitored hours are required")
        for behavior in BASELINE_BEHAVIORS:
            if behavior not in self.stagedEpisodesByBehavior:
                raise ValueError(f"Missing staged episode count for {behavior}")
            if self.stagedEpisodesByBehavior[behavior] < MIN_STAGED_EPISODES_PER_CLASS:
                raise ValueError(
                    f"Behavior {behavior} requires at least {MIN_STAGED_EPISODES_PER_CLASS} staged positive episodes"
                )
        return self


class ChromeRunRecord(StrictModel):
    chromeMajor: Annotated[int, Field(ge=1)]
    chromeVersion: Version
    osBuild: NonEmptyText
    logicalCores: Annotated[int, Field(ge=MIN_LOGICAL_CORES)]
    ramGb: Annotated[FiniteFloat, Field(ge=MIN_RAM_GB)]
    cameraMode: Literal["720p@30fps"]
    inferenceMode: Literal["cpu-only"]
    runMinutes: Annotated[FiniteFloat, Field(ge=MIN_CHROME_RUN_MINUTES)]

    @model_validator(mode="after")
    def check_windows_11(self):
        if "windows 11" not in self.osBuild.lower():
            raise ValueError("Reference runs require Windows 11 x64")
        return self


class ApprovalRecord(StrictModel):
    independentReviewer: Version | None = None
    reproducedDigest: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")] | None = None
    aliSamehApprovalRef: Version | None = None
    approvedBehaviors: Annotated[list[Behavior], Field(min_length=1, max_length=5)] | None = None
    partialReleaseApproved: bool = False

    @model_validator(mode="after")
    def check_partial_release(self):
        if self.approvedBehaviors is not None:
            if len(set(self.approvedBehaviors)) != len(self.approvedBehaviors):
                raise ValueError("Approved behavior list must not contain duplicates")
            if len(self.approvedBehaviors) < len(BASELINE_BEHAVIORS) and self.partialReleaseApproved and not self.aliSamehApprovalRef:
                raise ValueError("Partial baseline class release requires Ali Sameh approval")
        return self


class QualifyManifest(StrictModel):
    releaseId: Version
    scope: NonEmptyText
    condition: Literal["normal", "degraded"]
    setting: Literal["stationary", "simulator"]
    institutionalApprovalRef: Version
    consentProtocolVersion: Version
    adjudicationLogRef: Version
    preScoringFreezeRef: Version
    warningPolicyRef: Version
    calibratedThresholds: dict[Behavior, Annotated[FiniteFloat, Field(ge=0.0, le=1.0)]]
    splits: SplitManifest
    chromeMatrix: list[ChromeRunRecord] = Field(default_factory=list)
    approvals: ApprovalRecord = Field(default_factory=ApprovalRecord)
    limitations: Annotated[list[NonEmptyText], Field(min_length=1)]

    @model_validator(mode="after")
    def check_non_synthetic(self):
        if self.releaseId.startswith("synthetic-"):
            raise ValueError("Held-out qualification releaseId cannot use the synthetic prefix")
        if set(self.calibratedThresholds) != set(BASELINE_BEHAVIORS):
            raise ValueError("Calibrated thresholds must be frozen for all five baseline behaviors")
        return self


def run_pinned_r_scoring(scoring_input: dict, *, r_dir: Path | None = None) -> dict:
    """Execute pinned R scoring through server/r/score_benchmark.R and return parsed JSON."""
    rscript = shutil.which("Rscript")
    if not rscript:
        raise BenchmarkQualificationError("Rscript executable is required to score the benchmark")
    resolved_r_dir = r_dir if r_dir is not None else Path(__file__).resolve().parents[1] / "r"
    scorer = resolved_r_dir / "score_benchmark.R"
    if not scorer.is_file():
        raise BenchmarkQualificationError(f"Missing pinned R scorer at {scorer}")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        input_path = root / "input.json"
        output_path = root / "output.json"
        with input_path.open("w", encoding="utf-8") as handle:
            json.dump(scoring_input, handle, allow_nan=False, separators=(",", ":"))
        proc = subprocess.run(
            [rscript, "--vanilla", str(scorer), str(input_path), str(output_path)],
            cwd=resolved_r_dir,
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
        if proc.returncode != 0:
            raise BenchmarkQualificationError(f"Pinned R scoring failed: {proc.stderr or proc.stdout}")
        return json.loads(output_path.read_text(encoding="utf-8"))


def verify_reproduction(primary: object, reproduced: object, *, abs_tol: float = 1e-6, path: str = "root") -> None:
    """Verify exact counts/structure and float parity within 1e-6 across two independent R runs."""
    if type(primary) is bool or type(reproduced) is bool:
        if primary is not reproduced:
            raise BenchmarkQualificationError(f"Reproduction mismatch at {path}: {primary!r} != {reproduced!r}")
        return
    if type(primary) is int and type(reproduced) is int:
        if primary != reproduced:
            raise BenchmarkQualificationError(f"Exact count mismatch at {path}: {primary} != {reproduced}")
        return
    if isinstance(primary, (int, float)) and isinstance(reproduced, (int, float)):
        if not isclose(float(primary), float(reproduced), rel_tol=0.0, abs_tol=abs_tol):
            raise BenchmarkQualificationError(f"Numeric mismatch at {path}: {primary} != {reproduced}")
        return
    if type(primary) is not type(reproduced):
        raise BenchmarkQualificationError(f"Type mismatch at {path}: {type(primary).__name__} != {type(reproduced).__name__}")
    if isinstance(primary, dict):
        if set(primary) != set(reproduced):
            raise BenchmarkQualificationError(f"Keys mismatch at {path}")
        for key in primary:
            verify_reproduction(primary[key], reproduced[key], abs_tol=abs_tol, path=f"{path}.{key}")
        return
    if isinstance(primary, list):
        if len(primary) != len(reproduced):
            raise BenchmarkQualificationError(f"Length mismatch at {path}")
        for idx, (left, right) in enumerate(zip(primary, reproduced, strict=True)):
            verify_reproduction(left, right, abs_tol=abs_tol, path=f"{path}[{idx}]")
        return
    if primary != reproduced:
        raise BenchmarkQualificationError(f"Value mismatch at {path}: {primary!r} != {reproduced!r}")


def evaluate_sm_gates(
    r_result: dict,
    *,
    condition: Literal["normal", "degraded"],
    evaluated_behaviors: tuple[Behavior, ...] = BASELINE_BEHAVIORS,
) -> dict:
    """Evaluate SM-02 through SM-05 release gates against pinned R output."""
    by_behavior = r_result.get("byBehavior", {})
    class_dispositions: dict[str, dict] = {}
    for behavior in evaluated_behaviors:
        if behavior not in CLASS_TARGETS:
            raise BenchmarkQualificationError(f"Unsupported or separately gated behavior: {behavior}")
        entry = by_behavior.get(behavior)
        if not entry:
            class_dispositions[behavior] = {
                "passed": False,
                "precision": None,
                "recall": None,
                "precisionTarget": CLASS_TARGETS[behavior][0],
                "recallTarget": CLASS_TARGETS[behavior][1],
                "reason": "Missing class scoring result",
            }
            continue
        p_val = entry["precision"]["value"]
        r_val = entry["recall"]["value"]
        p_target, r_target = CLASS_TARGETS[behavior]
        passed = p_val is not None and r_val is not None and p_val >= p_target and r_val >= r_target
        reason = None if passed else (
            f"Precision {p_val} / recall {r_val} below {p_target:.2f}/{r_target:.2f} target"
        )
        class_dispositions[behavior] = {
            "passed": passed,
            "precision": p_val,
            "recall": r_val,
            "precisionTarget": p_target,
            "recallTarget": r_target,
            "reason": reason,
        }

    false_rate = r_result["warnings"]["falsePerMonitoredHour"]["value"]
    delay_p95 = r_result["warnings"]["delay"]["p95"]
    overall_cov = r_result["overallCoverage"]["value"]
    false_ok = false_rate is not None and false_rate <= MAX_FALSE_WARNINGS_PER_HOUR
    delay_ok = delay_p95 is not None and delay_p95 <= MAX_WARNING_DELAY_P95_MS
    coverage_ok = True if condition == "degraded" else (
        overall_cov is not None and overall_cov >= MIN_NORMAL_OVERALL_COVERAGE
    )
    system_passed = false_ok and delay_ok and coverage_ok
    all_classes_passed = all(item["passed"] for item in class_dispositions.values())
    return {
        "condition": condition,
        "classDispositions": class_dispositions,
        "systemGates": {
            "falseWarningsPerHour": false_ok,
            "warningDelayP95Ms": delay_ok,
            "overallCoverage": coverage_ok,
        },
        "allClassesPassed": all_classes_passed,
        "systemPassed": system_passed,
        "passed": all_classes_passed and system_passed,
    }


def _ratio_metric(raw: dict, sample_size: int, unavailable_reason: str) -> dict:
    if raw["value"] is None or not raw["denominator"]:
        return {"status": "unavailable", "reason": unavailable_reason}
    return {
        "status": "available",
        "value": float(raw["value"]),
        "unit": "ratio",
        "denominator": int(raw["denominator"]),
        "sampleSize": int(sample_size),
        "reason": None,
    }


def _delay_metric(value: float | None, matched_episodes: int) -> dict:
    if value is None or matched_episodes <= 0:
        return {"status": "unavailable", "reason": "No matched warning delays recorded"}
    return {
        "status": "available",
        "value": float(value),
        "unit": "ms",
        "denominator": None,
        "sampleSize": int(matched_episodes),
        "reason": None,
    }


def build_benchmark_aggregate(
    manifest: QualifyManifest,
    r_result: dict,
    *,
    withheld_reasons: dict[str, str] | None = None,
) -> dict:
    """Convert pinned R score_benchmark.R output into a validated Benchmark aggregate dict."""
    withheld = withheld_reasons or {}
    exposure = r_result["exposure"]
    monitored_samples = int(exposure["monitoredSamples"])
    versions = r_result["versions"]
    warnings_block = r_result["warnings"]
    monitored_hours = float(warnings_block["exposureMs"]) / 3_600_000.0
    matched_delays = int(warnings_block["delay"]["matchedEpisodes"])

    classes = []
    for behavior in BASELINE_BEHAVIORS:
        raw = r_result["byBehavior"][behavior]
        coverage_metric = _ratio_metric(raw["coverage"], monitored_samples, "No monitored exposure for class coverage")
        if behavior in withheld:
            reason = withheld[behavior]
            withheld_metric = {"status": "withheld", "reason": reason}
            classes.append({
                "behavior": behavior,
                "tp": "withheld",
                "fp": "withheld",
                "tn": "withheld",
                "fn": "withheld",
                "unusableFrameCount": "withheld",
                "precision": withheld_metric,
                "recall": withheld_metric,
                "f1": withheld_metric,
                "accuracy": withheld_metric,
                "coverage": coverage_metric,
            })
            continue
        confusion = raw["confusion"]
        counts = raw["counts"]
        scored = int(counts["scored"])
        classes.append({
            "behavior": behavior,
            "tp": int(confusion["tp"]),
            "fp": int(confusion["fp"]),
            "tn": int(confusion["tn"]),
            "fn": int(confusion["fn"]),
            "unusableFrameCount": int(counts["referenceUnusable"]),
            "precision": _ratio_metric(raw["precision"], scored, "No predicted positives for precision"),
            "recall": _ratio_metric(raw["recall"], scored, "No reference positives for recall"),
            "f1": _ratio_metric(raw["f1"], scored, "No positive denominator for F1"),
            "accuracy": _ratio_metric(raw["accuracy"], scored, "No scored frames for accuracy"),
            "coverage": coverage_metric,
        })

    false_rate = warnings_block["falsePerMonitoredHour"]
    false_count = int(warnings_block["counts"]["false"])
    if false_rate["value"] is None or monitored_hours <= 0:
        false_metric = {"status": "unavailable", "reason": "No monitored exposure for false-warning rate"}
    else:
        false_metric = {
            "status": "available",
            "value": float(false_rate["value"]),
            "unit": "perHour",
            "denominator": monitored_hours,
            "sampleSize": false_count,
            "reason": None,
        }

    p50_metric = _delay_metric(warnings_block["delay"]["p50"], matched_delays)
    p95_metric = _delay_metric(warnings_block["delay"]["p95"], matched_delays)
    max_metric = _delay_metric(warnings_block["delay"]["max"], matched_delays)
    method_meta = r_result["method"]
    provenance_note = (
        f"Setting: {manifest.setting}; condition: {manifest.condition}; "
        f"rules: {method_meta['predictedUnavailable']}, {method_meta['uncertainIntervals']}."
    )[:250]
    limitations = list(manifest.limitations)
    if provenance_note not in limitations:
        limitations.append(provenance_note)

    aggregate = {
        "releaseId": manifest.releaseId,
        "scope": manifest.scope,
        "sample": len(manifest.splits.heldOutDrivers),
        "sampleUnit": "participants",
        "datasetVersion": versions["dataset"],
        "annotationVersion": versions["labels"],
        "scoringVersion": method_meta["version"],
        "versions": {
            "catalog": versions["catalog"],
            "model": versions["bundle"],
            "policy": versions["policy"],
            "runtime": versions["runtime"],
        },
        "method": method_meta["version"],
        "classes": classes,
        "overallCoverage": _ratio_metric(
            r_result["overallCoverage"],
            monitored_samples,
            "No monitored exposure for overall coverage",
        ),
        "monitoredHours": monitored_hours,
        "falseWarningsPerHour": false_metric,
        "warningDelayP95Ms": p95_metric,
        "warningDelay": [
            {"statistic": "p50", "metric": p50_metric},
            {"statistic": "p95", "metric": p95_metric},
            {"statistic": "maximum", "metric": max_metric},
        ],
        "limitations": limitations,
    }
    Benchmark.model_validate(aggregate)
    return aggregate


def _has_two_chrome_majors(matrix: list[ChromeRunRecord]) -> bool:
    majors = sorted({item.chromeMajor for item in matrix})
    return len(majors) >= 2 and majors[-1] - majors[-2] == 1


def _validate_normal_scored_inputs(manifest: QualifyManifest, primary: dict) -> float:
    actual_hours = float(primary["exposure"]["monitoredSamples"]) * 100.0 / 3_600_000.0
    if manifest.condition != "normal":
        return actual_hours
    if actual_hours < MIN_HELD_OUT_MONITORED_HOURS:
        raise BenchmarkQualificationError(
            f"Normal held-out release requires at least {MIN_HELD_OUT_MONITORED_HOURS} monitored hours, got {actual_hours:.4f}"
        )
    delay_by_behavior = primary["warnings"].get("delayByBehavior", {})
    for behavior in BASELINE_BEHAVIORS:
        scored_episodes = int(delay_by_behavior.get(behavior, {}).get("qualifiedEpisodes", 0))
        if scored_episodes < MIN_STAGED_EPISODES_PER_CLASS:
            raise BenchmarkQualificationError(
                f"Scored data for {behavior} has {scored_episodes} episodes; "
                f"at least {MIN_STAGED_EPISODES_PER_CLASS} are required"
            )
    return actual_hours


def _compute_release_state(
    manifest: QualifyManifest,
    gates: dict,
    digest: str,
    *,
    withdraw: bool,
) -> Literal["approved", "pending", "withheld", "withdrawn"]:
    approved_set = set(manifest.approvals.approvedBehaviors or BASELINE_BEHAVIORS)
    all_five = approved_set == set(BASELINE_BEHAVIORS)
    partial_ok = (
        not all_five
        and manifest.approvals.partialReleaseApproved
        and bool(manifest.approvals.aliSamehApprovalRef)
        and all(gates["classDispositions"][b]["passed"] for b in approved_set)
    )
    classes_ok = (gates["allClassesPassed"] and all_five) or partial_ok
    if withdraw:
        return "withdrawn"
    if manifest.condition != "normal" or not gates["systemPassed"] or not classes_ok:
        return "withheld"
    approvals_ok = (
        bool(manifest.approvals.independentReviewer)
        and manifest.approvals.reproducedDigest == digest
        and bool(manifest.approvals.aliSamehApprovalRef)
        and _has_two_chrome_majors(manifest.chromeMatrix)
    )
    return "approved" if approvals_ok else "pending"


def _write_registry_entry(
    release_id: str,
    state: Literal["approved", "pending", "withheld", "withdrawn"],
    aggregate: dict,
    digest: str,
    *,
    output_dir: Path,
    registry_path: Path,
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    registry_path.parent.mkdir(parents=True, exist_ok=True)
    artifact_name = f"{release_id}.json"
    if state == "approved":
        (output_dir / artifact_name).write_text(
            json.dumps(aggregate, indent=2, allow_nan=False) + "\n",
            encoding="utf-8",
        )
        entry = Release(state="approved", artifact=artifact_name, digest=digest)
    else:
        entry = Release(state=state)

    if registry_path.is_file():
        index = ReleaseIndex.model_validate_json(registry_path.read_text(encoding="utf-8"))
        releases = dict(index.releases)
        current = index.current
    else:
        releases = {}
        current = None
    releases[release_id] = entry
    if state == "approved":
        current = release_id
    elif current is None and state == "pending":
        current = release_id
    updated_index = ReleaseIndex(current=current, releases=releases)
    registry_path.write_text(updated_index.model_dump_json(indent=2) + "\n", encoding="utf-8")


def qualify_and_stage_release(
    manifest_data: dict,
    scoring_input: dict,
    *,
    output_dir: Path,
    registry_path: Path,
    independent_r_result: dict | None = None,
    withdraw: bool = False,
) -> dict:
    """Run pinned R scoring, verify reproducibility and gates, and stage the release index."""
    try:
        manifest = QualifyManifest.model_validate(manifest_data)
    except ValidationError as error:
        raise BenchmarkQualificationError(str(error)) from error

    primary = run_pinned_r_scoring(scoring_input)
    reproduced = independent_r_result if independent_r_result is not None else run_pinned_r_scoring(scoring_input)
    verify_reproduction(primary, reproduced)
    actual_hours = _validate_normal_scored_inputs(manifest, primary)

    gates = evaluate_sm_gates(primary, condition=manifest.condition, evaluated_behaviors=BASELINE_BEHAVIORS)
    approved_set = set(manifest.approvals.approvedBehaviors or BASELINE_BEHAVIORS)
    withheld_reasons: dict[str, str] = {}
    for behavior in BASELINE_BEHAVIORS:
        disp = gates["classDispositions"][behavior]
        if behavior not in approved_set:
            withheld_reasons[behavior] = disp["reason"] or "Withheld by release disposition"
        elif not disp["passed"]:
            withheld_reasons[behavior] = disp["reason"] or "Class gate not met"

    aggregate = build_benchmark_aggregate(manifest, primary, withheld_reasons=withheld_reasons)
    digest = benchmark_fingerprint(aggregate)
    state = _compute_release_state(manifest, gates, digest, withdraw=withdraw)
    _write_registry_entry(
        manifest.releaseId, state, aggregate, digest,
        output_dir=output_dir, registry_path=registry_path,
    )

    return {
        "releaseId": manifest.releaseId,
        "state": state,
        "digest": digest,
        "gates": gates,
        "actualMonitoredHours": actual_hours,
        "chromeMajors": sorted({item.chromeMajor for item in manifest.chromeMatrix}),
        "aggregate": aggregate,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Score and stage a held-out RAFIQ benchmark release.")
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--scoring-input", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--registry", required=True, type=Path)
    parser.add_argument("--independent-r-result", type=Path)
    parser.add_argument("--withdraw", action="store_true")
    args = parser.parse_args(argv)
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    scoring_input = json.loads(args.scoring_input.read_text(encoding="utf-8"))
    independent = (
        json.loads(args.independent_r_result.read_text(encoding="utf-8"))
        if args.independent_r_result is not None else None
    )
    result = qualify_and_stage_release(
        manifest,
        scoring_input,
        output_dir=args.output_dir,
        registry_path=args.registry,
        independent_r_result=independent,
        withdraw=args.withdraw,
    )
    print(json.dumps({
        "releaseId": result["releaseId"],
        "state": result["state"],
        "digest": result["digest"],
        "gatesPassed": result["gates"]["passed"],
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
