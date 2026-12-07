# The fixture worker sends a single versioned RRequest on stdin.
script_path <- sub("^--file=", "", grep("^--file=", commandArgs(), value = TRUE))
source(file.path(dirname(script_path), "session_summary.R"))
request <- jsonlite::fromJSON(paste(readLines(file("stdin"), warn = FALSE), collapse = "\n"),
                              simplifyVector = FALSE)
stopifnot(identical(request$schemaVersion, 1L),
          identical(request$kind, "sessionDetail"),
          identical(request$methodVersion, "session-summary-v1"))
session <- request$inputs$session
result <- summarize_session(session, session$elapsedMs, request$inputs$filter$behaviors)
monitored <- result$kpis$monitoredMs
ratio_metric <- function(value, denominator, unit) {
  available <- denominator > 0 && !is.null(value)
  list(status = if (available) "available" else "unavailable",
       value = if (available) value / denominator, unit = unit,
       denominator = if (available) denominator,
       sampleSize = if (available) 1L, reason = if (!available) "insufficientData")
}
result$kpis$incidentsPerHour <- ratio_metric(result$kpis$incidents$value, monitored / 3600000, "incidents/hour")
result$kpis$behaviorTimeShare <- ratio_metric(result$kpis$behaviorDurationMs$value, monitored, "ratio")
result$kpis$usableMs <- sum(vapply(session$intervals, function(interval) {
  if (interval$state == "usable") interval$endMs - interval$startMs else 0
}, numeric(1)))
warning_ids <- vapply(session$warnings, function(warning) warning$warningId, character(1))
result$kpis$warnings <- list(status = "available", value = length(unique(warning_ids)),
                            unit = "count", denominator = NULL, sampleSize = 1L, reason = NULL)
cat(jsonlite::toJSON(
  list(schemaVersion = 1L, kind = "sessionDetail", lease = request$lease,
       methodVersion = request$methodVersion, state = "computed", result = result),
  auto_unbox = TRUE, null = "null", digits = NA
))
