# R adoption analytics and pre-publication disclosure suppression (M06/M09/A06).

parse_json_fallback <- function(text) {
  chars <- strsplit(text, "", fixed = TRUE)[[1L]]
  n <- length(chars)
  pos <- 1L

  skip_ws <- function() {
    while (pos <= n && chars[pos] %in% c(" ", "\t", "\r", "\n")) {
      pos <<- pos + 1L
    }
  }

  parse_string <- function() {
    pos <<- pos + 1L
    out <- character(0)
    while (pos <= n) {
      ch <- chars[pos]
      if (ch == "\"") {
        pos <<- pos + 1L
        return(paste0(out, collapse = ""))
      }
      if (ch == "\\") {
        pos <<- pos + 1L
        esc <- chars[pos]
        if (esc == "\"") out <- c(out, "\"")
        else if (esc == "\\") out <- c(out, "\\")
        else if (esc == "/") out <- c(out, "/")
        else if (esc == "b") out <- c(out, "\b")
        else if (esc == "f") out <- c(out, "\f")
        else if (esc == "n") out <- c(out, "\n")
        else if (esc == "r") out <- c(out, "\r")
        else if (esc == "t") out <- c(out, "\t")
        else if (esc == "u") {
          hex <- paste0(chars[(pos + 1L):(pos + 4L)], collapse = "")
          out <- c(out, intToUtf8(strtoi(hex, 16L)))
          pos <<- pos + 4L
        }
        pos <<- pos + 1L
      } else {
        out <- c(out, ch)
        pos <<- pos + 1L
      }
    }
    stop("Unterminated JSON string")
  }

  parse_value <- function() {
    skip_ws()
    if (pos > n) stop("Unexpected end of JSON")
    ch <- chars[pos]
    if (ch == "{") {
      pos <<- pos + 1L
      skip_ws()
      res <- list()
      if (pos <= n && chars[pos] == "}") {
        pos <<- pos + 1L
        return(res)
      }
      repeat {
        skip_ws()
        key <- parse_string()
        skip_ws()
        if (chars[pos] != ":") stop("Expected ':'")
        pos <<- pos + 1L
        val <- parse_value()
        res[key] <- list(val)
        skip_ws()
        if (chars[pos] == "}") {
          pos <<- pos + 1L
          return(res)
        }
        if (chars[pos] != ",") stop("Expected ',' or '}'")
        pos <<- pos + 1L
      }
    } else if (ch == "[") {
      pos <<- pos + 1L
      skip_ws()
      res <- list()
      if (pos <= n && chars[pos] == "]") {
        pos <<- pos + 1L
        return(res)
      }
      repeat {
        val <- parse_value()
        res[[length(res) + 1L]] <- val
        skip_ws()
        if (chars[pos] == "]") {
          pos <<- pos + 1L
          return(res)
        }
        if (chars[pos] != ",") stop("Expected ',' or ']'")
        pos <<- pos + 1L
      }
    } else if (ch == "\"") {
      return(parse_string())
    } else if (ch == "t") {
      pos <<- pos + 4L
      return(TRUE)
    } else if (ch == "f") {
      pos <<- pos + 5L
      return(FALSE)
    } else if (ch == "n") {
      pos <<- pos + 4L
      return(NULL)
    } else {
      start <- pos
      while (pos <= n && grepl("[0-9eE.+\\-]", chars[pos])) {
        pos <<- pos + 1L
      }
      raw <- paste0(chars[start:(pos - 1L)], collapse = "")
      num <- as.numeric(raw)
      if (!grepl("[.eE]", raw) && !is.na(num) && abs(num) <= 2147483647) {
        return(as.integer(num))
      }
      return(num)
    }
  }

  parse_value()
}

escape_json_str <- function(s) {
  s <- gsub("\\", "\\\\", s, fixed = TRUE)
  s <- gsub("\"", "\\\"", s, fixed = TRUE)
  s <- gsub("\n", "\\n", s, fixed = TRUE)
  s <- gsub("\r", "\\r", s, fixed = TRUE)
  s <- gsub("\t", "\\t", s, fixed = TRUE)
  paste0("\"", s, "\"")
}

