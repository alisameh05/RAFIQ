import { privatePath } from '../account-entry/return';
import type { Versions } from './session-contract';

export const replaySourcesPath = '/analysis/what-if/sources';
const cursorPattern = /^[A-Za-z0-9_-]{1,512}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const replayBehaviorLabels = {
  drowsiness: 'Drowsiness',
  distraction: 'Distraction',
  phoneUse: 'Phone use',
  eating: 'Eating',
  drinking: 'Drinking',
} as const;

export type ReplayBehavior = keyof typeof replayBehaviorLabels;
export type ReplayThreshold = {
  behavior: ReplayBehavior;
  min: number;
  max: number;
  step: number;
  precision: number;
  initial: number;
};
export type ReplaySource = {
  sessionId: string;
  startedAt: string;
  versions: Versions;
  sourceRevision: string;
  seriesVersion: string;
  hasReferenceLabels: boolean;
  thresholds: ReplayThreshold[];
};

export function replaySourcePath(sessionId: string) {
  return replaySourcesPath + '/' + encodeURIComponent(sessionId);
}

export function whatIfSourceHref(sessionId: string) {
  return privatePath('what-if') + '?sessionId=' + encodeURIComponent(sessionId);
}

export function isReplaySessionId(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value);
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64;
}

function isBehavior(value: unknown): value is ReplayBehavior {
  return typeof value === 'string' && Object.hasOwn(replayBehaviorLabels, value);
}

export function parseExactScore(draft: string, threshold: ReplayThreshold): number | null {
  const text = draft.replace(',', '.');
  const decimalDigits = text.split('.')[1]?.length ?? 0;
  if (!/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(text) || decimalDigits > threshold.precision) return null;
  const number = Number(text);
  const scale = 10 ** threshold.precision;
  if (number < threshold.min || number > threshold.max
    || (Math.round(number * scale) - Math.round(threshold.min * scale)) % Math.round(threshold.step * scale) !== 0) return null;
  return number;
}

export function parseReplaySource(value: unknown): ReplaySource {
  if (!value || typeof value !== 'object') throw new Error('Invalid What-If source');
  const { sessionId, startedAt, versions, sourceRevision, seriesVersion, hasReferenceLabels, thresholds,
    adjustableBehaviors } = value as Record<string, unknown>;
  const sourceVersions = versions as Record<string, unknown> | null;
  if (!isReplaySessionId(sessionId) || typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))
    || !/(?:Z|[+-]\d{2}:\d{2})$/.test(startedAt)
    || !sourceVersions || !isVersion(sourceVersions.catalog) || !isVersion(sourceVersions.model)
    || !isVersion(sourceVersions.policy) || !isVersion(seriesVersion) || typeof hasReferenceLabels !== 'boolean'
    || typeof sourceRevision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(sourceRevision)
    || !Array.isArray(adjustableBehaviors) || !adjustableBehaviors.length
    || !adjustableBehaviors.every(isBehavior) || new Set(adjustableBehaviors).size !== adjustableBehaviors.length
    || !Array.isArray(thresholds) || thresholds.length !== adjustableBehaviors.length) {
    throw new Error('Invalid What-If source');
  }

  const parsed = thresholds.map((entry: unknown, index: number): ReplayThreshold => {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid What-If threshold');
    const { behavior, min, max, step, precision, initial } = entry as Partial<ReplayThreshold>;
    if (!isBehavior(behavior) || behavior !== adjustableBehaviors[index] || typeof min !== 'number'
      || typeof max !== 'number' || typeof step !== 'number' || typeof initial !== 'number'
      || typeof precision !== 'number' || !Number.isInteger(precision) || precision < 0 || precision > 6
      || !Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max > 1 || max <= min
      || !Number.isFinite(step) || step <= 0 || step > max - min
      || [min, max, step, initial].some((item) => Number(item.toFixed(precision)) !== item)) {
      throw new Error('Invalid What-If threshold');
    }
    const threshold = { behavior, min, max, step, precision, initial };
    if (parseExactScore(initial.toFixed(precision), threshold) === null || parseExactScore(max.toFixed(precision), threshold) === null) {
      throw new Error('Invalid What-If threshold');
    }
    return threshold;
  });
  return {
    sessionId, startedAt, seriesVersion, sourceRevision, hasReferenceLabels, thresholds: parsed,
    versions: { catalog: sourceVersions.catalog, model: sourceVersions.model, policy: sourceVersions.policy },
  };
}

export function parseReplaySourcePage(value: Record<string, unknown>) {
  const { items, nextCursor } = value;
  if (!Array.isArray(items) || items.length > 50
    || (nextCursor !== null && (typeof nextCursor !== 'string' || !cursorPattern.test(nextCursor)))) {
    throw new Error('Invalid What-If source page');
  }
  return { items: items.map(parseReplaySource), nextCursor };
}
