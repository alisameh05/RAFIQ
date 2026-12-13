sum_metric <- function(rows, metric) {
  sum(vapply(rows, function(row) if (is.null(row[[metric]])) 0 else row[[metric]], numeric(1)))
}

overview_pairs <- function(behaviors) {
  if (length(behaviors) < 2L) return(list())
  combn(behaviors, 2L, simplify = FALSE)
}

session_overlaps <- function(session, pairs) {
  intervals <- session$intervals
  detections <- setNames(session$detections, vapply(session$detections, `[[`, character(1), "detectionId"))
  lapply(pairs, function(pair) {
    joint <- Filter(function(interval) all(pair %in% interval$observableBehaviors), intervals)
    if (!length(joint)) return(list(jointSessions = 0L, incidents = 0L))
    joint <- joint[order(vapply(joint, `[[`, numeric(1), "startMs"))]
    starts <- vapply(joint, `[[`, numeric(1), "startMs")
    ends <- vapply(joint, `[[`, numeric(1), "endMs")
    qualifies <- function(incident) {
      members <- detections[unlist(incident$detectionIds)]
      right <- Filter(function(detection) detection$behavior == pair[2], members)
      any(vapply(Filter(function(detection) detection$behavior == pair[1], members), function(left) {
        any(vapply(right, function(other) {
          start <- max(left$startMs, other$startMs)
          end <- min(left$endMs, other$endMs)
          candidate <- findInterval(start, ends) + 1L
          start < end && candidate <= length(starts) && starts[candidate] < end
        }, logical(1)))
      }, logical(1)))
    }
    list(jointSessions = 1L, incidents = sum(vapply(session$incidents, qualifies, logical(1))))
  })
}

pool_overlaps <- function(rows, pairs) {
  lapply(seq_along(pairs), function(index) {
    pairs_in_scope <- lapply(rows, function(row) row$overlaps[[index]])
    joint <- sum_metric(pairs_in_scope, "jointSessions")
    list(left = pairs[[index]][1], right = pairs[[index]][2], jointSessions = joint,
         incidents = if (joint > 0) sum_metric(pairs_in_scope, "incidents"))
  })
}

band_starts <- c(0, 300000, 900000, 1800000, 3600000)
band_ends <- c(band_starts[-1], Inf)

session_bands <- function(session, observed) {
  intervals <- session$intervals
  start <- vapply(intervals, `[[`, numeric(1), "startMs")
  end <- vapply(intervals, `[[`, numeric(1), "endMs")
  order_by_start <- order(start)
  start <- start[order_by_start]
  end <- end[order_by_start]
  intervals <- intervals[order_by_start]
  state <- vapply(intervals, `[[`, character(1), "state")
  observable <- vapply(intervals, function(interval) length(interval$observableBehaviors) > 0, logical(1))
  advancing <- state != "deliberatePause"
  clock_end <- cumsum((end - start) * advancing)
  clock_start <- head(c(0, clock_end), length(start))
  incident_start <- vapply(session$incidents, `[[`, numeric(1), "startMs")
  interval_index <- findInterval(incident_start, end) + 1L
  incident_clock <- clock_start[interval_index] + (incident_start - start[interval_index]) * advancing[interval_index]
  counts <- if (observed) tabulate(findInterval(incident_clock, band_starts), nbins = length(band_starts)) else
    rep(0L, length(band_starts))
  lapply(seq_along(band_starts), function(index) {
    exposure <- pmax(0, pmin(clock_end, band_ends[index]) - pmax(clock_start, band_starts[index]))
    monitored <- sum(exposure)
    list(monitoredMs = monitored, usableMs = sum(exposure[state == "usable"]),
         incidents = counts[index], sessions = as.integer(monitored > 0),
         observableSessions = as.integer(any(exposure[observable] > 0)))
  })
}

pool_bands <- function(rows) {
  lapply(seq_along(band_starts), function(index) {
    in_band <- lapply(rows, function(row) row$bands[[index]])
    monitored <- sum_metric(in_band, "monitoredMs")
    usable <- sum_metric(in_band, "usableMs")
    incidents <- sum_metric(in_band, "incidents")
    observable <- sum_metric(in_band, "observableSessions")
    list(fromMs = band_starts[index], throughMs = if (is.finite(band_ends[index])) band_ends[index],
         monitoredMs = monitored, usableMs = usable, incidents = incidents, observableSessions = observable,
         sessions = sum_metric(in_band, "sessions"), coverage = if (monitored > 0) usable / monitored,
         incidentRate = if (observable > 0) incidents / (monitored / 3600000))
  })
}

