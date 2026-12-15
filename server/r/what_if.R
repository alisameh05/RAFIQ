suppressPackageStartupMessages(library(jsonlite))

connection <- file("stdin", open = "r")
request <- fromJSON(readLines(connection, warn = FALSE), simplifyVector = FALSE)
close(connection)
stopifnot(identical(request$schemaVersion, 1L), identical(request$kind, "whatIf"),
          is.character(request$methodVersion), length(request$methodVersion) == 1L,
          request$methodVersion %in% c("fixture-score-replay-v1", "local-live-score-replay-v1"))

describe <- function(positive, times, segments, cadence, exposure) {
  continued <- c(FALSE, head(positive, -1L) & diff(times) == cadence & diff(segments) == 0L)
  episodes <- sum(positive & !continued)
  list(positiveSamples = sum(positive), episodes = episodes,
       episodesPerHour = episodes * 3600000 / exposure)
}

score_labels <- function(predicted, actual) {
  tp <- sum(predicted & actual)
  fp <- sum(predicted & !actual)
  fn <- sum(!predicted & actual)
  tn <- sum(!predicted & !actual)
  list(precision = if (tp + fp > 0) tp / (tp + fp) else NA_real_,
       recall = if (tp + fn > 0) tp / (tp + fn) else NA_real_,
       accuracy = (tp + tn) / length(actual), falseAlarms = fp, missedDetections = fn,
       predictedPositive = tp + fp, referencePositive = tp + fn)
}

compare <- function(scope) {
  times <- vapply(scope$samples, function(sample) sample$atMs, numeric(1))
  segments <- vapply(scope$samples, function(sample) sample$segment, numeric(1))
  scores <- vapply(scope$samples, function(sample) sample$score, numeric(1))
  labels <- vapply(scope$samples, function(sample) {
    if (is.null(sample$label)) NA else sample$label
  }, logical(1))
  stopifnot(length(times) >= 10L, all(diff(times) > 0), scope$observableMs > 0)
  baseline <- scores >= scope$baseline
  simulated <- scores >= scope$proposed
  labeled <- !is.na(labels)
  quality <- NULL
  if (any(labeled)) {
    quality <- list(sampleSize = sum(labeled),
                    baseline = score_labels(baseline[labeled], labels[labeled]),
                    simulated = score_labels(simulated[labeled], labels[labeled]))
  }
  cadence <- request$inputs$cadenceMs
  list(behavior = scope$behavior, sampleSize = length(times), observableMs = scope$observableMs,
       baseline = describe(baseline, times, segments, cadence, scope$observableMs),
       simulated = describe(simulated, times, segments, cadence, scope$observableMs),
       quality = quality)
}

response <- request[c("schemaVersion", "kind", "methodVersion", "lease")]
response$state <- "computed"
response$comparison <- lapply(request$inputs$scope, compare)
cat(toJSON(response, auto_unbox = TRUE, null = "null", na = "null", digits = NA))
