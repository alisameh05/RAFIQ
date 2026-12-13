dataset_codes <- c("Normal" = "normal", "Drowsy" = "drowsiness", "Distracted" = "distraction",
                   "Using Phone" = "phoneUse", "Eating" = "eating", "Drinking" = "drinking")

# Accept the columnar snapshot shape {atMs, behavior, confidence} and the row
# records of earlier snapshots. Return equal-length vectors, or NULL when a
# column is missing or holds a non-scalar value.
dataset_columns <- function(value) {
  empty <- list(atMs = numeric(0), behavior = character(0), confidence = numeric(0))
  if (is.null(value) || !length(value)) return(empty)
  fields <- c(atMs = "numeric", behavior = "character", confidence = "numeric")
  columnar <- !is.null(names(value))
  column <- function(field) {
    items <- if (columnar) value[[field]] else lapply(value, function(row) if (is.list(row)) row[[field]])
    if (is.null(items)) return(NULL)
    if (!length(items)) return(vector(fields[[field]], 0L))
    if (is.list(items) && !all(lengths(items) == 1L)) return(NULL)
    out <- unlist(items, use.names = FALSE)
    if (fields[[field]] == "numeric" && !is.numeric(out)) return(NULL)
    if (fields[[field]] == "character" && !is.character(out)) return(NULL)
    as.vector(out)
  }
  columns <- lapply(setNames(names(fields), names(fields)), column)
  if (any(vapply(columns, is.null, logical(1))) || length(unique(lengths(columns))) != 1L) return(NULL)
  columns
}

confidence_distribution_summary <- function(behavior, scores, eligible) {
  if (!isTRUE(eligible)) {
    return(list(
      behavior = behavior, status = "unavailable", count = NULL,
      min = NULL, q1 = NULL, median = NULL, mean = NULL, q3 = NULL, max = NULL,
      bins = NULL
    ))
  }
  scores <- as.numeric(scores)
  n <- length(scores)
  if (n == 0L) {
    return(list(
      behavior = behavior, status = "available", count = 0L,
      min = NULL, q1 = NULL, median = NULL, mean = NULL, q3 = NULL, max = NULL,
      bins = as.list(rep(0L, 5L))
    ))
  }
  qs <- unname(as.numeric(quantile(scores, probs = c(0.25, 0.5, 0.75), type = 7, names = FALSE)))
  bins <- as.list(tabulate(findInterval(scores, c(0, 0.2, 0.4, 0.6, 0.8), left.open = FALSE), nbins = 5L))
  list(
    behavior = behavior, status = "available", count = n,
    min = min(scores), q1 = qs[1L], median = qs[2L], mean = mean(scores), q3 = qs[3L], max = max(scores),
    bins = bins
  )
}

