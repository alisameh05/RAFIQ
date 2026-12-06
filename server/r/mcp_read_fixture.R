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
sessionNumbers <- c(paused = 1L, lost = 2L, observed = 3L, clear = 4L)
number <- function(metric) if (identical(metric$status, "available")) metric$value else NA_real_
results <- lapply(names(sources), function(name) {
  source <- sources[[name]]
  source$sessionId <- sprintf("10000000-0000-4000-8000-%012d", sessionNumbers[[name]])
  summary <- summarize_session(source, 8000, "drowsiness")
  kpis <- summary$kpis
  coverage <- kpis$coverage$overall
  data.frame(sessionId = summary$sessionId, methodVersion = "session-summary-v1",
             catalog = summary$versions$catalog, model = summary$versions$model, policy = summary$versions$policy,
             usableCoverage = number(coverage),
             coverageDenominatorMs = if (is.null(coverage$denominator)) NA else coverage$denominator,
             incidentCount = number(kpis$incidents),
             behaviorDurationMs = number(kpis$behaviorDurationMs),
             recordedDrowsinessCount = length(source$detections),
             recordedIncidentCount = length(source$incidents))
})
paths <- commandArgs(trailingOnly = TRUE)
output <- if (length(paths)) paths[[1]] else "fixture/mcp_read_metrics.tsv"
session_results <- do.call(rbind, results)
write.table(session_results, output, quote = FALSE,
            sep = "\t", row.names = FALSE, na = "NA")

# Prepare the descriptive synthetic report result from the approved session coverage.
# The fully paused session has no coverage. A monitored session with no usable
# observations contributes its measured zero.
if (length(paths) >= 2L) {
  trend_scope <- function(scenarios) {
    ids <- sprintf("10000000-0000-4000-8000-%012d", sessionNumbers[scenarios])
    coverage <- session_results$usableCoverage[match(ids, session_results$sessionId)]
    data.frame(analysisVersion = "synthetic-trend-1", scopeSessionIds = paste(ids, collapse = ","),
               sourceCoverage = paste(coverage, collapse = ","),
               metricCode = "usableCoverage", value = mean(coverage, na.rm = TRUE), unit = "ratio",
               method = "meanSessionCoverage", sampleSize = sum(!is.na(coverage)))
  }
  trends <- rbind(trend_scope(c("paused", "lost", "observed")), trend_scope(c("lost", "observed")))
  write.table(trends, paths[[2]], quote = FALSE, sep = "\t", row.names = FALSE, na = "NA")
}
