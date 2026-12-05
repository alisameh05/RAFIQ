import { expect, test } from '@playwright/test';
import {
  createWarningPolicy, LIVE_OBSERVATION_TIMING, type PolicyEvent, SYNTHETIC_POLICY,
} from '../app/account/warning-policy';
import { deriveCues, type FrameResult, type SyntheticCues } from '../app/account/vision-frame';
import { createEmergencyFixture } from '../app/account/emergency-fixture';

function frame(atMs: number, positives: Partial<SyntheticCues> = {}, feedUsable = true): FrameResult {
  return {
    frameId: atMs,
    capturedAtMs: atMs,
    generation: 0,
    cues: deriveCues({
      feedUsable,
      eyeCuesUsable: true, faceCuesUsable: true, handCuesUsable: true, objectCuesUsable: true,
      ...positives,
    }),
  };
}

function ticks(from: number, to: number, positives: Partial<SyntheticCues>) {
  return Array.from({ length: (to - from) / 100 + 1 }, (_, index) => frame(from + index * 100, positives));
}

test('MON-04 applies exact dwell and stronger thresholds at synthetic times', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (const item of ticks(100, 5000, { eyeClosure: true })) events.push(...policy.ingest(item));
  expect(events.find((event) => event.type === 'warning')?.atMs).toBe(
    SYNTHETIC_POLICY.drowsiness.dwellMs,
  );
  expect(events.find((event) => event.type === 'escalation')?.atMs).toBe(
    SYNTHETIC_POLICY.drowsiness.strongMs,
  );
});

test('MON-04 gives missing live frames no dwell credit and preserves class confidence', () => {
  const policy = createWarningPolicy(undefined, LIVE_OBSERVATION_TIMING);
  function observed(atMs: number) {
    const result = frame(atMs, { eyeClosure: true, confidence: 0.95 });
    result.cues.confidenceByBehavior = { drowsiness: 0.63 };
    return policy.ingest(result);
  }
  for (let atMs = 0; atMs <= 1_900; atMs += 100) expect(observed(atMs)).toEqual([]);
  expect(observed(2_100)).toEqual([]);
  const warning = observed(2_200).find((event) => event.type === 'warning');
  expect(warning?.detection).toMatchObject({ startMs: 0, endMs: 2_200, confidence: 0.63 });
});

test('MON-04 closes a live detection when the blind gap exceeds its tolerance', () => {
  const policy = createWarningPolicy(undefined, LIVE_OBSERVATION_TIMING);
  const first = ticks(0, 2_000, { eyeClosure: true }).flatMap((item) => policy.ingest(item));
  const initialWarning = first.find((event) => event.type === 'warning');
  const afterGap = policy.ingest(frame(2_300, { eyeClosure: true }));
  expect(afterGap.find((event) => event.type === 'detection')?.detection)
    .toMatchObject({ id: initialWarning?.detection?.id, endMs: 2_000 });
  expect(policy.snapshot().activeIncident).toBeNull();
  const next = ticks(2_400, 4_300, { eyeClosure: true }).flatMap((item) => policy.ingest(item));
  const nextWarning = next.find((event) => event.type === 'warning');
  expect(nextWarning?.atMs).toBe(4_300);
  expect(nextWarning?.detection?.id).not.toBe(initialWarning?.detection?.id);
});

test('MON-04 fixture countdown survives acknowledgment and stops on loss or revocation', () => {
  const policy = createWarningPolicy();
  const emergency = createEmergencyFixture();
  for (let time = 0; time <= 10_000; time += 100) {
    policy.ingest(frame(time, { eyeClosure: true }));
    emergency.observe(time, true);
  }
  const incident = policy.snapshot().activeIncident;
  expect(incident).not.toBeNull();
  expect(emergency.snapshot(10_000)).toEqual({ state: 'countdown', deadlineMs: 25_000 });
  policy.acknowledge(incident!.id, 10_100);
  expect(emergency.observe(10_100, true)).toEqual({ state: 'countdown', deadlineMs: 25_000 });
  policy.forceObservationLoss(10_200);
  expect(emergency.clear()).toEqual({ state: 'cleared', deadlineMs: null });
  for (let time = 15_000; time <= 25_000; time += 100) emergency.observe(time, true);
  expect(emergency.snapshot(25_000)).toEqual({ state: 'countdown', deadlineMs: 40_000 });
  expect(emergency.revoke()).toEqual({ state: 'revoked', deadlineMs: null });
  expect(emergency.observe(35_000, true)).toEqual({ state: 'revoked', deadlineMs: null });
});

test('MON-04 fixture cancellation evaluates the deadline even when the screen has not ticked', () => {
  const before = createEmergencyFixture();
  const after = createEmergencyFixture();
  for (let time = 0; time <= 9_900; time += 100) {
    before.observe(time, true);
    after.observe(time, true);
  }
  expect(before.observe(9_999, true)).toEqual({ state: 'waiting', deadlineMs: null });
  expect(before.observe(10_000, true)).toEqual({ state: 'countdown', deadlineMs: 25_000 });
  after.observe(10_000, true);
  expect(before.cancel(24_999).state).toBe('canceled');
  expect(after.cancel(25_000).state).toBe('completed');
});