# Project the summary fields from an RSessionRecord using its finalized
# monotonic elapsedMs and the enabled behaviors from its versioned catalog.
# Supply records as named lists and arrays as lists (for example, decode
# with jsonlite::fromJSON(..., simplifyVector = FALSE)).
summarize_session <- function(session = NULL, elapsedMs = NULL, behaviors = NULL) {
  invalid <- function(field, detail) {
    stop(errorCondition(
      paste(field, detail), class = "session_summary_input_error", field = field
    ))
  }

  is_record <- function(value) {
    is.list(value) && !is.null(names(value)) && !anyDuplicated(names(value))
  }

  records <- function(value, field) {
    if (!is.list(value) || !is.null(names(value)) ||
        !all(vapply(value, is_record, logical(1)))) {
      invalid(field, "must be an array of records")
    }
    value
  }

  label <- function(value, field) {
    if (!is.character(value) || length(value) != 1L ||
        is.na(value) || !nzchar(trimws(value))) {
      invalid(field, "must be a nonempty string")
    }
    value
  }

  labels <- function(value, field) {
    if (!(is.character(value) || (is.list(value) && is.null(names(value))))) {
      invalid(field, "must be an array of strings")
    }
    vapply(value, label, character(1), field = field, USE.NAMES = FALSE)
  }

  offset <- function(value, field) {
    if (!is.numeric(value) || length(value) != 1L || !is.finite(value) ||
        value < 0 || value > 2^53 - 1 || value != floor(value)) {
      invalid(field, "must be a nonnegative, exactly representable integer in ms")
    }
    as.numeric(value)
  }

  if (!is_record(session)) invalid("session", "must be a record")
  sessionId <- label(session[["sessionId"]], "sessionId")
  versions <- session[["versions"]]
  if (!is_record(versions)) invalid("versions", "must be a record")
  for (field in c("catalog", "model", "policy")) label(versions[[field]], field)
  elapsedMs <- offset(elapsedMs, "elapsedMs")
  behaviors <- labels(behaviors, "behaviors")
  if (anyDuplicated(behaviors)) invalid("behaviors", "contains duplicate codes")

  bounds <- function(items, field) {
    starts <- vapply(items, function(item) {
      offset(item[["startMs"]], paste0(field, ".startMs"))
    }, numeric(1))
    ends <- vapply(items, function(item) {
      offset(item[["endMs"]], paste0(field, ".endMs"))
    }, numeric(1))
    if (any(starts >= ends | ends > elapsedMs)) {
      invalid(field, "contains a span outside the session or with no positive length")
    }
    cbind(start = starts, end = ends)
  }

  intervals <- records(session[["intervals"]], "intervals")
  intervalBounds <- bounds(intervals, "intervals")
  timelineOrder <- order(intervalBounds[, "start"])
  intervals <- intervals[timelineOrder]
  intervalBounds <- intervalBounds[timelineOrder, , drop = FALSE]
  starts <- intervalBounds[, "start"]
  ends <- intervalBounds[, "end"]
  if (!all(starts == head(c(0, ends), -1L)) || tail(c(0, ends), 1L) != elapsedMs) {
    invalid("intervals", "must cover the elapsed window without gaps or overlaps")
  }

  states <- vapply(intervals, function(item) label(item[["state"]], "intervals.state"),
                   character(1))
  if (!all(states %in% c("usable", "observationLoss", "deliberatePause"))) {
    invalid("intervals.state", "contains an unknown observation state")
  }
  observability <- lapply(intervals, function(item) {
    codes <- labels(item[["observableBehaviors"]], "intervals.observableBehaviors")
    if (!all(codes %in% behaviors) || anyDuplicated(codes)) {
      invalid("intervals.observableBehaviors", "contains duplicate or disabled codes")
    }
    codes
  })
  if (any(states != "usable" & lengths(observability) > 0L)) {
    invalid("intervals.observableBehaviors", "must be empty while paused")
  }

  detections <- records(session[["detections"]], "detections")
  detectionBounds <- bounds(detections, "detections")
  detectionIds <- vapply(detections, function(item) {
    label(item[["detectionId"]], "detections.detectionId")
  }, character(1))
  if (anyDuplicated(detectionIds)) invalid("detections.detectionId", "contains duplicate IDs")
  detectionBehaviors <- vapply(detections, function(item) {
    label(item[["behavior"]], "detections.behavior")
  }, character(1))
  if (!all(detectionBehaviors %in% behaviors)) {
    invalid("detections.behavior", "contains disabled codes")
  }

  confidence_val <- function(value, field) {
    if (!is.numeric(value) || length(value) != 1L || !is.finite(value) || value < 0 || value > 1) {
      invalid(field, "must be a finite number between 0 and 1")
    }
    as.numeric(value)
  }

  detectionConfidences <- lapply(detections, function(item) {
    if (is.null(item[["confidence"]])) NULL else confidence_val(item[["confidence"]], "detections.confidence")
  })

  datasetRows <- session[["datasetRows"]]
  if (!is.null(datasetRows)) {
    datasetRows <- dataset_columns(datasetRows)
    if (is.null(datasetRows)) invalid("datasetRows", "must hold equal-length atMs, behavior and confidence values")
    rowAt <- datasetRows$atMs
    if (any(!is.finite(rowAt) | rowAt < 0 | rowAt > elapsedMs | rowAt != floor(rowAt))) {
      invalid("datasetRows.atMs", "must be integer offsets within elapsedMs")
    }
    if (!all(datasetRows$behavior %in% names(dataset_codes))) {
      invalid("datasetRows.behavior", "contains an unknown behavior")
    }
    rowConfidence <- datasetRows$confidence
    if (any(!is.finite(rowConfidence) | rowConfidence < 0 | rowConfidence > 1)) {
      invalid("datasetRows.confidence", "must be a finite number between 0 and 1")
    }
  }

  # Count the durable grouping by ID without reconstructing incidents from spans.
  incidents <- records(session[["incidents"]], "incidents")
  bounds(incidents, "incidents")
  incidentIds <- vapply(incidents, function(item) {
    members <- labels(item[["detectionIds"]], "incidents.detectionIds")
    if (length(members) == 0L || !all(members %in% detectionIds)) {
      invalid("incidents.detectionIds", "must identify at least one existing detection")
    }
    label(item[["incidentId"]], "incidents.incidentId")
  }, character(1))

  metric <- function(value, unit, denominator = NULL) {
    list(status = if (is.null(value)) "unavailable" else "available",
         value = value, unit = unit, denominator = denominator,
         sampleSize = if (!is.null(value)) 1L,
         reason = if (is.null(value)) "insufficientData")
  }

  durations <- ends - starts
  monitoredMs <- sum(durations[states != "deliberatePause"])
  coverage <- function(usableMs) {
    if (monitoredMs == 0) return(metric(NULL, "ratio"))
    metric(usableMs / monitoredMs, "ratio", monitoredMs)
  }

  byBehavior <- lapply(behaviors, function(behavior) {
    vapply(observability, function(codes) behavior %in% codes, logical(1))
  })
  overall <- coverage(sum(durations[states == "usable"]))
  behaviorCoverage <- Map(function(behavior, observable) {
    list(behavior = behavior, coverage = coverage(sum(durations[observable])))
  }, behaviors, byBehavior)

  # Clip detections to the intervals where their class was actually observed.
  # The interval bounds are sorted, so binary search identifies the candidates.
  clips <- Map(function(behavior, observable) {
    matching <- detectionBounds[detectionBehaviors == behavior, , drop = FALSE]
    usableStarts <- starts[observable]
    usableEnds <- ends[observable]
    first <- findInterval(matching[, "start"], usableEnds) + 1L
    last <- findInterval(matching[, "end"], usableStarts, left.open = TRUE)
    lapply(which(first <= last), function(index) {
      candidates <- seq.int(first[index], last[index])
      cbind(start = pmax(usableStarts[candidates], matching[index, "start"]),
            end = pmin(usableEnds[candidates], matching[index, "end"]))
    })
  }, behaviors, byBehavior)
  union_duration <- function(spans) {
    if (is.null(spans)) return(0)
    spans <- spans[order(spans[, "start"]), , drop = FALSE]
    previousEnd <- head(c(0, cummax(spans[, "end"])), -1L)
    sum(pmax(0, spans[, "end"] - pmax(previousEnd, spans[, "start"])))
  }
  durationMs <- union_duration(do.call(rbind, unlist(clips, recursive = FALSE)))

  observed <- vapply(byBehavior, any, logical(1))
  # A one-row matrix keeps its column name when subset, so drop names to keep
  # a single sample serialized as an array.
  detectionDurations <- unname(detectionBounds[, "end"] - detectionBounds[, "start"])
  durationsByBehavior <- lapply(behaviors, function(behavior) {
    detectionDurations[detectionBehaviors == behavior]
  })
  breakdown <- lapply(seq_along(behaviors), function(i) {
    list(behavior = behaviors[i],
         count = if (observed[i]) length(durationsByBehavior[[i]]),
         durationMs = if (observed[i]) union_duration(do.call(rbind, clips[[i]])))
  })
  sampleSize <- sum(lengths(durationsByBehavior[observed]))
  distribution <- if (sampleSize <= 30L) {
    list(kind = "individual", sampleSize = sampleSize,
         samples = unlist(lapply(which(observed), function(i) {
           lapply(sort(durationsByBehavior[[i]]), function(duration) {
             list(behavior = behaviors[i], durationMs = duration)
           })
         }), recursive = FALSE) |> as.list())
  } else {
    list(kind = "binned", sampleSize = sampleSize,
         bins = lapply(which(observed), function(i) {
           list(behavior = behaviors[i], counts = as.list(tabulate(
             findInterval(durationsByBehavior[[i]], c(0, 2000, 5000, 10000, 30000)), nbins = 5L
           )))
         }))
  }

  hasUsable <- any(states == "usable")
  categories <- c("normal", behaviors)
  confidenceScores <- collect_confidence_scores(
    behaviors, ends, states, observability, datasetRows,
    lapply(seq_along(detections), function(i) list(behavior = detectionBehaviors[i], confidence = detectionConfidences[[i]]))
  )
  confidenceDistributions <- lapply(categories, function(cat) {
    eligible <- if (cat == "normal") hasUsable else observed[match(cat, behaviors)]
    confidence_distribution_summary(cat, confidenceScores[[cat]], eligible)
  })

  hasObservation <- any(observed)
  list(
    sessionId = sessionId, versions = versions, behaviors = as.list(behaviors),
    elapsedMs = elapsedMs,
    kpis = list(
      monitoredMs = monitoredMs,
      incidents = metric(if (hasObservation) length(unique(incidentIds)), "count"),
      behaviorDurationMs = metric(if (hasObservation) durationMs, "ms"),
      coverage = list(
        overall = overall,
        belowTarget = if (!is.null(overall$value)) overall$value < 0.9,
        byBehavior = unname(behaviorCoverage)
      )
    ),
    behaviorAnalysis = list(
      breakdown = breakdown,
      distribution = distribution,
      confidenceDistributions = confidenceDistributions
    )
  )
}

