
import { GateProblem, type Versions } from './session-contract';
import { isConfidenceDistributions, type ConfidenceDistribution } from './evaluation';

export type { ConfidenceDistribution } from './evaluation';

export const overviewPath = '/analysis/personal-overview';
export const behaviorNames = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use',
  eating: 'Eating', drinking: 'Drinking',
};
export const behaviorCodes = Object.keys(behaviorNames) as Behavior[];
export const rangeNames = {
  last30Days: 'Last 30 days', last7Days: 'Last 7 days', allHistory: 'All available history', custom: 'Custom range',
};
export type Behavior = keyof typeof behaviorNames;
type RangeKind = keyof typeof rangeNames;
export const rangeKinds = Object.keys(rangeNames) as RangeKind[];

export type Filters = { kind: RangeKind; from: string; through: string; behaviors: Behavior[]; sessionIds: string[] };
export const defaultFilters: Filters = { kind: 'last30Days', from: '', through: '', behaviors: [], sessionIds: [] };

type OverviewReturn = {
  accountId: string; authorityId: string; filters: Filters;
  sessionId: string; scrollTop: number; tableScroll: number;
};
let overviewReturn: OverviewReturn | undefined;

export function rememberOverview(value: OverviewReturn) {
  overviewReturn = value;
}

export function pendingOverviewReturn(accountId: string, authorityId: string) {
  return overviewReturn?.accountId === accountId && overviewReturn.authorityId === authorityId ? overviewReturn : undefined;
}

export function forgetOverviewReturn() {
  overviewReturn = undefined;
}

export type Scope = {
  range: { kind: RangeKind; from?: string; through?: string };
  timeZone: string;
  behaviors: Behavior[];
  sessionIds: string[];
};

const statusNames = ['ready', 'syncing', 'unavailable'] as const;
type Status = (typeof statusNames)[number];

export type SessionOption = {
  sessionId: string;
  startedAt: string;
  localDate: string;
  status: Status;
  versions: Versions;
  inputRevision: string | null;
};

export const trendNames = {
  incidentRate: 'Incidents per monitored hour',
  warningRate: 'Warnings per monitored hour',
  behaviorShare: 'Share of time with detected behavior',
};
export type TrendMetric = keyof typeof trendNames;
export const trendMetrics = Object.keys(trendNames) as TrendMetric[];

export type Kpis = {
  sessions: number; monitoredMs: number; usableMs: number; observableSessions: number;
  incidents: number | null; incidentRate: number | null; warnings: number | null; warningRate: number | null;
  behaviorMs: number | null; behaviorShare: number | null; coverage: number | null;
};

export type TrendPoint = Kpis & { from: string; through: string };
export type BehaviorRow = {
  behavior: Behavior; usableMs: number; coverage: number | null; count: number | null;
  durationMs: number | null; eligibleSessions: number; detectedSessions: number; sessionShare: number | null;
};
type Comparison = { sessionId: string; kpis: Kpis; behaviors: BehaviorRow[] };
export type Overlap = { left: Behavior; right: Behavior; jointSessions: number; incidents: number | null };
export const bandStarts = [0, 300_000, 900_000, 1_800_000, 3_600_000];
export type Band = {
  fromMs: number; throughMs: number | null; monitoredMs: number; usableMs: number;
  sessions: number; observableSessions: number; incidents: number; coverage: number | null; incidentRate: number | null;
};
export const timeOfDayHours = [0, 6, 12, 18];
export type TimeOfDayBucket = {
  fromHour: number; throughHour: number; monitoredMs: number; usableMs: number;
  sessions: number; observableSessions: number; incidents: number; coverage: number | null; incidentRate: number | null;
};
export const findingReasons = {
  noPriorWindow: 'There is no bounded prior window for this range.',
  currentNoSessions: 'The selected period has no eligible completed sessions.',
  priorNoSessions: 'The prior period has no eligible completed sessions under the applied filters.',
  currentLowExposure: 'The selected period had less than 15 monitored minutes.',
  priorLowExposure: 'The prior period had less than 15 monitored minutes.',
  currentLowCoverage: 'The selected period had less than 90% observation coverage.',
  priorLowCoverage: 'The prior period had less than 90% observation coverage.',
  unavailableValue: 'The measure is unavailable in one or both periods.',
  versionsUnverified: 'Version comparability is unverified for this measure.',
};
type FindingReason = keyof typeof findingReasons;
type Finding = {
  metric: TrendMetric; reason: FindingReason | null; absoluteChange: number | null; relativeChange: number | null;
};
export type PeriodComparison = {
  prior: { from: string; through: string; kpis: Kpis } | null;
  currentVersions: Versions[]; priorVersions: Versions[]; findings: Finding[];
};
type Result = {
  kpis: Kpis; behaviors: BehaviorRow[]; trend: TrendPoint[]; comparison: Comparison[];
  overlaps: Overlap[]; bands: Band[]; periodComparison: PeriodComparison;
  confidenceDistributions?: ConfidenceDistribution[];
  timeOfDay?: TimeOfDayBucket[];
  provenance: { methodVersion: string; inputRevision: string; independentRerun: true; observationUnit: 'session' };
};

