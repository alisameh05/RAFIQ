"""Synthetic golden checks for the controlled benchmark in the actual R runtime."""

import shutil
import subprocess
import unittest
from pathlib import Path


R_DIRECTORY = Path(__file__).resolve().parents[1] / "r"
RSCRIPT = shutil.which("Rscript")
FIXTURE = """
source("benchmark_score.R")

episode <- function(id, behavior, start, qualification, end) {
  list(episodeId = id, behavior = behavior, startMs = start,
       qualificationMs = qualification, endMs = end)
}

warning <- function(id, visible, behaviors) {
  list(warningId = id, visibleMs = visible, behaviors = behaviors)
}

trace <- function(timestamps, state, default = "absent") {
  list(timestampMs = timestamps, state = rep(state, length(timestamps)),
       behaviors = setNames(rep(list(rep(default, length(timestamps))), 5), benchmark_behaviors))
}

scoring_input <- function(...) {
  list(method = list(version = "benchmark-scoring-v1", predictedUnavailable = "excludeAndReport",
                     uncertainIntervals = "countUncertainAsFalse"),
       versions = list(candidate = "fixture-sha", dataset = "fixture-data", labels = "fixture-labels",
                       catalog = "fixture-catalog", annotationGuide = "fixture-guide",
                       bundle = "fixture-bundle", policy = "fixture-policy", runtime = "fixture-runtime"),
       setup = list(device = "fixture-device", browser = "fixture-browser", condition = "fixture-condition"),
       runs = list(...))
}

golden <- function() {
  timestamps <- seq(1000, 2100, by = 100)
  reference <- trace(timestamps, "monitored")
  prediction <- trace(timestamps, "usable")
  reference$state[8:9] <- c("deliberatePause", "observationLoss")
  prediction$state[c(8, 10)] <- c("deliberatePause", "observationLoss")
  reference$behaviors$drowsiness[c(2:5, 11)] <- "present"
  reference$behaviors$drowsiness[6] <- "unusable"
  reference$behaviors$phoneUse[3:4] <- "present"
  prediction$behaviors$drowsiness[c(2, 5, 6, 9, 11, 12)] <- "present"
  prediction$behaviors$drowsiness[c(1, 3)] <- "unavailable"
  prediction$behaviors$phoneUse[2:3] <- "present"
  for (behavior in benchmark_behaviors) {
    reference$behaviors[[behavior]][7:9] <- "unusable"
    prediction$behaviors[[behavior]][c(8, 10)] <- "unavailable"
  }
  list(runId = "golden-fixture", reference = reference, prediction = prediction,
       episodes = list(episode("d1", "drowsiness", 1100, 1200, 1500),
                       episode("p1", "phoneUse", 1200, 1200, 1400),
                       episode("d2", "drowsiness", 2000, 2000, 2100)),
       warnings = list(warning("before-dwell", 1150, "drowsiness"),
                       warning("combined-match", 1230, c("drowsiness", "phoneUse")),
                       warning("repeated", 1290, c("drowsiness", "distraction")),
                       warning("partial-uncertainty", 1505, c("drowsiness", "distraction")),
                       warning("full-uncertainty", 1630, c("drowsiness", "eating")),
                       warning("during-pause", 1770, "eating"),
                       warning("during-loss", 1810, "eating"),
                       warning("after-episode", 2150, c("drowsiness", "eating"))))
}

assert_invalid <- function(input, field) {
  error <- tryCatch({score_benchmark(input); NULL}, benchmark_input_error = identity)
  stopifnot(identical(error$field, field))
}
"""


