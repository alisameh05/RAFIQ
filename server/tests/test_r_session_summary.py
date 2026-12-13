"""Exercise the Phase 2 calculation in the R runtime without a worker or database."""

from csv import DictReader
import json
import shutil
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory


R_DIRECTORY = Path(__file__).resolve().parents[1] / "r"
RSCRIPT = shutil.which("Rscript")
FIXTURE = """
source("session_summary.R")

interval <- function(start, end, state = "usable", codes = character()) {
  list(startMs = start, endMs = end, state = state, observableBehaviors = codes)
}

detection <- function(id, behavior, start, end) {
  list(detectionId = id, behavior = behavior, startMs = start, endMs = end)
}

incident <- function(id, start, end, members) {
  list(incidentId = id, startMs = start, endMs = end, detectionIds = members)
}

session <- function(intervals, detections = list(), incidents = list()) {
  list(sessionId = "session-fixture",
       versions = list(catalog = "baseline-1", model = "fixture-1", policy = "stationary-1"),
       intervals = intervals, detections = detections, incidents = incidents)
}

assert_unavailable <- function(metric) {
  stopifnot(identical(metric$status, "unavailable"), is.null(metric$value),
            is.null(metric$denominator), is.null(metric$sampleSize),
            identical(metric$reason, "insufficientData"))
}

assert_invalid <- function(expression, field) {
  error <- tryCatch({
    force(expression)
    NULL
  }, session_summary_input_error = identity)
  stopifnot(identical(error$field, field))
}
"""


