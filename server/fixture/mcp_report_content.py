"""Display values shared by the reviewed report and its exports."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, ValidationError


KINDS = {"session": "Session report", "personalTrend": "Personal trend report"}


class BenchmarkMetric(BaseModel):
    model_config = ConfigDict(strict=True)

    status: Literal["available", "unavailable"]
    value: FiniteFloat | None = None
    unit: str | None = None
    reason: str | None = None

    def complete(self):
        return (self.value is not None and bool(self.unit)) if self.status == "available" else bool(self.reason)


class BenchmarkClass(BaseModel):
    behavior: str
    precision: BenchmarkMetric
    recall: BenchmarkMetric
    f1: BenchmarkMetric
    accuracy: BenchmarkMetric
    coverage: BenchmarkMetric
    tp: Annotated[int, Field(strict=True, ge=0)]
    fp: Annotated[int, Field(strict=True, ge=0)]
    tn: Annotated[int, Field(strict=True, ge=0)]
    fn: Annotated[int, Field(strict=True, ge=0)]
    unusableFrameCount: Annotated[int, Field(strict=True, ge=0)]


class BenchmarkDelay(BaseModel):
    statistic: str
    metric: BenchmarkMetric


class Benchmark(BaseModel):
    model_config = ConfigDict(strict=True)

    datasetVersion: str
    annotationVersion: str
    scoringVersion: str
    versions: dict[str, str]
    method: str
    classes: Annotated[list[BenchmarkClass], Field(min_length=1)]
    overallCoverage: BenchmarkMetric
    monitoredHours: FiniteFloat
    falseWarningsPerHour: BenchmarkMetric
    warningDelayP95Ms: BenchmarkMetric
    warningDelay: list[BenchmarkDelay]
    limitations: Annotated[list[str], Field(min_length=1)]


def complete_benchmark(value):
    try:
        benchmark = Benchmark.model_validate(value)
    except ValidationError:
        return False
    metrics = [benchmark.overallCoverage, benchmark.falseWarningsPerHour, benchmark.warningDelayP95Ms,
               *(delay.metric for delay in benchmark.warningDelay)]
    for behavior in benchmark.classes:
        metrics.extend((behavior.precision, behavior.recall, behavior.f1, behavior.accuracy, behavior.coverage))
    return all(benchmark.versions.get(key) for key in ("catalog", "model", "policy")) and all(
        metric.complete() for metric in metrics)


def display_time(value):
    return f"{datetime.fromisoformat(value):%d %b %Y, %H:%M} UTC"


def source_period(scope):
    span = scope["from"] if scope["from"] == scope["through"] else f"{scope['from']} through {scope['through']}"
    return f"{span} ({scope['timeZone']})"


def figure_description(item):
    metric = item["metric"]
    value = int(metric["value"]) if metric["unit"] in {"count", "ms"} else metric["value"]
    measured = f"{value} {metric['unit']}. {item['method']}"
    sample = (f"Observation unit {item['provenance']['observationUnit']}. "
              f"Sample size {metric['sampleSize']}.")
    if metric["denominator"] is not None:
        sample += f" Denominator {metric['denominator']} {item['denominatorUnit']}."
    return measured, sample


def evidence_versions(provenance):
    return (
        ("Method version", provenance["methodVersion"]),
        ("Analysis version", provenance["analysisVersion"]),
        ("Input revision", provenance["inputRevision"]),
    )


def benchmark_metric(item):
    if item["status"] != "available":
        return f"Unavailable ({item['reason']})"
    return f"{item['value']} {item['unit']}"


def benchmark_details(benchmark):
    return (
        ("Dataset", benchmark["datasetVersion"]),
        ("Annotation and scoring", f"{benchmark['annotationVersion']} · {benchmark['scoringVersion']}"),
        ("Catalog, model and policy", ", ".join(benchmark["versions"][key] for key in ("catalog", "model", "policy"))),
        ("Method", benchmark["method"]),
        ("Overall coverage", benchmark_metric(benchmark["overallCoverage"])),
        ("Monitored time", f"{benchmark['monitoredHours']} hours"),
        ("False warnings", benchmark_metric(benchmark["falseWarningsPerHour"])),
        ("Warning delay (p95)", benchmark_metric(benchmark["warningDelayP95Ms"])),
    )


def benchmark_delays(benchmark):
    return [f"{item['statistic']} {benchmark_metric(item['metric'])}" for item in benchmark["warningDelay"]]


def benchmark_table(benchmark):
    measures = {"precision": "Precision", "recall": "Recall", "f1": "F1",
                "accuracy": "Accuracy", "coverage": "Coverage"}
    counts = {"tp": "True positives", "fp": "False positives", "tn": "True negatives",
              "fn": "False negatives", "unusableFrameCount": "Unusable frames"}
    classes = benchmark["classes"]
    headings = ["Measure", *(item["behavior"].capitalize() for item in classes)]
    rows = [
        [label, *(benchmark_metric(item[key]) if key in measures else str(item[key]) for item in classes)]
        for key, label in (measures | counts).items()
    ]
    return headings, rows
