"""Validate and resolve approved aggregate benchmark revisions."""

from dataclasses import dataclass
from hashlib import sha256
import json
from math import isclose
import os
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Header, Query, Request
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator

from fixture.sessions import SessionProblem


Version = Annotated[str, Field(min_length=1, max_length=64)]
Count = Annotated[int, Field(ge=0)]
Positive = Annotated[FiniteFloat, Field(ge=0)]
CLASS_METRICS = ("precision", "recall", "f1", "accuracy", "coverage")
SYNTHETIC_RELEASE_ID = "synthetic-controlled-release-v1"


class AggregateModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Metric(AggregateModel):
    status: Literal["available", "unavailable", "withheld"]
    value: Positive | None = None
    unit: Literal["ratio", "perHour", "ms"] | None = None
    reason: Annotated[str, Field(min_length=1, max_length=250)] | None = None
    denominator: Positive | None = None
    sampleSize: Count | None = None

    @model_validator(mode="after")
    def check_availability(self):
        if self.status == "available":
            if self.value is None or self.unit is None or self.reason is not None:
                raise ValueError("Measured metric needs a value and unit")
            if self.unit == "ratio" and self.value > 1:
                raise ValueError("Ratio is outside its range")
        elif self.reason is None or self.value is not None or self.denominator is not None or self.sampleSize is not None:
            raise ValueError("Unavailable metric needs a reason without measurements")
        return self


class BenchmarkClass(AggregateModel):
    behavior: Literal["drowsiness", "distraction", "phoneUse", "eating", "drinking"]
    precision: Metric
    recall: Metric
    f1: Metric
    accuracy: Metric
    coverage: Metric
    tp: Count | Literal["withheld", "missing"]
    fp: Count | Literal["withheld", "missing"]
    tn: Count | Literal["withheld", "missing"]
    fn: Count | Literal["withheld", "missing"]
    unusableFrameCount: Count | Literal["withheld", "missing"]

    @model_validator(mode="after")
    def check_counts(self):
        for name in CLASS_METRICS:
            metric = getattr(self, name)
            if metric.status == "available" and metric.unit != "ratio":
                raise ValueError("Class metrics use ratios")
        count_fields = (self.tp, self.fp, self.tn, self.fn, self.unusableFrameCount)
        if not all(isinstance(value, int) for value in count_fields):
            if "withheld" in count_fields and any(getattr(self, field).status == "available"
                                                  for field in CLASS_METRICS[:-1]):
                raise ValueError("Scored metrics cannot disclose withheld counts")
            return self
        tp, fp, tn, fn, _ = count_fields
        scored = tp + fp + tn + fn
        for field, numerator, denominator in (
            ("precision", tp, tp + fp), ("recall", tp, tp + fn),
            ("f1", 2 * tp, 2 * tp + fp + fn), ("accuracy", tp + tn, scored),
        ):
            metric = getattr(self, field)
            if metric.status == "available" and (
                not denominator or metric.denominator != denominator
                or not isclose(metric.value, numerator / denominator, abs_tol=1e-12)
            ):
                raise ValueError(f"{field} differs from its counts")
        return self


class Delay(AggregateModel):
    statistic: Literal["p50", "p95", "maximum"]
    metric: Metric


class Versions(AggregateModel):
    catalog: Version
    model: Version
    runtime: Version
    policy: Version


class Benchmark(AggregateModel):
    releaseId: Version
    datasetVersion: Version
    annotationVersion: Version
    scoringVersion: Version
    versions: Versions
    method: Version
    scope: Annotated[str, Field(min_length=1, max_length=250)]
    sample: Count
    sampleUnit: Literal["participants", "episodes"]
    classes: Annotated[list[BenchmarkClass], Field(min_length=1, max_length=5)]
    overallCoverage: Metric
    monitoredHours: Positive
    falseWarningsPerHour: Metric
    warningDelayP95Ms: Metric
    warningDelay: Annotated[list[Delay], Field(max_length=3)]
    limitations: Annotated[list[Annotated[str, Field(min_length=1, max_length=250)]], Field(min_length=1)]

    @model_validator(mode="after")
    def check_aggregate(self):
        classes = [item.behavior for item in self.classes]
        if len(set(classes)) != len(classes):
            raise ValueError("Behavior classes must be distinct")
        delays = {delay.statistic: delay.metric for delay in self.warningDelay}
        if len(delays) != len(self.warningDelay) or delays.get("p95") != self.warningDelayP95Ms:
            raise ValueError("Published warning delay p95 fields must agree")
        expected_units = [(self.overallCoverage, "ratio"), (self.falseWarningsPerHour, "perHour"),
                          *((delay, "ms") for delay in delays.values())]
        if any(metric.status == "available" and metric.unit != unit for metric, unit in expected_units):
            raise ValueError("Aggregate units differ from the benchmark contract")
        false_rate = self.falseWarningsPerHour
        if false_rate.status == "available" and (
            not self.monitoredHours or false_rate.denominator != self.monitoredHours
            or false_rate.sampleSize is None
            or not isclose(false_rate.value, false_rate.sampleSize / self.monitoredHours, abs_tol=1e-12)
        ):
            raise ValueError("False warning rate differs from its exposure or count")
        return self


