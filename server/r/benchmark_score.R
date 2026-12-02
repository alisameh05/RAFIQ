# Controlled MON-06 calculation. Source this file, then call score_benchmark(input).
# One invocation pools independent runs for one device, browser and condition.
# Each run has reference and prediction tables represented as lists of columns.
# Both tables contain timestampMs, state and a named behaviors list with one
# character vector per baseline behavior. Reference states are monitored,
# observationLoss and deliberatePause. Prediction uses usable for monitored.
# Reference labels are present/absent/unusable. Predictions are
# present/absent/unavailable. Samples cover half-open intervals of 100 ms.
# Each run has a distinct pseudonymous runId, lists of independently labeled
# episodes (episodeId, behavior, startMs, qualificationMs, endMs) and actual
# visible events (warningId, visibleMs, behaviors). Times share the sample clock.
# Episode and warning IDs are scoped to a run and never appear in the output.
# Coverage requires both a usable reference and a usable prediction, with
# deliberate pauses removed from exposure and whole-feed loss retained.
# The controlled runner must enforce freeze, eligibility and publication separately.

benchmark_behaviors <- c("drowsiness", "distraction", "phoneUse", "eating", "drinking")
benchmark_scoring_version <- "benchmark-scoring-v1"
benchmark_step_ms <- 100

benchmark_input_error <- function(field, message) {
  stop(structure(list(message = paste0(field, ": ", message), field = field),
                 class = c("benchmark_input_error", "error", "condition")))
}

benchmark_text <- function(value) {
  is.character(value) && length(value) == 1L && !is.na(value) && nzchar(trimws(value))
}

benchmark_metadata <- function(value, fields, field) {
  if (!is.list(value) || anyDuplicated(names(value)) ||
      !setequal(names(value), fields) || !all(vapply(value, benchmark_text, logical(1)))) {
    benchmark_input_error(field, "expected the named version or setup identifiers")
  }
  value[fields]
}

benchmark_times <- function(value) {
  is.numeric(value) && !is.complex(value) && is.null(dim(value)) && all(is.finite(value)) &&
    all(value >= 0 & value <= 2^53 - 1 & value == trunc(value))
}

benchmark_columns <- function(trace, states, labels, unavailable, field) {
  if (!is.list(trace) || anyDuplicated(names(trace)) ||
      !all(c("timestampMs", "state", "behaviors") %in% names(trace))) {
    benchmark_input_error(field, "expected timestampMs, state and behavior columns")
  }
  times <- trace$timestampMs
  if (!length(times) || !benchmark_times(times) || any(diff(times) != benchmark_step_ms) ||
      tail(times, 1L) > 2^53 - 1 - benchmark_step_ms) {
    benchmark_input_error(paste0(field, ".timestampMs"), "expected a contiguous 100 ms timeline")
  }
  if (!is.character(trace$state) || !is.null(dim(trace$state)) ||
      length(trace$state) != length(times) ||
      any(!trace$state %in% states)) {
    benchmark_input_error(paste0(field, ".state"), "expected one valid state per sample")
  }
  columns <- trace$behaviors
  if (!is.list(columns) || anyDuplicated(names(columns)) ||
      !setequal(names(columns), benchmark_behaviors)) {
    benchmark_input_error(paste0(field, ".behaviors"), "expected all five baseline classes")
  }
  paused <- trace$state %in% c("deliberatePause", "observationLoss")
  for (behavior in benchmark_behaviors) {
    column <- columns[[behavior]]
    if (!is.character(column) || !is.null(dim(column)) || length(column) != length(times) ||
        any(!column %in% labels) || any(column[paused] != unavailable)) {
      benchmark_input_error(paste0(field, ".behaviors.", behavior),
                            "expected a valid class state per sample and no usable values in pauses")
    }
  }
  trace
}

benchmark_records <- function(records, fields, id_field, field) {
  if (!is.list(records) || !is.null(names(records))) {
    benchmark_input_error(field, "expected an array of records")
  }
  ids <- vapply(records, function(record) {
    if (!is.list(record) || anyDuplicated(names(record)) ||
        !all(fields %in% names(record)) || !benchmark_text(record[[id_field]])) {
      benchmark_input_error(field, "record is missing a required value")
    }
    record[[id_field]]
  }, character(1))
  if (anyDuplicated(ids)) benchmark_input_error(field, "record IDs must be distinct within a run")
}