# Local time-of-day buckets: 00:00-06:00, 06:00-12:00, 12:00-18:00 and
# 18:00-24:00 in the displayed time zone. localStartMs is the session start's
# offset from local midnight, so interval offsets map to wall-clock positions.
day_ms <- 86400000
time_of_day_starts <- c(0, 21600000, 43200000, 64800000)
time_of_day_ends <- c(time_of_day_starts[-1], day_ms)

clock_overlap <- function(from, to, lo, hi) {
  if (to <= from) return(0)
  days <- seq(floor(from / day_ms), floor((to - 1) / day_ms)) * day_ms
  sum(pmax(0, pmin(to, days + hi) - pmax(from, days + lo)))
}

session_time_of_day <- function(session, observed) {
  local_start <- session$localStartMs
  if (!is.numeric(local_start) || length(local_start) != 1L || !is.finite(local_start) ||
      local_start < 0 || local_start >= day_ms || local_start != floor(local_start)) {
    stop("localStartMs must be an integer offset within one local day")
  }
  intervals <- session$intervals
  start <- vapply(intervals, `[[`, numeric(1), "startMs") + local_start
  end <- vapply(intervals, `[[`, numeric(1), "endMs") + local_start
  state <- vapply(intervals, `[[`, character(1), "state")
  observable <- vapply(intervals, function(interval) length(interval$observableBehaviors) > 0, logical(1))
  incident_clock <- (vapply(session$incidents, `[[`, numeric(1), "startMs") + local_start) %% day_ms
  counts <- if (observed) tabulate(findInterval(incident_clock, time_of_day_starts), nbins = length(time_of_day_starts)) else
    rep(0L, length(time_of_day_starts))
  lapply(seq_along(time_of_day_starts), function(index) {
    exposure <- mapply(clock_overlap, start, end,
                       MoreArgs = list(lo = time_of_day_starts[index], hi = time_of_day_ends[index]))
    monitored <- sum(exposure[state != "deliberatePause"])
    list(monitoredMs = monitored, usableMs = sum(exposure[state == "usable"]),
         incidents = counts[index], sessions = as.integer(monitored > 0),
         observableSessions = as.integer(any(exposure[observable] > 0)))
  })
}

pool_time_of_day <- function(rows) {
  lapply(seq_along(time_of_day_starts), function(index) {
    in_bucket <- lapply(rows, function(row) row$timeOfDay[[index]])
    monitored <- sum_metric(in_bucket, "monitoredMs")
    usable <- sum_metric(in_bucket, "usableMs")
    incidents <- sum_metric(in_bucket, "incidents")
    observable <- sum_metric(in_bucket, "observableSessions")
    list(fromHour = time_of_day_starts[index] / 3600000, throughHour = time_of_day_ends[index] / 3600000,
         monitoredMs = monitored, usableMs = usable, incidents = incidents, observableSessions = observable,
         sessions = sum_metric(in_bucket, "sessions"), coverage = if (monitored > 0) usable / monitored,
         incidentRate = if (observable > 0) incidents / (monitored / 3600000))
  })
}

compare_periods <- function(current, prior, bounds, kpis) {
  versions <- function(rows) unique(lapply(rows, function(row) row$versions))
  current_versions <- versions(current)
  prior_versions <- versions(prior)
  previous <- if (!is.null(bounds)) pool_kpis(prior)
  comparable <- length(current_versions) == 1L && identical(current_versions, prior_versions)
  window_reason <- function(value, label) {
    if (!value$sessions) return(paste0(label, "NoSessions"))
    if (value$monitoredMs < 900000) return(paste0(label, "LowExposure"))
    if (value$usableMs * 10 < value$monitoredMs * 9) return(paste0(label, "LowCoverage"))
    NULL
  }
  gate <- if (is.null(previous)) "noPriorWindow" else window_reason(kpis, "current")
  if (is.null(gate)) gate <- window_reason(previous, "prior")
  findings <- lapply(c("incidentRate", "warningRate", "behaviorShare"), function(metric) {
    reason <- if (!is.null(gate)) gate else
      if (is.null(kpis[[metric]]) || is.null(previous[[metric]])) "unavailableValue" else
      if (!comparable) "versionsUnverified"
    change <- if (is.null(reason)) kpis[[metric]] - previous[[metric]]
    list(metric = metric, reason = reason, absoluteChange = change,
         relativeChange = if (!is.null(change) && previous[[metric]] != 0) change / previous[[metric]])
  })
  list(prior = if (!is.null(bounds)) c(bounds, list(kpis = previous)),
       currentVersions = current_versions, priorVersions = prior_versions, findings = findings)
}
