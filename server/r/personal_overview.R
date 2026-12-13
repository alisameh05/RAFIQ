
# Filter and pool the same observations and KPI definitions used by Session Detail.
script_path <- sub("^--file=", "", grep("^--file=", commandArgs(), value = TRUE))
source(file.path(dirname(script_path), "session_summary.R"))
source(file.path(dirname(script_path), "overview_patterns.R"))

summarize_overview_session <- function(session, behaviors, pairs) {
  scoped <- session
  scoped$intervals <- lapply(session$intervals, function(interval) {
    interval$observableBehaviors <- as.character(intersect(unlist(interval$observableBehaviors), behaviors))
    interval
  })
  scoped$detections <- Filter(function(detection) detection$behavior %in% behaviors, session$detections)
  match_ids <- vapply(scoped$detections, function(detection) detection$detectionId, character(1))
  scoped$incidents <- Filter(function(incident) {
    any(incident$detectionIds %in% match_ids)
  }, session$incidents)
  scoped$incidents <- lapply(scoped$incidents, function(incident) {
    incident$detectionIds <- intersect(unlist(incident$detectionIds), match_ids)
    incident
  })
  warning_ids <- vapply(Filter(function(warning) {
    any(warning$detectionIds %in% match_ids)
  }, session$warnings), function(warning) warning$warningId, character(1))
  if (!is.null(session$datasetRows)) {
    columns <- dataset_columns(session$datasetRows)
    if (is.null(columns)) stop("datasetRows must hold equal-length atMs, behavior and confidence values")
    codes <- unname(dataset_codes[columns$behavior])
    keep <- !is.na(codes) & (codes == "normal" | codes %in% behaviors)
    scoped$datasetRows <- lapply(columns, function(values) values[keep])
  }
  summary <- summarize_session(scoped, session$elapsedMs, behaviors)
  kpis <- summary$kpis
  breakdown <- Map(function(row, code) {
    usable <- sum(vapply(Filter(function(interval) {
      code %in% interval$observableBehaviors
    }, scoped$intervals), function(interval) interval$endMs - interval$startMs, numeric(1)))
    list(behavior = code, usableMs = usable, count = row$count, durationMs = row$durationMs,
         eligible = usable > 0, detected = usable > 0 && row$count > 0)
  }, summary$behaviorAnalysis$breakdown, behaviors)
  usable <- sum(vapply(Filter(function(interval) interval$state == "usable", session$intervals),
                       function(interval) interval$endMs - interval$startMs, numeric(1)))
  observed <- any(vapply(breakdown, function(row) row$eligible, logical(1)))
  list(sessionId = session$sessionId, localDate = session$localDate, monitoredMs = kpis$monitoredMs,
       usableMs = usable, observed = observed, incidents = kpis$incidents$value,
       warnings = length(unique(warning_ids)), behaviorMs = kpis$behaviorDurationMs$value,
       breakdown = breakdown, versions = session$versions,
       confidenceScores = extract_session_confidence_scores(scoped, behaviors),
       overlaps = if (!is.null(pairs)) session_overlaps(scoped, pairs),
       bands = if (!is.null(pairs)) session_bands(scoped, observed),
       timeOfDay = if (!is.null(pairs)) session_time_of_day(scoped, observed))
}

pool_kpis <- function(rows) {
  monitored <- sum_metric(rows, "monitoredMs")
  usable <- sum_metric(rows, "usableMs")
  observed <- sum_metric(rows, "observed")
  incidents <- if (observed > 0) sum_metric(rows, "incidents")
  warnings <- if (length(rows) > 0) sum_metric(rows, "warnings")
  behavior <- if (observed > 0) sum_metric(rows, "behaviorMs")
  list(sessions = length(rows), monitoredMs = monitored, usableMs = usable,
       coverage = if (monitored > 0) usable / monitored,
       incidents = incidents, incidentRate = if (observed > 0 && monitored > 0) incidents / (monitored / 3600000),
       warnings = warnings, warningRate = if (observed > 0 && monitored > 0) warnings / (monitored / 3600000),
       behaviorMs = behavior, behaviorShare = if (observed > 0 && monitored > 0) behavior / monitored,
       observableSessions = observed)
}