benchmark_episodes <- function(episodes, reference) {
  benchmark_records(episodes, c("episodeId", "behavior", "startMs", "qualificationMs", "endMs"),
                    "episodeId", "episodes")
  first <- reference$timestampMs[1L]
  end <- tail(reference$timestampMs, 1L) + benchmark_step_ms
  by_behavior <- setNames(rep(list(list()), length(benchmark_behaviors)), benchmark_behaviors)
  for (episode in episodes) {
    if (!benchmark_text(episode$behavior) || !episode$behavior %in% benchmark_behaviors) {
      benchmark_input_error("episodes", "expected one baseline behavior per episode")
    }
    bounds <- episode[c("startMs", "qualificationMs", "endMs")]
    if (!all(vapply(bounds, function(x) length(x) == 1L && benchmark_times(x), logical(1)))) {
      benchmark_input_error("episodes", "expected integer episode timestamps")
    }
    times <- unlist(bounds, use.names = FALSE)
    if (any((times - first) %% benchmark_step_ms != 0) || times[1L] < first ||
        times[1L] > times[2L] || times[2L] >= times[3L] || times[3L] > end) {
      benchmark_input_error("episodes", "expected an aligned start, qualification and exclusive end")
    }
    i <- (times - first) / benchmark_step_ms + 1
    samples <- seq.int(i[1L], i[3L] - 1L)
    labels <- reference$behaviors[[episode$behavior]]
    if (labels[i[1L]] != "present" || labels[i[2L]] != "present" ||
        any(labels[samples] == "absent") || any(reference$state[samples] != "monitored")) {
      benchmark_input_error("episodes", "episode contradicts the labels or crosses a feed pause")
    }
    by_behavior[[episode$behavior]] <- c(by_behavior[[episode$behavior]], list(episode))
  }
  lapply(by_behavior, function(records) {
    starts <- vapply(records, `[[`, numeric(1), "startMs")
    sorted <- order(starts)
    records <- records[sorted]
    ends <- vapply(records, `[[`, numeric(1), "endMs")
    if (any(head(ends, -1L) > tail(starts[sorted], -1L))) {
      benchmark_input_error("episodes", "episodes for the same behavior must not overlap")
    }
    records
  })
}

benchmark_warnings <- function(warnings, reference, episodes, exclude_uncertain) {
  benchmark_records(warnings, c("warningId", "visibleMs", "behaviors"), "warningId", "warnings")
  first <- reference$timestampMs[1L]
  end <- tail(reference$timestampMs, 1L) + benchmark_step_ms
  for (warning in warnings) {
    if (length(warning$visibleMs) != 1L || !benchmark_times(warning$visibleMs) ||
        warning$visibleMs < first || warning$visibleMs >= end ||
        !is.character(warning$behaviors) || !length(warning$behaviors) ||
        anyDuplicated(warning$behaviors) || any(!warning$behaviors %in% benchmark_behaviors)) {
      benchmark_input_error("warnings", "expected an in-range visible time and distinct baseline behaviors")
    }
  }
  visible_ms <- vapply(warnings, `[[`, numeric(1), "visibleMs")
  samples <- (visible_ms - first) %/% benchmark_step_ms + 1
  states <- reference$state[samples]
  matched <- uncertain <- rep(FALSE, length(warnings))
  delays <- list()
  for (behavior in benchmark_behaviors) {
    in_warning <- vapply(warnings, function(warning) behavior %in% warning$behaviors, logical(1))
    labels <- reference$behaviors[[behavior]][samples]
    uncertain <- uncertain | (in_warning & labels == "unusable" & states == "monitored")
    records <- episodes[[behavior]]
    qualified_ms <- vapply(records, `[[`, numeric(1), "qualificationMs")
    end_ms <- vapply(records, `[[`, numeric(1), "endMs")
    candidates <- which(in_warning & labels == "present")
    candidates <- candidates[order(visible_ms[candidates])]
    episode_index <- findInterval(visible_ms[candidates], qualified_ms)
    qualified <- episode_index != 0L
    candidates <- candidates[qualified]
    episode_index <- episode_index[qualified]
    inside <- visible_ms[candidates] < end_ms[episode_index]
    candidates <- candidates[inside]
    episode_index <- episode_index[inside]
    matched[candidates] <- TRUE
    earliest <- !duplicated(episode_index)
    delays[[behavior]] <- visible_ms[candidates[earliest]] - qualified_ms[episode_index[earliest]]
  }
  excluded <- !matched & uncertain & exclude_uncertain
  list(counts = c(visible = length(warnings), matched = sum(matched),
                  false = sum(!matched & !excluded), unmatchedUncertain = sum(!matched & uncertain),
                  excludedUncertain = sum(excluded),
                  duringDeliberatePause = sum(states == "deliberatePause"),
                  duringObservationLoss = sum(states == "observationLoss")),
       episodeCounts = lengths(episodes), delays = delays)
}