class Release(AggregateModel):
    state: Literal["approved", "pending", "withheld", "withdrawn"]
    artifact: Annotated[str, Field(pattern=r"^[a-z0-9_-]+\.json$")] | None = None
    digest: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")] | None = None

    @model_validator(mode="after")
    def check_approval(self):
        if self.state == "approved" and (not self.artifact or not self.digest):
            raise ValueError("Approved release needs an artifact and fingerprint")
        return self


class ReleaseIndex(AggregateModel):
    current: Version | None
    releases: dict[Version, Release]


class BenchmarkReadError(Exception):
    """An approved artifact or the release index could not be verified."""


def benchmark_fingerprint(result):
    return sha256(json.dumps(result, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


@dataclass(frozen=True)
class BenchmarkSource:
    # `local-fixture` and `local-live` open the labeled synthetic release unless a registry replaces it.
    # Every other mode stays pending without a registry and rejects synthetic artifacts.
    local_mode: bool = True
    registry_path: str | Path | None = None


def runtime_benchmark_source() -> BenchmarkSource:
    return BenchmarkSource(
        local_mode=os.environ.get("RAFIQ_MODE", "local-fixture") in ("local-fixture", "local-live"),
        registry_path=os.environ.get("RAFIQ_BENCHMARK_REGISTRY") or None,
    )


def _is_synthetic_release(release_id: str, result: dict | None = None) -> bool:
    if release_id == SYNTHETIC_RELEASE_ID or release_id.startswith("synthetic-"):
        return True
    if result is None:
        return False
    return (
        str(result.get("datasetVersion", "")).startswith("synthetic-")
        or str(result.get("scope", "")).lower().startswith("synthetic ")
    )


def read_benchmark(*, local_mode: bool | None = None, release_id: str | None = None,
                   registry_path: str | Path | None = None):
    if local_mode is None:
        source = runtime_benchmark_source()
        local_mode = source.local_mode
        if registry_path is None:
            registry_path = source.registry_path
    if not local_mode:
        if release_id is not None and _is_synthetic_release(release_id):
            return {"state": "missing"}
        configured = registry_path if registry_path is not None else os.environ.get("RAFIQ_BENCHMARK_REGISTRY") or None
        if configured is None:
            return {"state": "missing" if release_id else "pending"}
        registry = Path(configured)
    else:
        registry = Path(registry_path) if registry_path is not None else Path(__file__).with_name("benchmark_releases.json")
    try:
        index = ReleaseIndex.model_validate_json(registry.read_text(encoding="utf-8"))
        if release_id is None and index.current is None:
            return {"state": "pending"}
        reference = release_id if release_id is not None else index.current
        if not local_mode and _is_synthetic_release(reference):
            raise ValueError("Synthetic release cannot be published to hosted accounts")
        release = index.releases.get(reference)
        if release is None:
            return {"state": "missing"}
        if release.state == "withdrawn":
            return {"state": "withheld"}
        if release.state != "approved":
            return {"state": release.state}
        result = json.loads(registry.with_name(release.artifact).read_text(encoding="utf-8"))
        checked = Benchmark.model_validate(result)
        if checked.releaseId != reference or benchmark_fingerprint(result) != release.digest:
            raise ValueError("Approved benchmark fingerprint or reference differs")
        if not local_mode and _is_synthetic_release(reference, result):
            raise ValueError("Synthetic benchmark artifact cannot be published to hosted accounts")
        return {"state": "approved", "result": result}
    except (OSError, ValueError, TypeError) as error:
        raise BenchmarkReadError from error


def report_benchmark(*, local_mode: bool | None = None, release_id: str | None = None,
                     registry_path: str | Path | None = None):
    try:
        return read_benchmark(local_mode=local_mode, release_id=release_id,
                              registry_path=registry_path).get("result")
    except BenchmarkReadError:
        return None


def register(app, access, *, local_mode, registry_path: str | Path | None = None):
    @app.get("/api/v1/analysis/benchmark", operation_id="getBenchmark")
    def read(request: Request, authorization: Annotated[str | None, Header()] = None,
             releaseId: Annotated[str | None, Query(min_length=1, max_length=64)] = None):
        with access(request, authorization):
            try:
                return read_benchmark(local_mode=local_mode, release_id=releaseId,
                                      registry_path=registry_path)
            except BenchmarkReadError:
                raise SessionProblem(503, "benchmark_read_failed", "Benchmark results could not be loaded") from None
