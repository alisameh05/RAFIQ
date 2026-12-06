# Run from server with Rscript --vanilla r/mcp_read_fixture.R.
source("r/session_summary.R")

interval <- function(start, end, state, behaviors = character()) {
  list(startMs = start, endMs = end, state = state, observableBehaviors = behaviors)
}
record <- function(intervals, detections = list(), incidents = list()) {
  list(sessionId = "synthetic", versions = list(catalog = "baseline-1", model = "fixture-1",
       policy = "stationary-1"), intervals = intervals, detections = detections, incidents = incidents)
}
detections <- list(
  list(detectionId = "first", behavior = "drowsiness", startMs = 1000, endMs = 2000),
  list(detectionId = "second", behavior = "drowsiness", startMs = 3000, endMs = 4000)
)
sources <- list(
  observed = record(list(interval(0, 6000, "usable", "drowsiness"), interval(6000, 8000, "observationLoss")),
                    detections, list(list(incidentId = "one", startMs = 1000, endMs = 4000,
                                         detectionIds = c("first", "second")))),
  lost = record(list(interval(0, 8000, "observationLoss"))),
  paused = record(list(interval(0, 8000, "deliberatePause"))),
  clear = record(list(interval(0, 8000, "usable", "drowsiness")))
)
number <- function(metric) if (identical(metric$status, "available")) metric$value else NA_real_
results <- lapply(names(sources), function(name) {
  kpis <- summarize_session(sources[[name]], 8000, "drowsiness")$kpis
  data.frame(scenario = name, methodVersion = "session-summary-v1",
             usableCoverage = number(kpis$coverage$overall), incidentCount = number(kpis$incidents),
             behaviorDurationMs = number(kpis$behaviorDurationMs))
})
paths <- commandArgs(trailingOnly = TRUE)
output <- if (length(paths)) paths[[1]] else "fixture/mcp_read_metrics.tsv"
write.table(do.call(rbind, results), output, quote = FALSE,
            sep = "\t", row.names = FALSE, na = "NA")
