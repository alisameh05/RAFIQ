import { privatePath } from '../account-entry/return';
import { isReplaySessionId, parseExactScore, parseReplaySource, type ReplayBehavior } from './what-if-contract';

export const replayRunsPath = '/analysis/what-if/runs';
export const replayRunStates = {
  queued: 'Queued', processing: 'Processing', ready: 'Ready',
  retryable: 'Retryable', invalid: 'Invalid inputs', unavailable: 'Unavailable',
} as const;

export type ReplayThresholdValue = { behavior: ReplayBehavior; score: number };
type Scope = { behavior: ReplayBehavior; sampleSize: number; observableMs: number };
type Descriptive = { positiveSamples: number; episodes: number; episodesPerHour: number };
type Quality = {
  precision: number | null; recall: number | null; accuracy: number;
  falseAlarms: number; missedDetections: number; predictedPositive: number; referencePositive: number;
};
type Sides<T> = { baseline: T; simulated: T };
export type ReplayComparison = Scope & Sides<Descriptive> & { quality: (Sides<Quality> & { sampleSize: number }) | null };

export function replayRunPath(id: string) {
  return replayRunsPath + '/' + encodeURIComponent(id);
}

export function replayHistoryCursor(value: string | null) {
  return value && /^[A-Za-z0-9_-]{1,512}$/.test(value) ? value : undefined;
}

export function whatIfRunHref(id: string, historyCursor?: string) {
  const query = new URLSearchParams({ runId: id });
  if (historyCursor) query.set('historyCursor', historyCursor);
  return privatePath('what-if') + '?' + query;
}

function invalid(): never {
  throw new Error('Invalid What-If comparison');
}

function record(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}

function timestamp(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) invalid();
  return value;
}

function count(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

function number(value: unknown, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) invalid();
  return value;
}

function score(value: unknown, denominator: number) {
  return denominator === 0 && value === null ? null : denominator > 0 ? number(value, 1) : invalid();
}

function parseInput(value: unknown) {
  const accepted = record(value);
  const source = parseReplaySource(accepted.source);
  const { methodVersion, analysisVersion, inputRevision } = accepted;
  if (typeof methodVersion !== 'string' || typeof analysisVersion !== 'string'
    || typeof inputRevision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(inputRevision)) invalid();
  const scope = list(accepted.scope).map((value): Scope => {
    const row = record(value);
    const threshold = source.thresholds.find(({ behavior }) => behavior === row.behavior);
    if (!threshold) invalid();
    return { behavior: threshold.behavior, sampleSize: count(row.sampleSize, 10), observableMs: count(row.observableMs, 1) };
  });
  if (!scope.length || new Set(scope.map(row => row.behavior)).size !== scope.length) invalid();
  function thresholds(value: unknown): ReplayThresholdValue[] {
    const rows = list(value);
    if (rows.length !== scope.length) invalid();
    return rows.map((entry, index) => {
      const row = record(entry);
      const bounds = source.thresholds.find(({ behavior }) => behavior === row.behavior);
      if (!bounds || row.behavior !== scope[index].behavior || typeof row.score !== 'number'
        || parseExactScore(String(row.score), bounds) === null) invalid();
      return { behavior: bounds.behavior, score: row.score };
    });
  }
  return { source, methodVersion, analysisVersion, inputRevision, scope, cadenceMs: count(accepted.cadenceMs, 1),
    baseline: thresholds(accepted.baseline), thresholds: thresholds(accepted.thresholds) };
}

function comparison(value: unknown, scope: Scope): ReplayComparison {
  const row = record(value);
  if (row.behavior !== scope.behavior || row.sampleSize !== scope.sampleSize || row.observableMs !== scope.observableMs) invalid();
  function descriptive(value: unknown): Descriptive {
    const side = record(value);
    const positiveSamples = count(side.positiveSamples, 0, scope.sampleSize);
    const episodes = count(side.episodes, 0, positiveSamples);
    return { positiveSamples, episodes, episodesPerHour: number(side.episodesPerHour) };
  }
  function quality(value: unknown, sampleSize: number): Quality {
    const side = record(value);
    const predictedPositive = count(side.predictedPositive, 0, sampleSize);
    const referencePositive = count(side.referencePositive, 0, sampleSize);
    return { predictedPositive, referencePositive, accuracy: number(side.accuracy, 1),
      precision: score(side.precision, predictedPositive), recall: score(side.recall, referencePositive),
      falseAlarms: count(side.falseAlarms, 0, sampleSize - referencePositive),
      missedDetections: count(side.missedDetections, 0, referencePositive) };
  }
  const labeled = row.quality === null ? null : record(row.quality);
  const sampleSize = labeled ? count(labeled.sampleSize, 1, scope.sampleSize) : 0;
  const scored = labeled ? { sampleSize, baseline: quality(labeled.baseline, sampleSize),
    simulated: quality(labeled.simulated, sampleSize) } : null;
  if (scored && scored.baseline.referencePositive !== scored.simulated.referencePositive) invalid();
  return { ...scope, baseline: descriptive(row.baseline), simulated: descriptive(row.simulated), quality: scored };
}

export function parseReplayRun(value: unknown, expectedId?: string, summary = false) {
  const data = record(value);
  const job = record(data.job);
  const { jobId, state } = job;
  if (!isReplaySessionId(jobId) || (expectedId && expectedId.toLowerCase() !== jobId)
    || typeof state !== 'string' || !Object.hasOwn(replayRunStates, state) || data.statusPath !== '/api/v1' + replayRunPath(jobId)) invalid();
  const input = state === 'unavailable' && data.input === null ? null : parseInput(data.input);
  if ((state === 'unavailable') !== (input === null)) invalid();
  let result: ReplayComparison[] | null = null;
  if (state === 'ready' && !summary && input) {
    const payload = record(data.result);
    const rows = list(payload.comparison);
    if (payload.inputRevision !== input.inputRevision || payload.reproduced !== true || rows.length !== input.scope.length) invalid();
    result = rows.map((row, index) => comparison(row, input.scope[index]));
  } else if (data.result !== null) invalid();
  return { jobId, state: state as keyof typeof replayRunStates, input, result, createdAt: timestamp(data.createdAt) };
}

export type ReplayRun = ReturnType<typeof parseReplayRun>;

export function parseReplayHistory(value: Record<string, unknown>) {
  const { items, nextCursor } = value;
  if (!Array.isArray(items) || items.length > 50 ||
    (nextCursor !== null && (typeof nextCursor !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(nextCursor)))) invalid();
  return { items: items.map((row) => parseReplayRun(row, undefined, true)), nextCursor };
}