to_json_fallback <- function(x) {
  if (is.null(x)) return("null")
  if (is.logical(x) && length(x) == 1L) return(if (isTRUE(x)) "true" else "false")
  if (is.numeric(x) && length(x) == 1L) {
    if (is.na(x)) return("null")
    return(format(x, scientific = FALSE, digits = 15L))
  }
  if (is.character(x) && length(x) == 1L) return(escape_json_str(x))
  if (is.list(x)) {
    nms <- names(x)
    if (!is.null(nms)) {
      parts <- vapply(seq_along(x), function(i) {
        paste0(escape_json_str(nms[[i]]), ":", to_json_fallback(x[[i]]))
      }, character(1L))
      return(paste0("{", paste0(parts, collapse = ","), "}"))
    } else {
      parts <- vapply(x, to_json_fallback, character(1L))
      return(paste0("[", paste0(parts, collapse = ","), "]"))
    }
  }
  if (length(x) == 0L) return("[]")
  parts <- vapply(as.list(x), to_json_fallback, character(1L))
  paste0("[", paste0(parts, collapse = ","), "]")
}

read_json_text <- function(text) {
  if (requireNamespace("jsonlite", quietly = TRUE)) {
    jsonlite::fromJSON(text, simplifyVector = FALSE)
  } else {
    parse_json_fallback(text)
  }
}

write_json_text <- function(obj) {
  if (requireNamespace("jsonlite", quietly = TRUE)) {
    jsonlite::toJSON(obj, auto_unbox = TRUE, null = "null", digits = 15)
  } else {
    to_json_fallback(obj)
  }
}

parse_iso_epoch <- function(ts) {
  if (is.null(ts) || !nzchar(ts)) return(NA_real_)
  norm <- sub("Z$", "+00:00", ts)
  norm <- sub("([+-][0-9]{2}):([0-9]{2})$", "\\1\\2", norm)
  as.numeric(as.POSIXct(norm, format = "%Y-%m-%dT%H:%M:%S%z", tz = "UTC"))
}

make_metric <- function(value, unit = "count", denominator = NULL, sample_size = NULL) {
  list(
    status = "available",
    value = value,
    unit = unit,
    denominator = denominator,
    sampleSize = if (is.null(sample_size)) value else sample_size,
    reason = NULL
  )
}

suppressed_metric <- function(unit = "count") {
  list(
    status = "suppressed",
    value = NULL,
    unit = unit,
    denominator = NULL,
    sampleSize = NULL,
    reason = "suppressed"
  )
}

unavailable_metric <- function(reason = "insufficientData", unit = "count") {
  list(
    status = "unavailable",
    value = NULL,
    unit = unit,
    denominator = NULL,
    sampleSize = NULL,
    reason = reason
  )
}

is_small_group <- function(distinct_count) {
  !is.null(distinct_count) && !is.na(distinct_count) && distinct_count > 0L && distinct_count < 10L
}

