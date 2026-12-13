import type { Versions } from './session-contract';

export type AnalyticsState = 'pending' | 'unavailable' | 'ready';
export type AnalyticsStatus = {
  state: AnalyticsState;
  reason: string | null;
  result: ValidatedAnalytics | null;
  previousResult?: ValidatedAnalytics;
  job?: { jobId: string; state: 'queued' | 'processing' | 'ready' | 'failed' };
  statusPath?: string;
};

export type ConfidenceCategory = 'normal' | 'drowsiness' | 'distraction' | 'phoneUse' | 'eating' | 'drinking';

export type ConfidenceDistribution = {
  behavior: ConfidenceCategory;
  status: 'available' | 'unavailable';
  count: number | null;
  min: number | null;
  q1: number | null;
  median: number | null;
  mean: number | null;
  q3: number | null;
  max: number | null;
  bins: number[] | null;
};

export type BehaviorAnalysis = {
  breakdown: Array<{ behavior: string; count: number | null; durationMs: number | null }>;
  distribution: { kind: 'individual'; sampleSize: number; samples: Array<{ behavior: string; durationMs: number }> }
    | { kind: 'binned'; sampleSize: number; bins: Array<{ behavior: string; counts: number[] }> };
  confidenceDistributions?: ConfidenceDistribution[] | null;
};

export type ValidatedAnalytics = {
  sessionId: string;
  versions: Versions;
  provenance: {
    inputRevision: string;
    methodVersion: string;
    analysisVersion: string;
    observationUnit: string;
    seed: string | null;
    validation: {
      independentRerun: boolean;
      matchingCounts: boolean;
      maxAbsoluteError: number;
      reviewer: string;
      reviewedAt: string;
      publicationRevision: string;
    };
  };
  behaviors: string[];
  metrics: Array<{ code: string; value: number; unit: string; denominator: number | null }>;
  limitations: string[];
  behaviorAnalysis?: BehaviorAnalysis | null;
};

export type GateStatus = 'passed' | 'failed' | 'pending';
export type ReachingDisposition = {
  state: GateStatus;
  enabled: boolean;
  criteriaVersion: string;
  summary: string;
  gates: Array<{
    id: string;
    label: string;
    status: GateStatus;
    evidenceRef: string | null;
    approvedBy: string | null;
    approvedAt: string | null;
  }>;
};

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function detail(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 240;
}

function isVersions(value: unknown): value is Versions {
  return record(value) && detail(value.catalog) && detail(value.model) && detail(value.policy);
}

function isValidation(value: unknown): boolean {
  return record(value) && value.independentRerun === true && value.matchingCounts === true
    && typeof value.maxAbsoluteError === 'number' && value.maxAbsoluteError >= 0
    && value.maxAbsoluteError <= 0.000001 && detail(value.reviewer)
    && detail(value.reviewedAt) && detail(value.publicationRevision);
}

