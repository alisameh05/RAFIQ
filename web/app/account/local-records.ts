import type { Versions } from './session-contract';
import type { HeadPoseLabel } from './vision-cues';
import { BEHAVIOR_CODES, type BehaviorCode } from './vision-frame';

export const LOCAL_ITEM_SCHEMA = 'local-item-1';

export type IntervalStatus = 'usable' | 'observationLoss' | 'deliberatePause';
export type DatasetBehaviorLabel = 'Normal' | 'Drowsy' | 'Distracted' | 'Using Phone' | 'Eating' | 'Drinking';
export type DatasetAlertState = 'ON' | 'OFF';
export type DatasetHeadPose = HeadPoseLabel;

export const DATASET_BEHAVIOR_LABELS: readonly DatasetBehaviorLabel[] = [
  'Normal', 'Drowsy', 'Distracted', 'Using Phone', 'Eating', 'Drinking',
];
export const DATASET_HEAD_POSES: readonly DatasetHeadPose[] = ['Forward', 'Down/Side', 'Left', 'Right'];
export const DATASET_ALERTS: readonly DatasetAlertState[] = ['ON', 'OFF'];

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

export type Incident = Common & {
  kind: 'incident';
  startMs: number;
  endMs: number;
  detectionIds: string[];
};

export type Warning = Common & {
  kind: 'warning';
  incidentId: string;
  detectionIds: string[];
  level: 1 | 2;
  atMs: number;
};

export type WarningAcknowledgment = Common & {
  kind: 'warningAcknowledgment';
  warningId: string;
  atMs: number;
};

export type DatasetRecord = Common & {
  kind: 'datasetRecord';
  atMs: number;
  behavior: DatasetBehaviorLabel;
  ear: number | null;
  headPose: DatasetHeadPose | null;
  confidence: number;
  alert: DatasetAlertState;
};

export type LocalItem =
  | ObservationInterval | Measurement | Detection
  | Incident | Warning | WarningAcknowledgment | DatasetRecord;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-zA-Z0-9]{0,39}$/;
const VERSION = /^\S{1,64}$/;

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

function isUuidList(value: unknown, minimum: number, maximum: number): value is string[] {
  return Array.isArray(value) && value.length >= minimum && value.length <= maximum
    && value.every(isUuid) && new Set(value).size === value.length;
}

/** Durable end bound used by the encrypted queue for every item kind. */
export function endMsOf(item: LocalItem): number | null {
  if (item.kind === 'measurement') return null;
  return item.kind === 'warning' || item.kind === 'warningAcknowledgment' || item.kind === 'datasetRecord'
    ? item.atMs : item.endMs;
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
  if (value.kind === 'incident') {
    if (Object.keys(value).length !== 9 || !isBound(value.startMs) || !isBound(value.endMs)
      || value.startMs >= value.endMs || !isUuidList(value.detectionIds, 1, 60)) fail('Invalid incident');
    return value as unknown as Incident;
  }
  if (value.kind === 'warning') {
    if (Object.keys(value).length !== 10 || !isUuid(value.incidentId)
      || !isUuidList(value.detectionIds, 1, BEHAVIOR_CODES.length) || !isBound(value.atMs)
      || (value.level !== 1 && value.level !== 2)) fail('Invalid warning');
    return value as unknown as Warning;
  }
  if (value.kind === 'warningAcknowledgment') {
    if (Object.keys(value).length !== 8 || !isUuid(value.warningId)
      || !isBound(value.atMs)) fail('Invalid warning acknowledgment');
    return value as unknown as WarningAcknowledgment;
  }
  if (value.kind === 'datasetRecord') {
    if (Object.keys(value).length !== 12
      || !isBound(value.atMs)
      || typeof value.behavior !== 'string'
      || !(DATASET_BEHAVIOR_LABELS as readonly string[]).includes(value.behavior)
      || (value.ear !== null && (typeof value.ear !== 'number' || !Number.isFinite(value.ear)
        || value.ear < 0 || value.ear > 2))
      || (value.headPose !== null && (typeof value.headPose !== 'string'
        || !(DATASET_HEAD_POSES as readonly string[]).includes(value.headPose)))
      || typeof value.confidence !== 'number' || !Number.isFinite(value.confidence)
      || value.confidence < 0 || value.confidence > 1
      || typeof value.alert !== 'string'
      || !(DATASET_ALERTS as readonly string[]).includes(value.alert)) fail('Invalid dataset record');
    return value as unknown as DatasetRecord;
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
  endMs: number, confidence: number, measurementRefs: string[] = [], id: string = crypto.randomUUID()): Detection {
  return parseLocalItem({
    itemId: id, sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'detection',
    behavior, startMs, endMs, confidence, measurementRefs,
  }) as Detection;
}

export function makeIncident(base: ItemBase, startMs: number, endMs: number,
  detectionIds: string[], id: string = crypto.randomUUID()): Incident {
  return parseLocalItem({
    itemId: id, sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'incident',
    startMs, endMs, detectionIds,
  }) as Incident;
}

export function makeWarning(base: ItemBase, incidentId: string, detectionIds: string[],
  level: 1 | 2, atMs: number, id: string = crypto.randomUUID()): Warning {
  return parseLocalItem({
    itemId: id, sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'warning',
    incidentId, detectionIds, level, atMs,
  }) as Warning;
}

export function makeWarningAcknowledgment(base: ItemBase, warningId: string,
  atMs: number): WarningAcknowledgment {
  return parseLocalItem({
    itemId: crypto.randomUUID(), sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'warningAcknowledgment',
    warningId, atMs,
  }) as WarningAcknowledgment;
}

export function makeDatasetRecord(
  base: ItemBase,
  fields: {
    atMs: number;
    behavior: DatasetBehaviorLabel;
    ear: number | null;
    headPose: DatasetHeadPose | null;
    confidence: number;
    alert: DatasetAlertState;
  },
  id: string = crypto.randomUUID(),
): DatasetRecord {
  return parseLocalItem({
    itemId: id, sessionId: base.sessionId, schemaVersion: LOCAL_ITEM_SCHEMA,
    versions: base.versions, captureTime: new Date().toISOString(), kind: 'datasetRecord',
    ...fields,
  }) as DatasetRecord;
}
