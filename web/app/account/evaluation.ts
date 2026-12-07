import type { Versions } from './session-contract';

export type AnalyticsState = 'pending' | 'unavailable' | 'ready';
export type AnalyticsStatus = {
  state: AnalyticsState;
  reason: string | null;
  result: ValidatedAnalytics | null;
  job?: { jobId: string; state: 'queued' | 'processing' | 'ready' | 'failed' };
  statusPath?: string;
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
  return true;
}

export function parseAnalyticsStatus(value: unknown): AnalyticsStatus {
  if (!record(value) || !['pending', 'unavailable', 'ready'].includes(value.state as string)) {
    throw new Error('Invalid analytics status');
  }
  if (value.reason !== null && value.reason !== undefined && !detail(value.reason)) throw new Error('Invalid analytics status');
  const result = value.result === null || value.result === undefined ? null : value.result;
  if (value.state === 'ready' && !isResult(result)) throw new Error('Analytics result is not validated');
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