export type Snapshot = {
  scope: Scope; periodFrom: string | null; periodThrough: string | null; today: string;
  grouping: 'day' | 'week'; options: SessionOption[]; counts: Record<Status, number>;
  invalidSessionIds: string[]; sourceIds: string[]; sourceRevision: string;
} & ({ state: 'ready'; result: Result } | { state: 'pending' | 'empty' | 'unavailable' | 'failed' });
export type ReadySnapshot = Extract<Snapshot, { state: 'ready' }>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isoDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function whole(value: unknown): value is number {
  return amount(value) && Number.isSafeInteger(value);
}

function nullableAmount(value: unknown): value is number | null {
  return value === null || amount(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function list<T>(value: unknown, predicate: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(predicate);
}

function behavior(value: unknown): value is Behavior {
  return text(value) && Object.hasOwn(behaviorNames, value);
}

function isScope(value: unknown): value is Scope {
  return record(value) && text(value.timeZone) && list(value.behaviors, behavior) && list(value.sessionIds, text)
    && record(value.range) && text(value.range.kind) && Object.hasOwn(rangeNames, value.range.kind)
    && (value.range.kind !== 'custom' || (isoDay(value.range.from) && isoDay(value.range.through)));
}

function isVersions(value: unknown): value is Versions {
  return record(value) && text(value.catalog) && text(value.model) && text(value.policy);
}

function isOption(value: unknown): value is SessionOption {
  return record(value) && text(value.sessionId) && text(value.startedAt) && Number.isFinite(Date.parse(value.startedAt))
    && isoDay(value.localDate) && (value.status === 'ready' || value.status === 'syncing' || value.status === 'unavailable')
    && (value.status === 'ready' ? text(value.inputRevision) : value.inputRevision === null)
    && isVersions(value.versions);
}

function isKpis(value: unknown): value is Kpis {
  return record(value) && whole(value.sessions) && whole(value.monitoredMs) && whole(value.usableMs)
    && whole(value.observableSessions) && ['incidents', 'incidentRate', 'warnings', 'warningRate', 'behaviorMs',
      'behaviorShare', 'coverage'].every(key => nullableAmount(value[key]));
}

function isPoint(value: unknown): value is TrendPoint {
  return record(value) && isoDay(value.from) && isoDay(value.through) && isKpis(value);
}

function isBehaviorRow(value: unknown): value is BehaviorRow {
  return record(value) && behavior(value.behavior) && whole(value.usableMs)
    && whole(value.eligibleSessions) && whole(value.detectedSessions)
    && ['count', 'durationMs', 'coverage', 'sessionShare'].every(key => nullableAmount(value[key]));
}

function isComparison(value: unknown): value is Comparison {
  return record(value) && text(value.sessionId) && isKpis(value.kpis) && list(value.behaviors, isBehaviorRow);
}

function isOverlap(value: unknown): value is Overlap {
  return record(value) && behavior(value.left) && behavior(value.right) && value.left !== value.right
    && whole(value.jointSessions) && (value.jointSessions ? whole(value.incidents) : value.incidents === null);
}

function isBand(value: unknown): value is Band {
  return record(value) && whole(value.fromMs) && (value.throughMs === null || whole(value.throughMs))
    && whole(value.monitoredMs) && whole(value.usableMs) && whole(value.sessions) && whole(value.incidents)
    && whole(value.observableSessions) && value.observableSessions <= value.sessions
    && nullableAmount(value.coverage) && (value.observableSessions ? amount(value.incidentRate) : value.incidentRate === null);
}

function isTimeOfDayBucket(value: unknown): value is TimeOfDayBucket {
  return record(value) && whole(value.fromHour) && whole(value.throughHour) && value.fromHour < value.throughHour
    && whole(value.monitoredMs) && whole(value.usableMs) && value.usableMs <= value.monitoredMs
    && whole(value.sessions) && whole(value.incidents) && whole(value.observableSessions)
    && value.observableSessions <= value.sessions
    && (value.monitoredMs ? amount(value.coverage) : value.coverage === null)
    && (value.observableSessions ? amount(value.incidentRate) : value.incidentRate === null);
}

function isTimeOfDay(value: unknown): value is TimeOfDayBucket[] {
  return list(value, isTimeOfDayBucket) && value.length === timeOfDayHours.length
    && value.every((bucket, index) => bucket.fromHour === timeOfDayHours[index]
      && bucket.throughHour === (timeOfDayHours[index + 1] ?? 24));
}

// Version 3 adds time-of-day buckets. Version 2 results remain readable without them.
const overviewMethods = ['personal-overview-v2', 'personal-overview-v3'];

function isSignedValue(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isFinding(value: unknown): value is Finding {
  return record(value) && text(value.metric) && Object.hasOwn(trendNames, value.metric)
    && (value.reason === null || (text(value.reason) && Object.hasOwn(findingReasons, value.reason)))
    && isSignedValue(value.absoluteChange) && isSignedValue(value.relativeChange)
    && (value.reason === null ? value.absoluteChange !== null
      : value.absoluteChange === null && value.relativeChange === null);
}

function isPeriodComparison(value: unknown): value is PeriodComparison {
  return record(value) && (value.prior === null || (record(value.prior) && isoDay(value.prior.from)
      && isoDay(value.prior.through) && value.prior.from <= value.prior.through && isKpis(value.prior.kpis)))
    && list(value.currentVersions, isVersions) && list(value.priorVersions, isVersions)
    && list(value.findings, isFinding) && value.findings.length === trendMetrics.length
    && value.findings.every((finding, index) => finding.metric === trendMetrics[index]);
}

function isResult(value: unknown): value is Result {
  return record(value) && isKpis(value.kpis) && list(value.behaviors, isBehaviorRow) && list(value.trend, isPoint)
    && list(value.comparison, isComparison) && list(value.overlaps, isOverlap) && list(value.bands, isBand)
    && value.bands.length === bandStarts.length && value.bands.every((band, index) =>
      band.fromMs === bandStarts[index] && band.throughMs === (bandStarts[index + 1] ?? null))
    && isPeriodComparison(value.periodComparison)
    && (value.confidenceDistributions === undefined || isConfidenceDistributions(value.confidenceDistributions))
    && record(value.provenance) && text(value.provenance.inputRevision)
    && typeof value.provenance.methodVersion === 'string' && overviewMethods.includes(value.provenance.methodVersion)
    && (value.provenance.methodVersion === 'personal-overview-v2'
      ? value.timeOfDay === undefined : isTimeOfDay(value.timeOfDay))
    && value.provenance.independentRerun === true
    && value.provenance.observationUnit === 'session';
}

function isSnapshot(value: Record<string, unknown>): value is Snapshot & Record<string, unknown> {
  const { state, counts } = value;
  return isScope(value.scope) && (value.periodFrom === null || isoDay(value.periodFrom))
    && (value.periodThrough === null || isoDay(value.periodThrough)) && isoDay(value.today)
    && (value.grouping === 'day' || value.grouping === 'week') && list(value.options, isOption)
    && record(counts) && statusNames.every(status => whole(counts[status]))
    && list(value.invalidSessionIds, text) && list(value.sourceIds, text) && text(value.sourceRevision)
    && (state === 'ready' ? isResult(value.result) : state === 'empty' || state === 'failed'
      || state === 'pending' || state === 'unavailable');
}

export function requestScope(filters: Filters, timeZone: string): Scope {
  const { kind, from, through, behaviors, sessionIds } = filters;
  return { timeZone, behaviors, sessionIds, range: kind === 'custom' ? { kind, from, through } : { kind } };
}

export function parseSnapshot(value: Record<string, unknown>, requested: Scope): Snapshot {
  if (!isSnapshot(value) || value.scope.timeZone !== requested.timeZone || value.scope.range.kind !== requested.range.kind
    || value.scope.range.from !== requested.range.from || value.scope.range.through !== requested.range.through
    || !sameMembers(requested.behaviors.length ? requested.behaviors : behaviorCodes, value.scope.behaviors)
    || !sameMembers(requested.sessionIds, value.scope.sessionIds)) {
    throw new GateProblem('invalid_overview', undefined, 422);
  }
  return value;
}

function sameMembers<T>(left: T[], right: T[]) {
  return left.length === right.length && left.every(value => right.includes(value));
}

export function overviewDates(filters: Filters, today: string) {
  if (filters.kind === 'custom') return { from: filters.from, through: filters.through };
  if (filters.kind === 'allHistory') return { from: '', through: today };
  const from = new Date(today + 'T00:00:00Z');
  from.setUTCDate(from.getUTCDate() - (filters.kind === 'last7Days' ? 6 : 29));
  return { from: from.toISOString().slice(0, 10), through: today };
}

export function dateError(filters: Filters) {
  if (filters.kind !== 'custom') return '';
  if (!isoDay(filters.from) || !isoDay(filters.through)) return 'Enter a valid From and Through date.';
  const days = (Date.parse(filters.through) - Date.parse(filters.from)) / 86_400_000;
  if (days < 0) return 'Through must be on or after From.';
  if (days >= 3660) return 'Choose an inclusive range of up to 3,660 days.';
  return '';
}

export function sessionDate(option: SessionOption, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(option.startedAt));
}

export function sessionScopeLabel(ids: string[], options: SessionOption[], timeZone: string) {
  if (!ids.length) return 'All eligible sessions';
  const labels = options.filter(option => ids.includes(option.sessionId)).map(option => sessionDate(option, timeZone));
  if (labels.length < ids.length) labels.push(ids.length - labels.length + ' unavailable');
  return ids.length + ' selected sessions (' + labels.join(' · ') + ')';
}