pool_behaviors <- function(rows, behaviors) {
  lapply(seq_along(behaviors), function(index) {
    breakdown <- lapply(rows, function(row) row$breakdown[[index]])
    monitored <- sum_metric(rows, "monitoredMs")
    usable <- sum_metric(breakdown, "usableMs")
    eligible <- sum_metric(breakdown, "eligible")
    detected <- sum_metric(breakdown, "detected")
    list(behavior = behaviors[index], usableMs = usable,
         coverage = if (monitored > 0) usable / monitored,
         count = if (eligible > 0) sum_metric(breakdown, "count"),
         durationMs = if (eligible > 0) sum_metric(breakdown, "durationMs"),
         eligibleSessions = eligible, detectedSessions = detected,
         sessionShare = if (eligible > 0) detected / eligible)
  })
}

input <- file("stdin", open = "r")
read_frame <- function(line) jsonlite::fromJSON(line, simplifyVector = FALSE)
request <- read_frame(readLines(input, n = 1L, warn = FALSE))
stopifnot(identical(request$schemaVersion, 1L), identical(request$kind, "personalOverview"),
          identical(request$methodVersion, "personal-overview-v3"))
scope <- request$inputs$scope
behaviors <- unlist(scope$behaviors)
pairs <- overview_pairs(behaviors)
rows <- list()
prior <- list()
repeat {
  line <- readLines(input, n = 1L, warn = FALSE)
  if (!length(line)) break
  session <- read_frame(line)
  in_prior <- !is.null(scope$prior) && session$localDate >= scope$prior$from &&
    session$localDate <= scope$prior$through
  summary <- summarize_overview_session(session, behaviors, if (!in_prior) pairs)
  if (in_prior) prior[[length(prior) + 1L]] <- summary else rows[[length(rows) + 1L]] <- summary
}
close(input)
trend <- lapply(scope$buckets, function(bucket) {
  pooled <- pool_kpis(Filter(function(row) {
    row$localDate >= bucket[[1]] && row$localDate <= bucket[[2]]
  }, rows))
  c(list(from = bucket[[1]], through = bucket[[2]]), pooled)
})
comparison <- if (scope$compare) lapply(rows, function(row) {
  list(sessionId = row$sessionId, kpis = pool_kpis(list(row)), behaviors = pool_behaviors(list(row), behaviors))
}) else list()
pool_confidence_distributions <- function(rows, behaviors) {
  categories <- c("normal", behaviors)
  has_usable <- sum_metric(rows, "usableMs") > 0
  lapply(categories, function(cat) {
    eligible <- if (cat == "normal") {
      has_usable
    } else {
      b_idx <- match(cat, behaviors)
      sum(vapply(rows, function(row) isTRUE(row$breakdown[[b_idx]]$eligible), logical(1))) > 0
    }
    scores <- unlist(lapply(rows, function(row) row$confidenceScores[[cat]]), use.names = FALSE)
    if (is.null(scores)) scores <- numeric(0)
    confidence_distribution_summary(cat, scores, eligible)
  })
}

kpis <- pool_kpis(rows)
result <- list(kpis = kpis, behaviors = pool_behaviors(rows, behaviors),
               trend = trend, comparison = comparison, overlaps = pool_overlaps(rows, pairs),
               bands = pool_bands(rows), timeOfDay = pool_time_of_day(rows),
               periodComparison = compare_periods(rows, prior, scope$prior, kpis),
               confidenceDistributions = pool_confidence_distributions(rows, behaviors))
cat(jsonlite::toJSON(
  list(schemaVersion = 1L, kind = request$kind, methodVersion = request$methodVersion,
       inputRevision = request$inputRevision, result = result),
  auto_unbox = TRUE, null = "null", digits = NA
))