@unittest.skipUnless(RSCRIPT, "Rscript is required to verify session summaries")
class RSessionSummaryTests(unittest.TestCase):
    def test_loopback_mcp_metrics_match_the_versioned_r_fixture(self):
        with TemporaryDirectory() as directory:
            output = Path(directory) / "metrics.tsv"
            trend_output = Path(directory) / "trends.tsv"
            process = subprocess.run(
                [RSCRIPT, "--vanilla", "r/mcp_read_fixture.R", str(output), str(trend_output)],
                cwd=R_DIRECTORY.parent, capture_output=True, text=True, check=False, timeout=30,
            )
            self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
            committed = R_DIRECTORY.parent / "fixture" / "mcp_read_metrics.tsv"
            self.assertEqual(output.read_text(encoding="utf-8"), committed.read_text(encoding="utf-8"))
            committed_trends = committed.with_name("mcp_trend_results.json")
            bundled = json.loads(committed_trends.read_text(encoding="utf-8"))
            with trend_output.open(encoding="utf-8", newline="") as source:
                regenerated = list(DictReader(source, delimiter="\t"))
            self.assertEqual(len(regenerated), len(bundled))
            for actual, expected in zip(regenerated, bundled, strict=True):
                self.assertEqual(actual["analysisVersion"], expected["analysisVersion"])
                self.assertEqual(actual["scopeSessionIds"].split(","), expected["scopeSessionIds"])
                coverage = [None if value == "NA" else float(value) for value in actual["sourceCoverage"].split(",")]
                self.assertEqual(coverage, expected["sourceCoverage"])
                self.assertEqual(int(actual["sampleSize"]), 2)
                self.assertEqual({"metricCode": actual["metricCode"], "value": float(actual["value"]),
                                  "unit": actual["unit"], "method": actual["method"]},
                                 expected["evidence"][0]["figure"])

    def run_r(self, assertions: str) -> None:
        process = subprocess.run(
            [RSCRIPT, "--vanilla", "-"],
            input=FIXTURE + assertions,
            cwd=R_DIRECTORY,
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        self.assertEqual(process.returncode, 0, process.stdout + process.stderr)

    def test_exact_union_and_coverage_at_the_target(self):
        self.run_r("""
codes <- c("drowsiness", "phoneUse")
overlap <- incident("i1", 20000, 60000, c("d1", "d2", "d3"))
sourceSession <- session(
  list(interval(90000, 110000, "deliberatePause"),
       interval(110000, 120000, "observationLoss"),
       interval(0, 90000, codes = codes)),
  list(detection("d1", "drowsiness", 20000, 50000),
       detection("d2", "phoneUse", 40000, 60000),
       detection("d3", "drowsiness", 25000, 30000)),
  list(overlap, overlap)
)
result <- summarize_session(sourceSession, 120000, as.list(codes))
stopifnot(
  identical(result$sessionId, sourceSession$sessionId),
  identical(result$versions, sourceSession$versions),
  identical(result$behaviors, as.list(codes)),
  result$elapsedMs == 120000,
  result$kpis$monitoredMs == 100000,
  result$kpis$incidents$value == 1,
  result$kpis$behaviorDurationMs$value == 40000,
  result$kpis$coverage$overall$value == 0.9,
  result$kpis$coverage$overall$denominator == 100000,
  identical(result$kpis$coverage$belowTarget, FALSE),
  result$kpis$coverage$byBehavior[[1]]$coverage$value == 0.9,
  result$kpis$coverage$byBehavior[[2]]$coverage$value == 0.9
)
""")

    def test_class_gaps_clip_each_detection_before_union(self):
        self.run_r("""
codes <- c("drowsiness", "phoneUse", "eating")
result <- summarize_session(session(
  list(interval(0, 10000, codes = codes[1:2]),
       interval(10000, 20000, codes = codes[1]),
       interval(20000, 30000, "observationLoss"),
       interval(30000, 40000, "deliberatePause"),
       interval(40000, 50000, codes = codes[2]),
       interval(50000, 60000, codes = codes[1])),
  list(detection("d1", "drowsiness", 5000, 59000),
       detection("d2", "phoneUse", 8000, 48000),
       detection("d3", "eating", 10000, 20000)),
  list(incident("i1", 5000, 59000, c("d1", "d2", "d3")))
), 60000, codes)$kpis
stopifnot(
  result$monitoredMs == 50000,
  result$coverage$overall$value == 0.8,
  identical(result$coverage$belowTarget, TRUE),
  identical(vapply(result$coverage$byBehavior, function(x) x$behavior, character(1)), codes),
  identical(vapply(result$coverage$byBehavior, function(x) x$coverage$value, numeric(1)),
            c(0.6, 0.4, 0)),
  result$coverage$byBehavior[[3]]$coverage$status == "available",
  result$behaviorDurationMs$value == 32000
)
""")

    def test_usable_evidence_can_measure_zero(self):
        self.run_r("""
summary <- summarize_session(session(list(interval(0, 10000, codes = "eating"))),
                             10000, "eating")
result <- summary$kpis
stopifnot(
  identical(summary$behaviors, list("eating")),
  result$incidents$status == "available", result$incidents$value == 0,
  result$behaviorDurationMs$status == "available", result$behaviorDurationMs$value == 0,
  result$coverage$overall$value == 1
)
""")

    def test_zero_exposure_has_undefined_coverage_and_behavior(self):
        self.run_r("""
for (case in list(
  list(elapsed = 0, intervals = list()),
  list(elapsed = 10000, intervals = list(interval(0, 10000, "deliberatePause")))
)) {
  result <- summarize_session(session(case$intervals), case$elapsed, "eating")
  stopifnot(result$elapsedMs == case$elapsed, result$kpis$monitoredMs == 0,
            is.null(result$kpis$coverage$belowTarget))
  assert_unavailable(result$kpis$coverage$overall)
  assert_unavailable(result$kpis$coverage$byBehavior[[1]]$coverage)
  assert_unavailable(result$kpis$incidents)
  assert_unavailable(result$kpis$behaviorDurationMs)
}
""")

    def test_exposure_without_observable_classes(self):
        self.run_r("""
for (state in c("observationLoss", "usable")) {
  result <- summarize_session(session(list(interval(0, 10000, state))),
                              10000, "eating")$kpis
  stopifnot(
    result$monitoredMs == 10000,
    result$coverage$overall$status == "available",
    result$coverage$overall$value == as.numeric(state == "usable"),
    result$coverage$overall$denominator == 10000,
    result$coverage$byBehavior[[1]]$coverage$value == 0
  )
  assert_unavailable(result$incidents)
  assert_unavailable(result$behaviorDurationMs)
}
""")

    def test_full_session_distribution_cutoff_and_exact_bin_edges(self):
        self.run_r("""
durations <- c(1999, 2000, 4999, 5000, 9999, 10000, 29999, 30000)
detect <- function(n) lapply(seq_len(n), function(i) {
  codes <- c("eating", "drowsiness")
  detection(paste0("d", i), codes[1L + (i > 8)], 0, durations[1L + ((i - 1L) %% 8)])
})
evaluate <- function(n) summarize_session(
  session(list(interval(0, 15000, codes = c("eating", "drowsiness", "drinking")),
               interval(15000, 30000, "observationLoss")),
          detect(n)), 30000, c("eating", "drowsiness", "drinking", "phoneUse")
)$behaviorAnalysis
individual <- evaluate(30)
stopifnot(identical(individual$distribution$kind, "individual"),
          individual$distribution$sampleSize == 30,
          length(individual$distribution$samples) == 30,
          sum(vapply(individual$distribution$samples, function(sample) sample$durationMs == 30000,
                     logical(1))) == 3)
binned <- evaluate(31)
stopifnot(identical(binned$distribution$kind, "binned"),
          binned$distribution$sampleSize == 31,
          identical(unlist(binned$distribution$bins[[1]]$counts), c(1L, 2L, 2L, 2L, 1L)),
          identical(unlist(binned$distribution$bins[[2]]$counts), c(3L, 6L, 6L, 6L, 2L)),
          identical(unlist(binned$distribution$bins[[3]]$counts), rep(0L, 5)),
          binned$breakdown[[1]]$count == 8, binned$breakdown[[1]]$durationMs == 15000,
          binned$breakdown[[3]]$count == 0, binned$breakdown[[3]]$durationMs == 0,
          is.null(binned$breakdown[[4]]$count), is.null(binned$breakdown[[4]]$durationMs))
""")

    def test_rejects_missing_gapped_and_overlapping_timelines(self):
        self.run_r("""
assert_invalid(summarize_session(session(NULL), 100, "eating"), "intervals")
for (intervals in list(
  list(),
  list(interval(1, 100)),
  list(interval(0, 99)),
  list(interval(0, 49), interval(50, 100, "observationLoss")),
  list(interval(0, 51), interval(50, 100, "observationLoss"))
)) {
  assert_invalid(summarize_session(session(intervals), 100, "eating"), "intervals")
}
""")

    def test_rejects_invalid_bounds_and_missing_records(self):
        self.run_r("""
valid <- session(list(interval(0, 100, codes = "eating")))
for (elapsed in list(-1, "100", Inf, 1.5, NA_real_, 2^53)) {
  assert_invalid(summarize_session(valid, elapsed, "eating"), "elapsedMs")
}
for (field in c("detections", "incidents", "versions")) {
  missing <- valid
  missing[[field]] <- NULL
  assert_invalid(summarize_session(missing, 100, "eating"), field)
}
assert_invalid(summarize_session(valid, 100), "behaviors")
assert_invalid(summarize_session(session(list(interval(0, 101))), 100, "eating"),
               "intervals")
assert_invalid(summarize_session(session(list(interval(0, 0))), 0, "eating"),
               "intervals")
assert_invalid(summarize_session(session(list(interval(0, NULL))), 100, "eating"),
               "intervals.endMs")
assert_invalid(summarize_session(session(list(interval(-1, 100))), 100, "eating"),
               "intervals.startMs")
valid$detections <- list(detection("d1", "eating", 50, 40))
assert_invalid(summarize_session(valid, 100, "eating"), "detections")
valid$detections <- list(detection("d1", "eating", 40, 50))
valid$incidents <- list(incident("i1", 40, 101, "d1"))
assert_invalid(summarize_session(valid, 100, "eating"), "incidents")
valid$incidents <- list(incident("i1", 40, 50, "absent"))
assert_invalid(summarize_session(valid, 100, "eating"), "incidents.detectionIds")
""")

    def test_rejects_invalid_observability_and_unknown_states(self):
        self.run_r("""
for (state in c("observationLoss", "deliberatePause")) {
  assert_invalid(summarize_session(session(list(interval(0, 100, state, "eating"))),
                                   100, "eating"), "intervals.observableBehaviors")
}
for (codes in list("phoneUse", c("eating", "eating"), NULL)) {
  assert_invalid(summarize_session(session(list(interval(0, 100, codes = codes))),
                                   100, "eating"), "intervals.observableBehaviors")
}
assert_invalid(summarize_session(session(list(interval(0, 100, "quiet"))), 100, "eating"),
               "intervals.state")
""")

    def test_confidence_distributions_match_exact_fixtures_and_zero_unavailable_states(self):
        self.run_r("""
codes <- c("drowsiness", "distraction", "phoneUse", "eating", "drinking")
# Normal scores: c(0.1, 0.2, 0.4, 0.6, 0.8, 0.9) -> n=6, min=0.1, q1=0.25, median=0.5, mean=0.5, q3=0.75, max=0.9
# Bins [0,0.2), [0.2,0.4), [0.4,0.6), [0.6,0.8), [0.8,1.0]: 1, 1, 1, 1, 2
# Drowsy scores: c(0.0, 0.1999, 0.2, 0.7999, 1.0) -> n=5, min=0, q1=0.1999, median=0.2, mean=0.43996, q3=0.7999, max=1.0
# Bins: 2, 1, 0, 1, 1
rows <- list(
  list(atMs = 1000, behavior = "Normal", confidence = 0.1),
  list(atMs = 2000, behavior = "Normal", confidence = 0.2),
  list(atMs = 3000, behavior = "Normal", confidence = 0.4),
  list(atMs = 4000, behavior = "Normal", confidence = 0.6),
  list(atMs = 5000, behavior = "Normal", confidence = 0.8),
  list(atMs = 6000, behavior = "Normal", confidence = 0.9),
  list(atMs = 7000, behavior = "Drowsy", confidence = 0.0),
  list(atMs = 8000, behavior = "Drowsy", confidence = 0.1999),
  list(atMs = 9000, behavior = "Drowsy", confidence = 0.2),
  list(atMs = 10000, behavior = "Drowsy", confidence = 0.7999),
  list(atMs = 11000, behavior = "Drowsy", confidence = 1.0),
  # Rows during observationLoss or unobservable behavior must be excluded from usable distributions.
  list(atMs = 25000, behavior = "Normal", confidence = 0.99),
  list(atMs = 12000, behavior = "Eating", confidence = 0.95)
)
src <- session(
  list(interval(0, 20000, codes = c("drowsiness", "distraction")),
       interval(20000, 30000, "observationLoss"))
)
src$datasetRows <- rows
res <- summarize_session(src, 30000, codes)$behaviorAnalysis$confidenceDistributions
stopifnot(length(res) == 6L)
by_name <- setNames(res, vapply(res, `[[`, character(1), "behavior"))

norm <- by_name[["normal"]]
stopifnot(
  norm$status == "available",
  norm$count == 6L,
  abs(norm$min - 0.1) <= 1e-6,
  abs(norm$q1 - 0.25) <= 1e-6,
  abs(norm$median - 0.5) <= 1e-6,
  abs(norm$mean - 0.5) <= 1e-6,
  abs(norm$q3 - 0.75) <= 1e-6,
  abs(norm$max - 0.9) <= 1e-6,
  identical(unlist(norm$bins), c(1L, 1L, 1L, 1L, 2L))
)

drowsy <- by_name[["drowsiness"]]
stopifnot(
  drowsy$status == "available",
  drowsy$count == 5L,
  abs(drowsy$min - 0.0) <= 1e-6,
  abs(drowsy$q1 - 0.1999) <= 1e-6,
  abs(drowsy$median - 0.2) <= 1e-6,
  abs(drowsy$mean - 0.43996) <= 1e-6,
  abs(drowsy$q3 - 0.7999) <= 1e-6,
  abs(drowsy$max - 1.0) <= 1e-6,
  identical(unlist(drowsy$bins), c(2L, 1L, 0L, 1L, 1L))
)

# Observable with 0 samples -> available with count = 0 and zero bins
dist <- by_name[["distraction"]]
stopifnot(
  dist$status == "available",
  dist$count == 0L,
  is.null(dist$min), is.null(dist$q1), is.null(dist$median),
  is.null(dist$mean), is.null(dist$q3), is.null(dist$max),
  identical(unlist(dist$bins), rep(0L, 5L))
)

# Unobservable behavior -> unavailable with NULL count and NULL bins
eat <- by_name[["eating"]]
stopifnot(
  eat$status == "unavailable",
  is.null(eat$count), is.null(eat$bins),
  is.null(eat$min), is.null(eat$mean), is.null(eat$max)
)
""")

    def test_legacy_detections_supply_confidence_distributions_when_dataset_rows_absent(self):
        self.run_r("""
src <- session(
  list(interval(0, 20000, codes = c("drowsiness", "phoneUse"))),
  list(list(detectionId = "d1", behavior = "drowsiness", startMs = 1000, endMs = 4000, confidence = 0.75),
       list(detectionId = "d2", behavior = "drowsiness", startMs = 6000, endMs = 9000, confidence = 0.95))
)
res <- summarize_session(src, 20000, c("drowsiness", "phoneUse"))$behaviorAnalysis$confidenceDistributions
by_name <- setNames(res, vapply(res, `[[`, character(1), "behavior"))
stopifnot(
  by_name[["normal"]]$status == "available",
  by_name[["normal"]]$count == 0L,
  by_name[["drowsiness"]]$count == 2L,
  abs(by_name[["drowsiness"]]$mean - 0.85) <= 1e-6,
  abs(by_name[["drowsiness"]]$q1 - 0.8) <= 1e-6,
  abs(by_name[["drowsiness"]]$q3 - 0.9) <= 1e-6,
  identical(unlist(by_name[["drowsiness"]]$bins), c(0L, 0L, 0L, 1L, 1L)),
  by_name[["phoneUse"]]$count == 0L
)
bad <- src
bad$datasetRows <- list(list(atMs = 1000, behavior = "Unknown", confidence = 0.5))
assert_invalid(summarize_session(bad, 20000, c("drowsiness", "phoneUse")), "datasetRows.behavior")
bad2 <- src
bad2$datasetRows <- list(list(atMs = 1000, behavior = "Normal", confidence = 1.2))
assert_invalid(summarize_session(bad2, 20000, c("drowsiness", "phoneUse")), "datasetRows.confidence")
""")
