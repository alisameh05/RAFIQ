# Native R checks for the versioned analytics helpers. Run from the server
# directory with: Rscript --vanilla r/tests/run_tests.R
# The pinned runtime ships base R and jsonlite only, so this runner provides a
# small testthat-style expectation API instead of adding new packages.
script_path <- sub("^--file=", "", grep("^--file=", commandArgs(), value = TRUE))
r_dir <- normalizePath(file.path(dirname(script_path), ".."))
source(file.path(r_dir, "session_summary.R"))
source(file.path(r_dir, "overview_patterns.R"))

failures <- 0L
passed <- 0L
test_that <- function(description, code) {
  outcome <- tryCatch({
    force(code)
    NULL
  }, error = function(error) conditionMessage(error))
  if (is.null(outcome)) {
    passed <<- passed + 1L
    cat("ok -", description, "\n")
  } else {
    failures <<- failures + 1L
    cat("not ok -", description, "\n  ", outcome, "\n")
  }
}
expect_equal <- function(actual, expected, tolerance = 1e-6) {
  if (is.numeric(actual) && is.numeric(expected)) {
    if (length(actual) != length(expected) || any(abs(actual - expected) > tolerance)) {
      stop(sprintf("expected %s but got %s", deparse(expected), deparse(actual)), call. = FALSE)
    }
  } else if (!identical(actual, expected)) {
    stop(sprintf("expected %s but got %s", deparse(expected), deparse(actual)), call. = FALSE)
  }
  invisible(TRUE)
}
expect_error <- function(code, class) {
  caught <- tryCatch({
    force(code)
    NULL
  }, error = function(error) error)
  if (is.null(caught) || !inherits(caught, class)) stop("expected an error of class ", class, call. = FALSE)
  invisible(TRUE)
}

usable <- function(start, end, behaviors = c("drowsiness", "phoneUse")) {
  list(startMs = start, endMs = end, state = "usable", observableBehaviors = as.list(behaviors))
}
paused <- function(start, end, state = "deliberatePause") {
  list(startMs = start, endMs = end, state = state, observableBehaviors = list())
}

test_that("confidence summaries use R type 7 quantiles and fixed half-open bins", {
  summary <- confidence_distribution_summary("normal", c(0.2, 0.4, 0.6, 0.8), TRUE)
  expect_equal(summary$count, 4L)
  expect_equal(c(summary$min, summary$q1, summary$median, summary$mean, summary$q3, summary$max),
               c(0.2, 0.35, 0.5, 0.5, 0.65, 0.8))
  expect_equal(unlist(summary$bins), c(0L, 1L, 1L, 1L, 1L))
  edges <- confidence_distribution_summary("normal", c(0, 0.2, 0.4, 0.6, 0.8, 1), TRUE)
  expect_equal(unlist(edges$bins), c(1L, 1L, 1L, 1L, 2L))
})

test_that("confidence summaries distinguish a measured zero from unavailable", {
  empty <- confidence_distribution_summary("eating", numeric(0), TRUE)
  expect_equal(empty$status, "available")
  expect_equal(empty$count, 0L)
  expect_equal(unlist(empty$bins), rep(0L, 5L))
  missing <- confidence_distribution_summary("eating", numeric(0), FALSE)
  expect_equal(missing$status, "unavailable")
  expect_equal(is.null(missing$count) && is.null(missing$bins), TRUE)
})

test_that("dataset rows and columns normalize to the same vectors", {
  rows <- list(list(atMs = 10, behavior = "Normal", confidence = 0.5),
               list(atMs = 20, behavior = "Drowsy", confidence = 0.25))
  columns <- list(atMs = list(10, 20), behavior = list("Normal", "Drowsy"), confidence = list(0.5, 0.25))
  expect_equal(dataset_columns(rows), dataset_columns(columns))
  expect_equal(dataset_columns(columns)$behavior, c("Normal", "Drowsy"))
  expect_equal(length(dataset_columns(list())$atMs), 0L)
})

