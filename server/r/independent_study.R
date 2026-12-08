suppressPackageStartupMessages(library(jsonlite))

request <- fromJSON(paste(readLines(file("stdin"), warn = FALSE), collapse = "\n"), simplifyVector = FALSE)
stopifnot(identical(request$schemaVersion, 1L), identical(request$kind, "studio"),
          identical(request$methodVersion, "fisher-exact-wilson-v1"))

input <- request$inputs$request
rows <- request$inputs$rows
conditions <- unlist(input$conditionIds, use.names = FALSE)
stopifnot(length(conditions) == 2L, length(unique(conditions)) == 2L,
          identical(input$method, "fishersExact"),
          !anyDuplicated(vapply(rows, function(row) row$participantKey, character(1))),
          all(vapply(rows, function(row) row$conditionId %in% conditions, logical(1))))

eligible <- Filter(function(row) row$monitoredMs > 0, rows)
arms <- lapply(conditions, function(condition) {
  Filter(function(row) identical(row$conditionId, condition), eligible)
})
participants <- lengths(arms)
incidents <- vapply(arms, function(arm) {
  sum(vapply(arm, function(row) row$incidents > 0, logical(1)))
}, integer(1))
min_size <- 10L
can_compare <- all(participants >= min_size)
alpha <- 0.05

wilson <- function(events, n) {
  proportion <- events / n
  z <- qnorm(1 - alpha / 2)
  divisor <- 1 + z^2 / n
  center <- (proportion + z^2 / (2 * n)) / divisor
  half_width <- z * sqrt(proportion * (1 - proportion) / n + z^2 / (4 * n^2)) / divisor
  list(lower = if (events == 0L) 0 else center - half_width,
       upper = if (events == n) 1 else center + half_width, level = 0.95)
}

groups <- lapply(seq_along(conditions), function(index) {
  visible <- participants[index] >= min_size
  n <- if (visible) participants[index] else NULL
  count <- if (visible) incidents[index] else NULL
  measure <- list(status = if (visible) "available" else "suppressed",
                  value = if (visible) count / n else NULL,
                  unit = "proportion", denominator = n, sampleSize = n,
                  reason = if (visible) NULL else "suppressed")
  list(conditionId = conditions[[index]], measure = measure, incidentParticipants = count,
       interval = if (can_compare) wilson(count, n) else NULL)
})

inference <- NULL
if (can_compare) {
  counts <- cbind(incidents, participants - incidents)
  inference <- list(pValue = fisher.test(counts, alternative = "two.sided", conf.int = FALSE)$p.value,
                    alpha = alpha, label = "exploratory")
}

result <- list(
  provenance = list(inputRevision = request$inputRevision, methodVersion = request$methodVersion,
                    analysisVersion = "independent-study-result-v1",
                    observationUnit = "participantInOneArm", seed = NULL),
  input = input, groups = groups, inference = inference,
  inferenceWithheldReason = if (can_compare) NULL else "insufficientData",
  limitations = list("Synthetic controlled evidence. This comparison is exploratory and does not establish a safety effect."),
  exportAvailable = FALSE
)
envelope <- request[c("schemaVersion", "kind", "lease", "inputRevision", "methodVersion")]
cat(toJSON(c(envelope, list(state = "computed", result = result)), auto_unbox = TRUE,
           null = "null", digits = NA), "\n", sep = "")