benchmark_class_counts <- function(reference, prediction, monitored, count_positive_as_miss) {
  positive <- reference == "present"
  negative <- reference == "absent"
  unavailable <- prediction == "unavailable"
  unavailable_positive <- sum(monitored & unavailable & positive)
  unavailable_negative <- sum(monitored & unavailable & negative)
  unusable <- reference == "unusable"
  c(tp = sum(monitored & positive & prediction == "present"),
    fp = sum(monitored & negative & prediction == "present"),
    tn = sum(monitored & negative & prediction == "absent"),
    fn = sum(monitored & positive & prediction == "absent") +
      count_positive_as_miss * unavailable_positive,
    referenceUnusable = sum(monitored & unusable),
    availableOnUnusableReference = sum(monitored & unusable & !unavailable),
    predictionUnavailable = sum(monitored & unavailable),
    unavailablePositive = unavailable_positive,
    unavailableNegative = unavailable_negative,
    unavailablePositiveCountedAsMiss = count_positive_as_miss * unavailable_positive,
    jointlyObservable = sum(monitored & !unusable & !unavailable))
}

benchmark_run <- function(run, method) {
  pauses <- c("observationLoss", "deliberatePause")
  reference <- benchmark_columns(run$reference, c("monitored", pauses),
                                 c("present", "absent", "unusable"), "unusable", "reference")
  prediction <- benchmark_columns(run$prediction, c("usable", pauses),
                                  c("present", "absent", "unavailable"), "unavailable", "prediction")
  if (!identical(as.numeric(reference$timestampMs), as.numeric(prediction$timestampMs))) {
    benchmark_input_error("prediction.timestampMs", "must match the reference timeline exactly")
  }
  deliberate_pause <- reference$state == "deliberatePause"
  if (any(deliberate_pause != (prediction$state == "deliberatePause"))) {
    benchmark_input_error("prediction.state", "deliberate pauses must agree with the reference")
  }
  monitored <- !deliberate_pause
  reference_usable <- reference$state == "monitored"
  prediction_usable <- prediction$state == "usable"
  # An unmatched warning in a monitored sample is uncertain when any named
  # class is unusable. The exclusion rule removes exposure only when none of
  # the five classes can be assessed. Loss remains in both exposure measures.
  all_unusable <- Reduce(`&`, lapply(reference$behaviors, `==`, "unusable"))
  fully_uncertain <- reference_usable & all_unusable
  exclude_uncertain <- method$uncertainIntervals == "excludeUncertainWarningsAndFullyUnusableSamples"
  count_positive_as_miss <- method$predictedUnavailable == "countPositiveAsMiss"
  episodes <- benchmark_episodes(run$episodes, reference)
  warnings <- benchmark_warnings(run$warnings, reference, episodes, exclude_uncertain)
  class_counts <- lapply(benchmark_behaviors, function(behavior) {
    benchmark_class_counts(reference$behaviors[[behavior]], prediction$behaviors[[behavior]],
                           monitored, count_positive_as_miss)
  })
  exposure <- c(samples = length(monitored), deliberatePauseSamples = sum(deliberate_pause),
                monitoredSamples = sum(monitored), lossSamples = sum(reference$state == "observationLoss"),
                bothFeedsUsableSamples = sum(reference_usable & prediction_usable),
                predictionUsableDuringLossSamples = sum(prediction_usable & !reference_usable),
                predictionLossWhileReferenceMonitoredSamples = sum(reference_usable & !prediction_usable),
                fullyUnusableMonitoredSamples = sum(fully_uncertain),
                warningExposureSamples = sum(monitored) - exclude_uncertain * sum(fully_uncertain))
  list(exposure = exposure, classes = do.call(rbind, class_counts), warnings = warnings)
}

benchmark_ratio <- function(numerator, denominator) {
  list(value = if (denominator > 0) numerator / denominator else NULL,
       numerator = unname(numerator), denominator = unname(denominator))
}