@unittest.skipUnless(RSCRIPT, "Rscript is required to verify benchmark scoring")
class RBenchmarkScoreTests(unittest.TestCase):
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

    def test_combined_warning_scoring_and_class_partitions(self):
        self.run_r("""
input <- scoring_input(golden())
score <- score_benchmark(input)
drowsiness <- score$byBehavior$drowsiness
phone <- score$byBehavior$phoneUse
stopifnot(
  identical(score$versions, input$versions), identical(score$setup, input$setup),
  identical(names(score$byBehavior), benchmark_behaviors),
  score$method$samplePeriodMs == 100, score$method$delayPercentiles == "nearestRank",
  score$exposure$samples == 12, score$exposure$monitoredSamples == 11,
  score$exposure$deliberatePauseSamples == 1, score$exposure$lossSamples == 1,
  score$exposure$predictionUsableDuringLossSamples == 1,
  score$exposure$predictionLossWhileReferenceMonitoredSamples == 1,
  score$overallCoverage$value == 9 / 11,
  all(unlist(drowsiness$confusion) == c(3, 1, 0, 1)),
  drowsiness$precision$value == 3 / 4, drowsiness$recall$value == 3 / 4,
  drowsiness$f1$value == 6 / 8, drowsiness$accuracy$value == 3 / 5,
  drowsiness$coverage$value == 5 / 11, drowsiness$referenceUnusableShare$value == 3 / 11,
  drowsiness$counts$excluded == 6, drowsiness$counts$scored == 5,
  drowsiness$counts$referenceUnusable == 3, drowsiness$counts$predictionUnavailable == 3,
  drowsiness$counts$availableOnUnusableReference == 3,
  drowsiness$counts$unavailablePositive == 1, drowsiness$counts$unavailableNegative == 2,
  all(unlist(phone$confusion) == c(1, 1, 5, 1)), phone$coverage$value == 8 / 11,
  is.null(score$byBehavior$eating$precision$value), score$byBehavior$eating$accuracy$value == 1,
  score$warnings$counts$visible == 8, score$warnings$counts$matched == 2,
  score$warnings$counts$false == 6, score$warnings$counts$unmatchedUncertain == 2,
  score$warnings$counts$excludedUncertain == 0,
  score$warnings$counts$duringDeliberatePause == 1, score$warnings$counts$duringObservationLoss == 1,
  score$warnings$exposureMs == 1100, score$warnings$falsePerMonitoredHour$value == 6 / (1100 / 3600000),
  score$warnings$delay$qualifiedEpisodes == 3, score$warnings$delay$matchedEpisodes == 2,
  score$warnings$delay$unmatchedEpisodes == 1, score$warnings$delay$p95 == 30,
  score$warnings$delayByBehavior$drowsiness$unmatchedEpisodes == 1,
  score$warnings$delayByBehavior$phoneUse$p95 == 30,
  is.null(score$warnings$delayByBehavior$drinking$p95)
)
stopifnot(identical(score, score_benchmark(input)))
input$runs[[1]]$warnings <- rev(input$runs[[1]]$warnings)
input$runs[[1]]$episodes <- rev(input$runs[[1]]$episodes)
stopifnot(identical(score, score_benchmark(input)))
""")

    def test_explicit_missing_evidence_rules_and_no_default(self):
        self.run_r("""
input <- scoring_input(golden())
input$method$predictedUnavailable <- "countPositiveAsMiss"
input$method$uncertainIntervals <- "excludeUncertainWarningsAndFullyUnusableSamples"
score <- score_benchmark(input)
drowsiness <- score$byBehavior$drowsiness
stopifnot(
  drowsiness$counts$scored == 6, drowsiness$counts$excluded == 5,
  drowsiness$counts$unavailablePositiveCountedAsMiss == 1,
  drowsiness$confusion$fn == 2, drowsiness$confusion$tn == 0,
  drowsiness$recall$value == 3 / 5, drowsiness$accuracy$value == 3 / 6,
  drowsiness$coverage$value == 5 / 11, score$overallCoverage$value == 9 / 11,
  score$warnings$counts$false == 4, score$warnings$counts$excludedUncertain == 2,
  score$warnings$exposureMs == 1000, score$warnings$falsePerMonitoredHour$value == 14400
)
for (field in names(input$method)) {
  invalid <- input
  invalid$method[[field]] <- NULL
  assert_invalid(invalid, "method")
  invalid$method[[field]] <- "unrecognized"
  assert_invalid(invalid, "method")
}
input$method <- NULL
assert_invalid(input, "method")
""")

    def test_pooled_counts_and_nearest_rank_p95_with_reused_run_local_ids(self):
        self.run_r("""
generate <- function(delay) {
  reference <- trace(seq(0, 700, 100), "monitored")
  prediction <- trace(seq(0, 700, 100), "usable")
  reference$behaviors$drinking[] <- "present"
  prediction$behaviors$drinking[] <- "present"
  list(runId = paste0("synthetic-run-", delay), reference = reference, prediction = prediction,
       episodes = list(episode("fixture-episode", "drinking", 0, 0, 800)),
       warnings = list(warning("fixture-warning", delay, "drinking")))
}
delays <- c(0:17, 413, 756)
input <- do.call(scoring_input, lapply(delays, generate))
score <- score_benchmark(input)
stopifnot(
  score$runCount == 20, score$warnings$exposureMs == 16000,
  score$byBehavior$drinking$confusion$tp == 160,
  score$warnings$delay$qualifiedEpisodes == 20, score$warnings$delay$matchedEpisodes == 20,
  score$warnings$delay$p50 == 9, score$warnings$delay$p90 == 17,
  score$warnings$delay$p95 == 413, score$warnings$delay$max == 756,
  score$warnings$delay$mean == mean(delays), score$warnings$falsePerMonitoredHour$value == 0
)
input$runs <- rev(input$runs)
stopifnot(identical(score, score_benchmark(input)))
""")

    def test_undefined_rates_and_true_zero_distinguished(self):
        self.run_r("""
for (state in c("deliberatePause", "observationLoss")) {
  result <- score_benchmark(scoring_input(list(
    runId = "pause-fixture",
    reference = trace(0, state, "unusable"), prediction = trace(0, state, "unavailable"),
    episodes = list(), warnings = list()
  )))
  coverage <- result$overallCoverage
  warning_rate <- result$warnings$falsePerMonitoredHour
  stopifnot(is.null(result$byBehavior$eating$accuracy$value),
            is.null(result$warnings$delay$p95), result$warnings$delay$matchedEpisodes == 0)
  if (state == "deliberatePause") {
    stopifnot(coverage$denominator == 0, is.null(coverage$value), is.null(warning_rate$value))
  } else {
    stopifnot(coverage$denominator == 1, coverage$value == 0, warning_rate$value == 0)
  }
}
""")

    def test_rejects_misaligned_and_incomplete_traces(self):
        self.run_r("""
for (timestamps in list(c(1000, 1000), c(1000, 1200), c(1100, 1000),
                        c(1000, 1100.1), c(1000, NA_real_), c(1000 + 0i, 1100 + 0i))) {
  run <- golden()
  run$reference$timestampMs <- timestamps
  assert_invalid(scoring_input(run), "reference.timestampMs")
}
run <- golden()
run$prediction$timestampMs <- run$prediction$timestampMs + 1
assert_invalid(scoring_input(run), "prediction.timestampMs")
run <- golden()
run$prediction$state[8] <- "usable"
assert_invalid(scoring_input(run), "prediction.state")
run <- golden()
run$reference$behaviors$drowsiness[9] <- "absent"
assert_invalid(scoring_input(run), "reference.behaviors.drowsiness")
run <- golden()
run$prediction$behaviors$drinking <- NULL
assert_invalid(scoring_input(run), "prediction.behaviors")
run <- golden()
assert_invalid(scoring_input(run, run), "runs")
run$runId <- NULL
assert_invalid(scoring_input(run), "runs")
""")

    def test_rejects_inconsistent_episode_and_warning_records(self):
        self.run_r("""
for (invalid in list(episode("d1", "drowsiness", 2000, 2000, 2100),
                     episode("overlap", "drowsiness", 1200, 1200, 1400),
                     episode("off-grid", "drowsiness", 1101, 1200, 1300),
                     episode("loss", "drowsiness", 1100, 1200, 2000),
                     episode("absent", "eating", 1100, 1200, 1300),
                     episode("unusable", "drowsiness", 1100, 1500, 1600))) {
  run <- golden()
  run$episodes <- c(run$episodes, list(invalid))
  assert_invalid(scoring_input(run), "episodes")
}
for (invalid in list(warning("repeated", 1100, "eating"), warning("outside", 2200, "eating"),
                     warning("duplicate", 1100, c("eating", "eating")),
                     warning("unknown", 1100, "reaching"))) {
  run <- golden()
  run$warnings <- c(run$warnings, list(invalid))
  assert_invalid(scoring_input(run), "warnings")
}
""")