test_that("confidence scores count only rows observed in their interval", {
  ends <- c(1000, 2000, 3000)
  states <- c("usable", "observationLoss", "usable")
  observability <- list(c("drowsiness"), character(0), c("phoneUse"))
  rows <- list(atMs = c(0, 999, 1000, 1500, 2000, 2500, 2999, 3000),
               behavior = c("Normal", "Drowsy", "Normal", "Drowsy", "Using Phone", "Drowsy", "Normal", "Normal"),
               confidence = c(0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8))
  scores <- collect_confidence_scores(c("drowsiness", "phoneUse"), ends, states, observability, rows, list())
  expect_equal(scores$normal, c(0.1, 0.7, 0.8))
  expect_equal(scores$drowsiness, 0.2)
  expect_equal(scores$phoneUse, 0.5)
})

test_that("the session summary rejects invalid dataset columns", {
  session <- list(sessionId = "s", versions = list(catalog = "c", model = "m", policy = "p"),
                  intervals = list(usable(0, 1000)), detections = list(), incidents = list(),
                  datasetRows = list(atMs = list(10), behavior = list("Sleeping"), confidence = list(0.5)))
  expect_error(summarize_session(session, 1000, c("drowsiness", "phoneUse")), "session_summary_input_error")
  session$datasetRows <- list(atMs = list(10), behavior = list("Normal"), confidence = list(1.5))
  expect_error(summarize_session(session, 1000, c("drowsiness", "phoneUse")), "session_summary_input_error")
  session$datasetRows <- list(atMs = list(10, 20), behavior = list("Normal"), confidence = list(0.5))
  expect_error(summarize_session(session, 1000, c("drowsiness", "phoneUse")), "session_summary_input_error")
})

test_that("a single detection serializes its duration sample as an array", {
  session <- list(sessionId = "s", versions = list(catalog = "c", model = "m", policy = "p"),
                  intervals = list(usable(0, 10000)),
                  detections = list(list(detectionId = "d", behavior = "drowsiness", startMs = 1000, endMs = 4000)),
                  incidents = list(list(incidentId = "i", startMs = 1000, endMs = 4000, detectionIds = list("d"))))
  summary <- summarize_session(session, 10000, c("drowsiness", "phoneUse"))
  encoded <- jsonlite::toJSON(summary$behaviorAnalysis$distribution, auto_unbox = TRUE, null = "null", digits = NA)
  expect_equal(as.character(encoded),
               '{"kind":"individual","sampleSize":1,"samples":[{"behavior":"drowsiness","durationMs":3000}]}')
})

test_that("local clock overlap wraps across midnight", {
  hour <- 3600000
  expect_equal(clock_overlap(23 * hour, 25 * hour, 0, 6 * hour), hour)
  expect_equal(clock_overlap(23 * hour, 25 * hour, 18 * hour, 24 * hour), hour)
  expect_equal(clock_overlap(0, 48 * hour, 6 * hour, 12 * hour), 12 * hour)
  expect_equal(clock_overlap(5 * hour, 5 * hour, 0, 6 * hour), 0)
})

test_that("time-of-day buckets exclude deliberate pauses and assign incidents by local start", {
  hour <- 3600000
  session <- list(localStartMs = 23 * hour,
                  intervals = list(usable(0, 1800000), paused(1800000, 2400000),
                                   paused(2400000, 3600000, "observationLoss"), usable(3600000, 5400000)),
                  incidents = list(list(startMs = 600000), list(startMs = 3600000), list(startMs = 4500000)))
  buckets <- session_time_of_day(session, TRUE)
  expect_equal(vapply(buckets, `[[`, numeric(1), "monitoredMs"), c(1800000, 0, 0, 3000000))
  expect_equal(vapply(buckets, `[[`, numeric(1), "usableMs"), c(1800000, 0, 0, 1800000))
  expect_equal(vapply(buckets, function(bucket) as.numeric(bucket$incidents), numeric(1)), c(2, 0, 0, 1))
  unobserved <- session_time_of_day(session, FALSE)
  expect_equal(vapply(unobserved, function(bucket) as.numeric(bucket$incidents), numeric(1)), rep(0, 4))
  pooled <- pool_time_of_day(list(list(timeOfDay = buckets)))
  expect_equal(pooled[[1]]$incidentRate, 4)
  expect_equal(is.null(pooled[[2]]$incidentRate) && is.null(pooled[[2]]$coverage), TRUE)
  expect_equal(pooled[[4]]$coverage, 0.6)
})

cat(sprintf("%d passed, %d failed\n", passed, failures))
quit(status = if (failures > 0L) 1L else 0L, save = "no")
