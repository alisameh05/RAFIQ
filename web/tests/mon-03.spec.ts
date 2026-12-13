import { expect, test } from '@playwright/test';
import {
  LOCAL_ITEM_SCHEMA, makeDatasetRecord, makeDetection, makeMeasurement, makeObservationInterval, parseLocalItem,
  type LocalItem,
} from '../app/account/local-records';
import { deriveCues, syntheticScenarioCues } from '../app/account/vision-frame';

const sessionId = crypto.randomUUID();
const versions = { catalog: 'synthetic-catalog-1', model: 'synthetic-model-1', policy: 'synthetic-policy-1' };
const base = { sessionId, versions };

test('MON-03 builds strictly versioned observation records', () => {
  const interval = makeObservationInterval(base, 0, 2000, 'usable', ['drowsiness']);
  expect(interval).toMatchObject({
    kind: 'observationInterval', schemaVersion: LOCAL_ITEM_SCHEMA,
    startMs: 0, endMs: 2000, status: 'usable', observableBehaviors: ['drowsiness'],
  });
  expect(parseLocalItem(JSON.parse(JSON.stringify(interval)))).toEqual(interval);

  const measurement = makeMeasurement(base, 'measurements-1', [
    { atMs: 0, code: 'eyeClosureRatio', value: 0.8, unit: 'ratio' },
    { atMs: 100, code: 'eyeClosureRatio', value: 0.9, unit: 'ratio' },
  ]);
  expect(measurement.samples).toHaveLength(2);

  const detection = makeDetection(base, 'drowsiness', 0, 2000, 0.8, [measurement.itemId]);
  expect(detection.measurementRefs).toEqual([measurement.itemId]);
});

test('MON-03 rejects malformed, out-of-order and unknown items', () => {
  const valid = makeObservationInterval(base, 0, 1000, 'observationLoss', [], 'poor light');
  expect(() => parseLocalItem({ ...valid, endMs: 0 })).toThrow(/Invalid observation interval/);
  expect(() => parseLocalItem({ ...valid, observableBehaviors: ['unsafe'] })).toThrow(/Invalid observation interval/);
  expect(() => parseLocalItem({ ...valid, captureTime: '2026-01-01' })).toThrow(/Invalid local item envelope/);
  expect(() => parseLocalItem({ ...valid, kind: 'frame' })).toThrow(/Unknown local item kind/);

  const measurement = makeMeasurement(base, 'measurements-1', [
    { atMs: 100, code: 'gazeRatio', value: 0.4, unit: 'ratio' },
  ]);
  expect(() => parseLocalItem({ ...measurement, samples: [...measurement.samples, measurement.samples[0]] }))
    .toThrow(/Invalid measurement sample/);

  const detection = makeDetection(base, 'phoneUse', 0, 1000, 0.8);
  expect(() => parseLocalItem({ ...detection, confidence: 1.1 })).toThrow(/Invalid detection/);
});

test('MON-03 injected scenarios preserve contrast and unavailability semantics', () => {
  const positive = (name: Parameters<typeof syntheticScenarioCues>[0]) =>
    deriveCues(syntheticScenarioCues(name)).positive;
  expect(positive('drowsiness').drowsiness).toBe(true);
  expect(positive('ordinaryBlink').drowsiness).toBe(false);
  expect(positive('phoneUse').phoneUse).toBe(true);
  expect(positive('unusedPhone').phoneUse).toBe(false);
  expect(positive('eating').eating).toBe(true);
  expect(positive('drinking').drinking).toBe(true);
  expect(positive('emptyHand').eating).toBe(false);
  expect(positive('emptyHand').drinking).toBe(false);

  const occlusion = deriveCues(syntheticScenarioCues('obstruction'));
  expect(occlusion.availability.drowsiness).toBe(false);
  expect(occlusion.positive.drowsiness).toBe(false);
  expect(occlusion.availability.phoneUse).toBe(false);
  expect(deriveCues(syntheticScenarioCues('loss')).feedUsable).toBe(false);
});

test('MON-03 records never carry frames, landmarks or raw detector outputs', () => {
  const items: LocalItem[] = [
    makeObservationInterval(base, 0, 1000, 'usable', ['distraction']),
    makeMeasurement(base, 'measurements-1', []),
    makeDetection(base, 'distraction', 0, 1000, 0.7),
  ];
  const encoded = JSON.stringify(items).toLowerCase();
  expect(encoded).not.toContain('frame');
  expect(encoded).not.toContain('landmark');
  expect(encoded).not.toContain('image');
});

test('MON-03 builds and validates structured datasetRecord items with EAR, Head_Pose, and Alert', () => {
  const normal = makeDatasetRecord(base, {
    atMs: 500,
    behavior: 'Normal',
    ear: 0.312,
    headPose: 'Forward',
    confidence: 0.92,
    alert: 'OFF',
  });
  expect(normal).toMatchObject({
    kind: 'datasetRecord',
    schemaVersion: LOCAL_ITEM_SCHEMA,
    atMs: 500,
    behavior: 'Normal',
    ear: 0.312,
    headPose: 'Forward',
    confidence: 0.92,
    alert: 'OFF',
  });
  expect(parseLocalItem(JSON.parse(JSON.stringify(normal)))).toEqual(normal);

  const drowsy = makeDatasetRecord(base, {
    atMs: 2500,
    behavior: 'Drowsy',
    ear: null,
    headPose: null,
    confidence: 0.85,
    alert: 'ON',
  });
  expect(parseLocalItem(JSON.parse(JSON.stringify(drowsy)))).toEqual(drowsy);

  expect(() => parseLocalItem({ ...normal, behavior: 'Unknown' })).toThrow(/Invalid dataset record/);
  expect(() => parseLocalItem({ ...normal, ear: -0.05 })).toThrow(/Invalid dataset record/);
  expect(() => parseLocalItem({ ...normal, headPose: 'Back' })).toThrow(/Invalid dataset record/);
  expect(() => parseLocalItem({ ...normal, confidence: 1.2 })).toThrow(/Invalid dataset record/);
  expect(() => parseLocalItem({ ...normal, alert: 'YES' })).toThrow(/Invalid dataset record/);
});