compute_adoption <- function(request) {
  inputs <- request$inputs
  req <- inputs$request
  facts <- inputs$facts
  scope <- inputs$resolvedScope
  tz <- req$timeZone
  from_day <- scope$from
  through_day <- scope$through
  buckets <- scope$buckets
  coverage_through <- inputs$coverageThrough
  cohort_complete <- isTRUE(scope$cohortComplete)
  expired_detail <- isTRUE(inputs$expiredDetail)
  expired_reason <- if (!is.null(inputs$expiredReason)) inputs$expiredReason else "expired"
  prior_pubs <- if (!is.null(inputs$priorPublications)) inputs$priorPublications else list()
  hist_buckets <- if (!is.null(inputs$historicalBuckets)) inputs$historicalBuckets else list()
  pub_revision <- if (!is.null(inputs$publicationRevision)) inputs$publicationRevision else NULL

  # Deduplicate facts by driverKey and completions by sessionId
  dedup_drivers <- list()
  for (f in facts) {
    dk <- f$driverKey
    if (is.null(dedup_drivers[[dk]])) {
      dedup_drivers[[dk]] <- f
    }
  }

  signup_drivers <- character(0)
  verified_drivers <- character(0)
  first_session_drivers <- character(0)
  active_driver_set <- character(0)
  seen_sessions <- character(0)
  completed_sessions_total <- 0L

  bucket_drivers <- lapply(seq_along(buckets), function(...) character(0))
  bucket_sessions <- integer(length(buckets))

  seven_days_sec <- 7 * 86400

  for (dk in names(dedup_drivers)) {
    f <- dedup_drivers[[dk]]
    s_epoch <- parse_iso_epoch(f$signupAt)
    v_epoch <- parse_iso_epoch(f$verifiedAt)
    s_day <- if (!is.null(f$signupLocalDate)) f$signupLocalDate else substr(f$signupAt, 1L, 10L)

    in_cohort <- !is.null(from_day) && !is.null(through_day) && s_day >= from_day && s_day <= through_day
    if (in_cohort) {
      signup_drivers <- c(signup_drivers, dk)
      v_ok <- !is.na(v_epoch) && !is.na(s_epoch) && v_epoch >= s_epoch && v_epoch < (s_epoch + seven_days_sec)
      if (v_ok) {
        verified_drivers <- c(verified_drivers, dk)
      }
    } else {
      v_ok <- FALSE
    }

    first_ok <- FALSE
    if (!is.null(f$completions)) {
      for (c_item in f$completions) {
        sid <- c_item$sessionId
        if (sid %in% seen_sessions) next
        seen_sessions <- c(seen_sessions, sid)

        e_epoch <- parse_iso_epoch(c_item$endedAt)
        e_day <- if (!is.null(c_item$endedLocalDate)) c_item$endedLocalDate else substr(c_item$endedAt, 1L, 10L)

        if (!is.null(from_day) && !is.null(through_day) && e_day >= from_day && e_day <= through_day) {
          completed_sessions_total <- completed_sessions_total + 1L
          if (!(dk %in% active_driver_set)) {
            active_driver_set <- c(active_driver_set, dk)
          }
          for (bi in seq_along(buckets)) {
            b <- buckets[[bi]]
            if (e_day >= b$from && e_day <= b$through) {
              bucket_sessions[[bi]] <- bucket_sessions[[bi]] + 1L
              if (!(dk %in% bucket_drivers[[bi]])) {
                bucket_drivers[[bi]] <- c(bucket_drivers[[bi]], dk)
              }
            }
          }
        }

        if (in_cohort && v_ok && !first_ok && !is.na(e_epoch)) {
          if (e_epoch >= v_epoch && e_epoch < (s_epoch + seven_days_sec)) {
            first_ok <- TRUE
          }
        }
      }
    }

    if (first_ok) {
      first_session_drivers <- c(first_session_drivers, dk)
    }
  }

  n_signups <- length(unique(signup_drivers))
  n_verified <- length(unique(verified_drivers))
  n_first <- length(unique(first_session_drivers))
  n_active <- length(unique(active_driver_set))
  n_sessions <- completed_sessions_total

  # Stage 1: Direct < 10 suppression & adjacent funnel difference < 10 suppression
  sup_signups <- is_small_group(n_signups)
  sup_verified <- sup_signups || is_small_group(n_verified) || is_small_group(n_signups - n_verified)
  sup_first <- sup_verified || is_small_group(n_first) || is_small_group(n_verified - n_first)

  sup_active <- is_small_group(n_active)
  sup_sessions <- is_small_group(n_active)

  # Overlapping / consecutive revision suppression check
  check_prior_delta <- function(metric_name, current_val) {
    if (is.null(current_val) || is.na(current_val)) return(FALSE)
    for (p in prior_pubs) {
      if (!identical(p$timeZone, tz)) next
      pval <- p[[metric_name]]
      if (is.null(pval) || is.na(pval)) next
      same_range <- identical(p$from, from_day) && identical(p$through, through_day)
      overlaps <- !is.null(from_day) && !is.null(through_day) && !is.null(p$from) && !is.null(p$through) &&
        !(p$through < from_day || p$from > through_day)
      if (same_range || overlaps) {
        diff <- abs(as.integer(current_val) - as.integer(pval))
        if (diff > 0L && diff < 10L) {
          return(TRUE)
        }
      }
    }
    FALSE
  }

  if (check_prior_delta("signups", n_signups)) {
    sup_signups <- TRUE
    sup_verified <- TRUE
    sup_first <- TRUE
  }
  if (check_prior_delta("verified", n_verified)) {
    sup_verified <- TRUE
    sup_first <- TRUE
  }
  if (check_prior_delta("firstSession", n_first)) {
    sup_first <- TRUE
  }
  if (check_prior_delta("activeDrivers", n_active) || check_prior_delta("completedSessions", n_sessions)) {
    sup_active <- TRUE
    sup_sessions <- TRUE
  }

  # Build trend points (merging historical anonymous buckets if present)
  hist_map <- list()
  for (hb in hist_buckets) {
    hk <- paste0(hb$from, "..", hb$through)
    hist_map[[hk]] <- hb
  }

  trend <- vector("list", length(buckets))
  sup_bucket_active <- logical(length(buckets))
  sup_bucket_sessions <- logical(length(buckets))
  b_active_counts <- integer(length(buckets))
  b_session_counts <- integer(length(buckets))

  for (bi in seq_along(buckets)) {
    b <- buckets[[bi]]
    hk <- paste0(b$from, "..", b$through)
    if (!is.null(hist_map[[hk]]) && length(bucket_drivers[[bi]]) == 0L && bucket_sessions[[bi]] == 0L) {
      hb <- hist_map[[hk]]
      trend[[bi]] <- list(
        from = b$from,
        through = b$through,
        activeDrivers = hb$activeDrivers,
        completedSessions = hb$completedSessions
      )
      if (identical(hb$completedSessions$status, "suppressed")) {
        sup_bucket_sessions[[bi]] <- TRUE
        sup_bucket_active[[bi]] <- TRUE
      } else if (identical(hb$completedSessions$status, "available")) {
        b_active_counts[[bi]] <- as.integer(hb$activeDrivers$value)
        b_session_counts[[bi]] <- as.integer(hb$completedSessions$value)
      }
    } else {
      ba <- length(unique(bucket_drivers[[bi]]))
      bs <- bucket_sessions[[bi]]
      b_active_counts[[bi]] <- ba
      b_session_counts[[bi]] <- bs
      is_b_sup <- is_small_group(ba)
      sup_bucket_active[[bi]] <- is_b_sup
      sup_bucket_sessions[[bi]] <- is_b_sup
      trend[[bi]] <- list(
        from = b$from,
        through = b$through,
        activeDrivers = if (is_b_sup) suppressed_metric("count") else make_metric(ba, "count"),
        completedSessions = if (is_b_sup) suppressed_metric("count") else make_metric(bs, "count")
      )
    }
  }

  # Complementary suppression for completedSessions across buckets vs range total
  if (!expired_detail && !sup_sessions && n_sessions > 0L && length(buckets) > 1L) {
    suppressed_idx <- which(sup_bucket_sessions)
    if (length(suppressed_idx) == 1L) {
      # Find smallest non-zero released bucket to also suppress
      released_nonzero <- which(!sup_bucket_sessions & b_session_counts > 0L)
      if (length(released_nonzero) >= 1L) {
        pick <- released_nonzero[[which.min(b_session_counts[released_nonzero])]]
        sup_bucket_sessions[[pick]] <- TRUE
        sup_bucket_active[[pick]] <- TRUE
        trend[[pick]]$activeDrivers <- suppressed_metric("count")
        trend[[pick]]$completedSessions <- suppressed_metric("count")
      } else {
        sup_sessions <- TRUE
      }
    }
  }

  # Cards
  card_signups <- if (expired_detail) unavailable_metric(expired_reason, "count") else if (sup_signups) suppressed_metric("count") else make_metric(n_signups, "count")
  card_verified <- if (expired_detail) unavailable_metric(expired_reason, "count") else if (sup_verified) suppressed_metric("count") else make_metric(n_verified, "count")
  card_first <- if (expired_detail) unavailable_metric(expired_reason, "count") else if (sup_first) suppressed_metric("count") else make_metric(n_first, "count")

  card_active <- if (expired_detail) {
    unavailable_metric(expired_reason, "count")
  } else if (sup_active) {
    suppressed_metric("count")
  } else {
    make_metric(n_active, "count")
  }

  card_sessions <- if (expired_detail) {
    unavailable_metric(expired_reason, "count")
  } else if (sup_sessions) {
    suppressed_metric("count")
  } else {
    make_metric(n_sessions, "count")
  }

  # Funnel conversions
  if (expired_detail) {
    ver_conv <- unavailable_metric(expired_reason, "ratio")
    first_conv <- unavailable_metric(expired_reason, "ratio")
  } else {
    if (sup_signups || sup_verified) {
      ver_conv <- suppressed_metric("ratio")
    } else if (n_signups == 0L) {
      ver_conv <- unavailable_metric("insufficientData", "ratio")
    } else {
      ver_conv <- make_metric(n_verified / n_signups, "ratio", n_signups, n_signups)
    }

    if (sup_verified || sup_first) {
      first_conv <- suppressed_metric("ratio")
    } else if (n_verified == 0L) {
      first_conv <- unavailable_metric("insufficientData", "ratio")
    } else {
      first_conv <- make_metric(n_first / n_verified, "ratio", n_verified, n_verified)
    }
  }

  result <- list(
    timeZone = tz,
    from = from_day,
    through = through_day,
    publicationRevision = pub_revision,
    coverageThrough = coverage_through,
    cohortComplete = cohort_complete,
    cards = list(
      signups = card_signups,
      verified = card_verified,
      firstSession = card_first,
      activeDrivers = card_active,
      completedSessions = card_sessions
    ),
    funnel = list(
      verificationConversion = ver_conv,
      firstSessionConversion = first_conv
    ),
    trend = trend
  )

  list(
    schemaVersion = 1L,
    kind = "adoption",
    lease = request$lease,
    state = "computed",
    result = result
  )
}

raw_input <- paste(readLines(file("stdin", open = "r"), warn = FALSE), collapse = "\n")
req <- read_json_text(raw_input)
stopifnot(identical(req$schemaVersion, 1L), identical(req$kind, "adoption"))
out <- compute_adoption(req)
cat(write_json_text(out), "\n", sep = "")
