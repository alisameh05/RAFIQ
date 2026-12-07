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
  detectionDurations <- detectionBounds[, "end"] - detectionBounds[, "start"]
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
    behaviorAnalysis = list(breakdown = breakdown, distribution = distribution)
  )
}