test('MON-04 tolerates short gaps but clears longer gaps', () => {
  const tolerated = createWarningPolicy();
  const toleratedEvents: PolicyEvent[] = [];
  for (const item of ticks(100, 1900, { eyeClosure: true })) toleratedEvents.push(...tolerated.ingest(item));
  for (const item of ticks(2000, 2100, {})) toleratedEvents.push(...tolerated.ingest(item));
  toleratedEvents.push(...tolerated.ingest(frame(2200, { eyeClosure: true })));
  expect(toleratedEvents.find((event) => event.type === 'warning')?.atMs).toBe(2200);

  const reset = createWarningPolicy();
  const resetEvents: PolicyEvent[] = [];
  for (const item of ticks(100, 1900, { eyeClosure: true })) resetEvents.push(...reset.ingest(item));
  for (const item of ticks(2000, 2500, {})) resetEvents.push(...reset.ingest(item));
  resetEvents.push(...reset.ingest(frame(2600, { eyeClosure: true })));
  expect(resetEvents.some((event) => event.type === 'warning')).toBe(false);
  expect(reset.snapshot().classes.find((entry) => entry.behavior === 'drowsiness')?.dwellMs).toBe(100);
});

test('MON-04 closes an incident after sustained observed recovery', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (const item of ticks(100, 2000, { eyeClosure: true })) events.push(...policy.ingest(item));
  for (const item of ticks(2100, 4000, {})) events.push(...policy.ingest(item));
  expect(events.find((event) => event.type === 'warning')?.atMs).toBe(2000);
  expect(events.find((event) => event.type === 'recovery')?.atMs).toBe(4000);
  expect(policy.snapshot().activeIncident).toBeNull();
});

test('MON-04 honors acknowledgment cooldown and recurrence', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (const item of ticks(100, 2000, { eyeClosure: true })) events.push(...policy.ingest(item));
  const incidentId = policy.snapshot().activeIncident!.id;
  events.push(...policy.acknowledge(incidentId, 2000));
  for (const item of ticks(2100, 11900, { eyeClosure: true })) events.push(...policy.ingest(item));
  expect(events.some((event) => event.type === 'repeat')).toBe(false);
  for (const item of ticks(12000, 13000, { eyeClosure: true })) events.push(...policy.ingest(item));
  expect(events.find((event) => event.type === 'repeat')?.atMs).toBe(12000);
});

test('MON-04 whole-feed loss replaces warnings and blocks resumption until manual resume', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (const item of ticks(100, 2000, { eyeClosure: true })) events.push(...policy.ingest(item));
  expect(policy.snapshot().emergencyQualified).toBe(true);
  events.push(...policy.ingest(frame(2100, {}, false)));
  expect(events.some((event) => event.type === 'loss')).toBe(true);
  expect(events.some((event) => event.type === 'pause')).toBe(true);
  expect(policy.snapshot().emergencyQualified).toBe(false);
  expect(policy.snapshot().activeIncident).toBeNull();

  const restored = policy.ingest(frame(2200));
  expect(restored.map((event) => event.type)).toContain('viewRestored');
  expect(policy.snapshot().paused).toBe(true);
  expect(policy.resume(2300).map((event) => event.type)).toContain('resume');
  expect(policy.snapshot().classes.every((entry) => entry.dwellMs === 0)).toBe(true);
});

test('MON-04 groups overlapping classes into one combined incident', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (let atMs = 100; atMs <= 3000; atMs += 100) {
    const positives = atMs <= 2000
      ? { eyeClosure: true, offTaskGaze: true }
      : { offTaskGaze: true };
    events.push(...policy.ingest(frame(atMs, positives)));
  }
  const warnings = events.filter((event) => event.type === 'warning');
  expect(warnings).toHaveLength(2);
  expect(new Set(warnings.map((event) => event.incidentId)).size).toBe(1);
  expect(warnings[1].behaviors).toEqual(['drowsiness', 'distraction']);
  expect(policy.snapshot().activeIncident?.behaviors).toEqual(['drowsiness', 'distraction']);
});

test('MON-04 deliberate pauses reset the timeline and require a fresh dwell', () => {
  const policy = createWarningPolicy();
  policy.ingest(frame(100, { eyeClosure: true }));
  policy.pause('deliberate', 200);
  expect(policy.snapshot().paused).toBe(true);
  expect(policy.snapshot().classes.every((entry) => entry.dwellMs === 0)).toBe(true);
  policy.resume(300);
  const events: PolicyEvent[] = [];
  for (const item of ticks(400, 2200, { eyeClosure: true })) events.push(...policy.ingest(item));
  expect(events.find((event) => event.type === 'warning')?.atMs).toBe(2200);
});

test('MON-04 escalation stays in the warning incident during continuous observation', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (const item of ticks(100, 5300, { eyeClosure: true })) events.push(...policy.ingest(item));
  const warning = events.find((event) => event.type === 'warning');
  const escalation = events.find((event) => event.type === 'escalation');
  expect(warning).toBeDefined();
  expect(escalation?.incidentId).toBe(warning?.incidentId);
  expect(events.some((event) => event.type === 'incidentClosed')).toBe(false);
});

test('MON-04 real camera loss pauses monitoring until the camera is restored and resumed', () => {
  const policy = createWarningPolicy();
  const events: PolicyEvent[] = [];
  for (const item of ticks(100, 2000, { eyeClosure: true })) events.push(...policy.ingest(item));
  events.push(...policy.forceObservationLoss(2100));
  expect(events.filter((event) => event.type === 'loss')).toHaveLength(1);
  expect(policy.snapshot().emergencyQualified).toBe(false);
  expect(policy.snapshot().activeIncident).toBeNull();
  expect(policy.snapshot().viewUsable).toBe(false);
  expect(policy.resume(2200)).toEqual([]);
  expect(policy.restoreObservation(2300).map((event) => event.type)).toContain('viewRestored');
  expect(policy.resume(2400).map((event) => event.type)).toContain('resume');
});