collect_confidence_scores <- function(behaviors, ends, states, observability, datasetRows, detections) {
  categories <- c("normal", behaviors)
  scores <- setNames(lapply(categories, function(...) numeric(0)), categories)
  columns <- if (!is.null(datasetRows)) dataset_columns(datasetRows)
  if (!is.null(columns) && length(columns$atMs) > 0L && length(ends) > 0L) {
    # Each row belongs to the interval that contains its offset. The sorted
    # interval ends make the lookup a single vectorized binary search.
    codes <- unname(dataset_codes[columns$behavior])
    interval <- pmin(length(ends), findInterval(columns$atMs, ends) + 1L)
    for (category in categories) {
      observable <- if (category == "normal") states == "usable" else
        vapply(observability, function(codes) category %in% codes, logical(1))
      selected <- !is.na(codes) & codes == category & observable[interval]
      scores[[category]] <- as.numeric(columns$confidence[selected])
    }
  } else {
    observed <- vapply(behaviors, function(b) any(vapply(observability, function(codes) b %in% codes, logical(1))), logical(1))
    for (det in detections) {
      if (is.null(det[["confidence"]])) next
      code <- det[["behavior"]]
      b_idx <- match(code, behaviors)
      if (!is.na(b_idx) && observed[b_idx]) {
        scores[[code]] <- c(scores[[code]], as.numeric(det[["confidence"]]))
      }
    }
  }
  scores
}

extract_session_confidence_scores <- function(session, behaviors) {
  intervals <- session[["intervals"]]
  if (!length(intervals)) {
    categories <- c("normal", behaviors)
    return(setNames(lapply(categories, function(...) numeric(0)), categories))
  }
  starts <- vapply(intervals, `[[`, numeric(1), "startMs")
  ends <- vapply(intervals, `[[`, numeric(1), "endMs")
  ord <- order(starts)
  intervals <- intervals[ord]
  ends <- ends[ord]
  states <- vapply(intervals, `[[`, character(1), "state")
  observability <- lapply(intervals, function(item) as.character(unlist(item[["observableBehaviors"]])))
  collect_confidence_scores(behaviors, ends, states, observability, session[["datasetRows"]], session[["detections"]])
}
