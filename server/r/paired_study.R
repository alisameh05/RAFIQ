suppressPackageStartupMessages(library(jsonlite))

request <- fromJSON(paste(readLines(file("stdin"), warn = FALSE), collapse = "\n"), simplifyVector = FALSE)
stopifnot(identical(request$schemaVersion, 1L), identical(request$kind, "studio"),
          identical(request$methodVersion, "paired-exact-sign-flip-v1"))

input <- request$inputs$request
rows <- request$inputs$rows
conditions <- unlist(input$conditionIds, use.names = FALSE)
stopifnot(length(conditions) == 2L, length(unique(conditions)) == 2L,
          identical(input$method, "pairedPermutation"))
min_size <- 10L
draws <- 10000L
seed <- 20261120L
rate_unit <- "incidents/hour"

metric <- function(value = NULL, n = NULL) {
  list(status = if (is.null(value)) "suppressed" else "available",
       value = value, unit = rate_unit, denominator = NULL, sampleSize = n,
       reason = if (is.null(value)) "suppressed" else NULL)
}

rates <- lapply(conditions, function(condition) {
  in_condition <- Filter(function(row) {
    identical(row$conditionId, condition) && row$monitoredMs > 0
  }, rows)
  keys <- vapply(in_condition, function(row) row$participantKey, character(1))
  stopifnot(!anyDuplicated(keys))
  setNames(vapply(in_condition, function(row) row$incidents * 3600000 / row$monitoredMs,
                  numeric(1)), keys)
})

groups <- lapply(seq_along(conditions), function(index) {
  group <- rates[[index]]
  n <- length(group)
  measure <- if (n >= min_size) metric(mean(group), n) else metric()
  list(conditionId = conditions[[index]], measure = measure, interval = NULL)
})

complete <- sort(intersect(names(rates[[1]]), names(rates[[2]])), method = "radix")
n <- length(complete)
stopifnot(n <= 16L)
inference <- NULL
if (n >= min_size) {
  differences <- unname(rates[[2]][complete] - rates[[1]][complete])
  effect <- mean(differences)

  # Every possible labeling within a pair is equally likely under the null.
  signs <- expand.grid(rep(list(c(-1, 1)), n), KEEP.OUT.ATTRS = FALSE)
  extremes <- abs(as.vector(as.matrix(signs) %*% differences))
  observed <- abs(sum(differences))
  tie_tolerance <- 64 * .Machine$double.eps * sum(abs(differences))
  p_value <- mean(extremes >= observed - tie_tolerance)

  set.seed(seed, kind = "Mersenne-Twister", normal.kind = "Inversion", sample.kind = "Rejection")
  indices <- sample.int(n, size = n * draws, replace = TRUE)
  draws_of_mean <- colMeans(matrix(differences[indices], nrow = n))
  bounds <- quantile(draws_of_mean, c(0.025, 0.975), names = FALSE, type = 7L)
  inference <- list(estimate = metric(effect, n),
                    interval = list(lower = bounds[1], upper = bounds[2], level = 0.95),
                    pValue = p_value, alpha = 0.05, label = "exploratory",
                    bootstrapDraws = draws, bootstrapSeed = seed)
}

result <- list(
  provenance = list(inputRevision = request$inputRevision, methodVersion = request$methodVersion,
                    analysisVersion = "paired-study-result-v1",
                    observationUnit = "completeParticipantPair", seed = seed),
  input = input, groups = groups, inference = inference,
  inferenceWithheldReason = if (is.null(inference)) "insufficientData" else NULL,
  limitations = list("Synthetic controlled evidence. This comparison is exploratory and does not establish a safety effect."),
  exportAvailable = FALSE
)
envelope <- request[c("schemaVersion", "kind", "lease", "inputRevision", "methodVersion")]
cat(toJSON(c(envelope, list(state = "computed", result = result)), auto_unbox = TRUE,
           null = "null", digits = NA), "\n", sep = "")
