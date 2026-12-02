#!/usr/bin/env Rscript

arguments <- commandArgs(trailingOnly = TRUE)
if (length(arguments) != 2L) {
  stop("Usage: Rscript --vanilla server/r/score_benchmark.R <input.json> <result.json>", call. = FALSE)
}

script_argument <- grep("^--file=", commandArgs(trailingOnly = FALSE), value = TRUE)
source(file.path(dirname(sub("^--file=", "", script_argument)), "benchmark_score.R"))

input <- jsonlite::read_json(arguments[[1L]], simplifyVector = FALSE)
trace_columns <- function(trace) {
  trace$timestampMs <- unlist(trace$timestampMs, use.names = FALSE)
  trace$state <- unlist(trace$state, use.names = FALSE)
  trace$behaviors <- lapply(trace$behaviors, unlist, use.names = FALSE)
  trace
}
input$runs <- lapply(input$runs, function(run) {
  run$reference <- trace_columns(run$reference)
  run$prediction <- trace_columns(run$prediction)
  run$warnings <- lapply(run$warnings, function(warning) {
    warning$behaviors <- unlist(warning$behaviors, use.names = FALSE)
    warning
  })
  run
})

result <- score_benchmark(input)
jsonlite::write_json(result, arguments[[2L]], auto_unbox = TRUE, null = "null", digits = NA, pretty = TRUE)