benchmark_class_result <- function(counts, monitored) {
  tp <- counts[["tp"]]
  fp <- counts[["fp"]]
  tn <- counts[["tn"]]
  fn <- counts[["fn"]]
  scored <- tp + fp + tn + fn
  list(confusion = as.list(counts[c("tp", "fp", "tn", "fn")]),
       counts = c(as.list(counts[-(1:4)]), list(scored = scored, excluded = monitored - scored)),
       precision = benchmark_ratio(tp, tp + fp), recall = benchmark_ratio(tp, tp + fn),
       f1 = benchmark_ratio(2 * tp, 2 * tp + fp + fn),
       accuracy = benchmark_ratio(tp + tn, scored),
       referenceUnusableShare = benchmark_ratio(counts[["referenceUnusable"]], monitored),
       coverage = benchmark_ratio(counts[["jointlyObservable"]], monitored))
}

benchmark_delay_result <- function(delays, episode_count) {
  count <- length(delays)
  distribution <- list(min = NULL, p50 = NULL, p90 = NULL, p95 = NULL, max = NULL, mean = NULL)
  if (count > 0L) {
    quantiles <- quantile(delays, c(0.5, 0.9, 0.95), type = 1, names = FALSE)
    distribution <- list(min = min(delays), p50 = quantiles[1L], p90 = quantiles[2L],
                         p95 = quantiles[3L], max = max(delays), mean = mean(delays))
  }
  c(list(unit = "ms", qualifiedEpisodes = episode_count, matchedEpisodes = count,
         unmatchedEpisodes = episode_count - count), distribution)
}

score_benchmark <- function(input) {
  if (!is.list(input) || anyDuplicated(names(input)) ||
      !all(c("versions", "setup", "runs") %in% names(input))) {
    benchmark_input_error("input", "expected a scoring input")
  }
  method <- benchmark_metadata(input[["method"]], c("version", "predictedUnavailable", "uncertainIntervals"), "method")
  if (method$version != benchmark_scoring_version ||
      !method$predictedUnavailable %in% c("excludeAndReport", "countPositiveAsMiss") ||
      !method$uncertainIntervals %in% c("countUncertainAsFalse", "excludeUncertainWarningsAndFullyUnusableSamples")) {
    benchmark_input_error("method", "expected a supported version and explicit missing-evidence rules")
  }
  versions <- benchmark_metadata(input$versions,
                                c("candidate", "dataset", "labels", "catalog", "annotationGuide",
                                  "bundle", "policy", "runtime"), "versions")
  setup <- benchmark_metadata(input$setup, c("device", "browser", "condition"), "setup")
  if (!is.list(input$runs) || !length(input$runs) || !is.null(names(input$runs))) {
    benchmark_input_error("runs", "expected a nonempty array of independent timelines")
  }
  benchmark_records(input$runs, c("runId", "reference", "prediction", "episodes", "warnings"),
                    "runId", "runs")
  runs <- lapply(input$runs, benchmark_run, method = method)
  exposure <- Reduce(`+`, lapply(runs, `[[`, "exposure"))
  classes <- Reduce(`+`, lapply(runs, `[[`, "classes"))
  warning_results <- lapply(runs, `[[`, "warnings")
  warning_counts <- Reduce(`+`, lapply(warning_results, `[[`, "counts"))
  episodes <- Reduce(`+`, lapply(warning_results, `[[`, "episodeCounts"))
  by_behavior <- setNames(lapply(seq_along(benchmark_behaviors), function(i) {
    benchmark_class_result(classes[i, ], exposure[["monitoredSamples"]])
  }), benchmark_behaviors)
  delays <- lapply(benchmark_behaviors, function(behavior) {
    unlist(lapply(warning_results, function(result) result$delays[[behavior]]), use.names = FALSE)
  })
  warning_exposure_ms <- exposure[["warningExposureSamples"]] * benchmark_step_ms
  list(method = c(method, list(samplePeriodMs = benchmark_step_ms,
                               warningMatch = "visibleDuringQualifiedEpisodeAndReferencePresent",
                               delayMatch = "firstMatchingVisibleWarningPerEpisode",
                               delayPercentiles = "nearestRank")),
       versions = versions, setup = setup, runCount = length(runs), exposure = as.list(exposure),
       overallCoverage = benchmark_ratio(exposure[["bothFeedsUsableSamples"]], exposure[["monitoredSamples"]]),
       byBehavior = by_behavior,
       warnings = list(counts = as.list(warning_counts), exposureMs = warning_exposure_ms,
                       falsePerMonitoredHour = benchmark_ratio(warning_counts[["false"]],
                                                               warning_exposure_ms / 3600000),
                       delay = benchmark_delay_result(unlist(delays, use.names = FALSE), sum(episodes)),
                       delayByBehavior = setNames(Map(benchmark_delay_result, delays, as.list(episodes)),
                                                  benchmark_behaviors)))
}