function whole(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function score(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

const CONFIDENCE_CATEGORIES = new Set<string>([
  'normal', 'drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking',
]);

export function isConfidenceDistributions(value: unknown): value is ConfidenceDistribution[] {
  if (!Array.isArray(value) || value.length > 6) return false;
  const seen = new Set<string>();
  for (const row of value) {
    if (!record(row) || typeof row.behavior !== 'string' || !CONFIDENCE_CATEGORIES.has(row.behavior)
      || seen.has(row.behavior)) return false;
    seen.add(row.behavior);
    if (row.status === 'unavailable') {
      if (row.count !== null || row.bins !== null
        || ['min', 'q1', 'median', 'mean', 'q3', 'max'].some((field) => row[field] !== null)) return false;
      continue;
    }
    if (row.status !== 'available' || !whole(row.count)
      || !Array.isArray(row.bins) || row.bins.length !== 5 || !row.bins.every((bin) => whole(bin))
      || row.bins.reduce((total, bin) => total + bin, 0) !== row.count) return false;
    if (row.count === 0) {
      if (['min', 'q1', 'median', 'mean', 'q3', 'max'].some((field) => row[field] !== null)) return false;
    } else if (['min', 'q1', 'median', 'mean', 'q3', 'max'].some((field) => !score(row[field]))) {
      return false;
    }
  }
  return true;
}

function isBehaviorAnalysis(value: unknown, behaviors: string[]) {
  if (!record(value) || !Array.isArray(value.breakdown) || value.breakdown.length !== behaviors.length
    || !record(value.distribution)) return false;
  if (value.confidenceDistributions !== undefined && value.confidenceDistributions !== null
    && !isConfidenceDistributions(value.confidenceDistributions)) return false;
  const counts = new Map<string, number>();
  for (const [index, row] of value.breakdown.entries()) {
    if (!record(row) || row.behavior !== behaviors[index]) return false;
    if (row.count === null && row.durationMs === null) continue;
    if (!whole(row.count, 1024) || !whole(row.durationMs)) return false;
    counts.set(behaviors[index], row.count);
  }
  const distribution = value.distribution;
  if (!whole(distribution.sampleSize, 1024)
    || distribution.sampleSize !== [...counts.values()].reduce((sum, count) => sum + count, 0)) return false;
  if (distribution.kind === 'individual' && distribution.sampleSize <= 30 && Array.isArray(distribution.samples)
    && distribution.samples.length === distribution.sampleSize) {
    for (const sample of distribution.samples) {
      if (!record(sample) || typeof sample.behavior !== 'string' || !whole(sample.durationMs)) return false;
      const remaining = counts.get(sample.behavior);
      if (!remaining) return false;
      counts.set(sample.behavior, remaining - 1);
    }
    return true;
  }
  return distribution.kind === 'binned' && distribution.sampleSize > 30 && Array.isArray(distribution.bins)
    && distribution.bins.length === counts.size && distribution.bins.every((row, index) =>
      record(row) && row.behavior === [...counts.keys()][index] && Array.isArray(row.counts)
      && row.counts.length === 5 && row.counts.every((count) => whole(count, 1024))
      && row.counts.reduce((sum, count) => sum + count, 0) === counts.get(row.behavior as string));
}

function isResult(value: unknown): value is ValidatedAnalytics {
  if (!record(value) || !detail(value.sessionId) || !isVersions(value.versions) || !record(value.provenance)) return false;
  const provenance = value.provenance;
  if (!detail(provenance.inputRevision) || !detail(provenance.methodVersion)
    || !detail(provenance.analysisVersion) || !detail(provenance.observationUnit)
    || !(provenance.seed === null || detail(provenance.seed)) || !isValidation(provenance.validation)) return false;
  if (!Array.isArray(value.behaviors) || !value.behaviors.every(detail)
    || !Array.isArray(value.metrics) || !value.metrics.every((metric) => record(metric)
      && detail(metric.code) && typeof metric.value === 'number' && Number.isFinite(metric.value)
      && metric.value >= 0 && detail(metric.unit)
      && (metric.denominator === null || (typeof metric.denominator === 'number'
        && Number.isFinite(metric.denominator) && metric.denominator > 0)))
    || !Array.isArray(value.limitations) || !value.limitations.every(detail)) return false;
  return value.behaviorAnalysis == null || isBehaviorAnalysis(value.behaviorAnalysis, value.behaviors);
}

export function parseAnalyticsStatus(value: unknown): AnalyticsStatus {
  if (!record(value) || !['pending', 'unavailable', 'ready'].includes(value.state as string)) {
    throw new Error('Invalid analytics status');
  }
  if (value.reason !== null && value.reason !== undefined && !detail(value.reason)) throw new Error('Invalid analytics status');
  const result = value.result === null || value.result === undefined ? null : value.result;
  if (value.state === 'ready' && !isResult(result)) throw new Error('Analytics result is not validated');
  const previousResult = value.previousResult;
  if (previousResult !== undefined && (value.state === 'ready' || result !== null || !isResult(previousResult))) {
    throw new Error('Invalid previous analytics result');
  }
  let job: AnalyticsStatus['job'];
  if (value.job !== undefined) {
    if (!record(value.job) || !detail(value.job.jobId)
      || !['queued', 'processing', 'ready', 'failed'].includes(value.job.state as string)
      || !detail(value.statusPath)) throw new Error('Invalid analytics job status');
    job = { jobId: value.job.jobId, state: value.job.state as NonNullable<AnalyticsStatus['job']>['state'] };
  }
  return {
    job, statusPath: job ? value.statusPath as string : undefined,
    state: value.state as AnalyticsState,
    reason: value.reason === undefined ? null : value.reason as string | null,
    result: result as ValidatedAnalytics | null,
    previousResult: previousResult as ValidatedAnalytics | undefined,
  };
}

export function parseReachingDisposition(value: unknown): ReachingDisposition {
  if (!record(value) || !['passed', 'failed', 'pending'].includes(value.state as string)
    || typeof value.enabled !== 'boolean' || !detail(value.criteriaVersion)
    || !detail(value.summary) || !Array.isArray(value.gates)) throw new Error('Invalid reaching disposition');
  const gates = value.gates.map((gate) => {
    if (!record(gate) || !detail(gate.id) || !detail(gate.label)
      || !['passed', 'failed', 'pending'].includes(gate.status as string)
      || !(gate.evidenceRef === null || detail(gate.evidenceRef))
      || !(gate.approvedBy === null || detail(gate.approvedBy))
      || !(gate.approvedAt === null || detail(gate.approvedAt))) throw new Error('Invalid reaching gate');
    return gate as unknown as ReachingDisposition['gates'][number];
  });
  return { ...value, gates } as unknown as ReachingDisposition;
}

export function analyticsLabel(state: AnalyticsState) {
  return state === 'ready' ? 'Ready — validated R output'
    : state === 'pending' ? 'Pending — calculation has not completed'
      : 'Unavailable — no validated result';
}

export function dispositionLabel(state: GateStatus) {
  return state === 'passed' ? 'Passed' : state === 'failed' ? 'Failed' : 'Pending';
}
