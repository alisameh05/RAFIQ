import type { Versions } from './session-contract';
import { BEHAVIOR_CODES, type BehaviorCode } from './vision-frame';

export const LOCAL_ITEM_SCHEMA = 'local-item-1';

export type IntervalStatus = 'usable' | 'observationLoss' | 'deliberatePause';

type Common = {
  itemId: string;
  sessionId: string;
  schemaVersion: string;
  versions: Versions;
  captureTime: string;
};

export type ObservationInterval = Common & {
  kind: 'observationInterval';
  startMs: number;
  endMs: number;
  status: IntervalStatus;
  reason: string | null;
  observableBehaviors: BehaviorCode[];
};

export type MeasurementSample = { atMs: number; code: string; value: number; unit: string };

export type Measurement = Common & {
  kind: 'measurement';
  seriesVersion: string;
  samples: MeasurementSample[];
};

export type Detection = Common & {
  kind: 'detection';
  behavior: BehaviorCode;
  startMs: number;
  endMs: number;
  confidence: number;
  measurementRefs: string[];
};

export type LocalItem = ObservationInterval | Measurement | Detection;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-zA-Z0-9]{0,39}$/;
const VERSION = /^\S{1,32}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION.test(value);
}

function isTime(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && /Z|[+-]\d{2}:\d{2}$/.test(value);
}

function isBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBehavior(value: unknown): value is BehaviorCode {
  return typeof value === 'string' && (BEHAVIOR_CODES as readonly string[]).includes(value);
}

function isVersions(value: unknown): value is Versions {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false;
  return isVersion(value.catalog) && isVersion(value.model) && isVersion(value.policy);
}

function hasCommon(value: Record<string, unknown>) {
  return isUuid(value.itemId) && isUuid(value.sessionId) && value.schemaVersion === LOCAL_ITEM_SCHEMA
    && isVersions(value.versions) && isTime(value.captureTime);
}

function fail(message: string): never {
  throw new Error(message);
}

/** Strict validation before anything is queued or sent; no raw frames or measurements leave the device. */
export function parseLocalItem(value: unknown): LocalItem {
  if (!isRecord(value) || !hasCommon(value)) fail('Invalid local item envelope');
  if (value.kind === 'observationInterval') {
    if (Object.keys(value).length !== 11 || !isBound(value.startMs) || !isBound(value.endMs)
      || value.startMs >= value.endMs
      || !['usable', 'observationLoss', 'deliberatePause'].includes(value.status as string)
      || (value.reason !== null && (typeof value.reason !== 'string' || value.reason.length > 200))
      || !Array.isArray(value.observableBehaviors) || value.observableBehaviors.length > BEHAVIOR_CODES.length
      || !value.observableBehaviors.every(isBehavior)
      || new Set(value.observableBehaviors).size !== value.observableBehaviors.length) fail('Invalid observation interval');
    return value as unknown as ObservationInterval;
  }
  if (value.kind === 'measurement') {
    if (Object.keys(value).length !== 8 || !isVersion(value.seriesVersion) || !Array.isArray(value.samples)
      || value.samples.length > 600) fail('Invalid measurement');
    let previous = -1;
    for (const sample of value.samples) {
      if (!isRecord(sample) || Object.keys(sample).length !== 4 || !isBound(sample.atMs)
        || sample.atMs <= previous || !CODE.test(String(sample.code))
        || typeof sample.value !== 'number' || !Number.isFinite(sample.value) || sample.value < 0
        || !CODE.test(String(sample.unit))) fail('Invalid measurement sample');
      previous = sample.atMs;
    }
    return value as unknown as Measurement;
  }
  if (value.kind === 'detection') {
    if (Object.keys(value).length !== 11 || !isBehavior(value.behavior) || !isBound(value.startMs)
      || !isBound(value.endMs) || value.startMs >= value.endMs
      || typeof value.confidence !== 'number' || !Number.isFinite(value.confidence)
      || value.confidence < 0 || value.confidence > 1
      || !Array.isArray(value.measurementRefs) || value.measurementRefs.length > 20
      || !value.measurementRefs.every(isUuid)) fail('Invalid detection');
    return value as unknown as Detection;
  }
  return fail('Unknown local item kind');
}

type ItemBase = {
  sessionId: string;
  versions: Versions;
};

export function makeObservationInterval(base: ItemBase, startMs: number, endMs: number,
  status: IntervalStatus, observableBehaviors: BehaviorCode[], reason: string | null = null): ObservationInterval {
  return parseLocalItem({
    itemId: crypto.randomUUID(), sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'observationInterval',
    startMs, endMs, status, reason, observableBehaviors,
  }) as ObservationInterval;
}

export function makeMeasurement(base: ItemBase, seriesVersion: string,
  samples: MeasurementSample[]): Measurement {
  return parseLocalItem({
    itemId: crypto.randomUUID(), sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'measurement',
    seriesVersion, samples,
  }) as Measurement;
}

export function makeDetection(base: ItemBase, behavior: BehaviorCode, startMs: number,
  endMs: number, confidence: number, measurementRefs: string[] = []): Detection {
  return parseLocalItem({
    itemId: crypto.randomUUID(), sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'detection',
    behavior, startMs, endMs, confidence, measurementRefs,
  }) as Detection;
}
