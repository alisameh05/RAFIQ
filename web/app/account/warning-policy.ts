import { BEHAVIOR_CODES, type BehaviorCode, type FrameCues, type FrameResult } from './vision-frame';

export const POLICY_VERSION = 'synthetic-policy-1';
export const LIVE_OBSERVATION_TIMING = { firstFrameCreditMs: 0, maxContinuousGapMs: 160 };
const fixtureObservationTiming = { firstFrameCreditMs: 100, maxContinuousGapMs: Infinity };

export type PolicyConfig = Record<BehaviorCode, {
  dwellMs: number;
  strongMs: number;
  toleratedGapMs: number;
  recoveryMs: number;
  cooldownMs: number;
}>;

export const SYNTHETIC_POLICY: PolicyConfig = {
  drowsiness: { dwellMs: 2000, strongMs: 5000, toleratedGapMs: 250, recoveryMs: 2000, cooldownMs: 10000 },
  distraction: { dwellMs: 3000, strongMs: 6000, toleratedGapMs: 500, recoveryMs: 2000, cooldownMs: 15000 },
  phoneUse: { dwellMs: 2000, strongMs: 5000, toleratedGapMs: 500, recoveryMs: 2000, cooldownMs: 15000 },
  eating: { dwellMs: 2000, strongMs: 6000, toleratedGapMs: 500, recoveryMs: 2000, cooldownMs: 20000 },
  drinking: { dwellMs: 2000, strongMs: 6000, toleratedGapMs: 500, recoveryMs: 2000, cooldownMs: 20000 },
};

export type PauseReason = 'deliberate' | 'observationLoss';

/** A durable behavioural span with its original label, bounds and confidence. */
export type PolicyDetection = {
  id: string;
  behavior: BehaviorCode;
  startMs: number;
  endMs: number;
  confidence: number;
};

export type PolicyEvent = {
  type: 'warning' | 'escalation' | 'repeat' | 'recovery' | 'loss' | 'viewRestored'
    | 'pause' | 'resume' | 'acknowledged' | 'incidentClosed' | 'detection';
  atMs: number;
  incidentId?: string;
  incidentStartMs?: number;
  warningId?: string;
  detection?: PolicyDetection;
  detections?: PolicyDetection[];
  detectionIds?: string[];
  behaviors: BehaviorCode[];
  level?: 1 | 2;
  reason?: PauseReason;
};

export type ClassSnapshot = {
  behavior: BehaviorCode;
  available: boolean;
  positive: boolean;
  dwellMs: number;
  level: 0 | 1 | 2;
  incidentId: string | null;
};

export type PolicySnapshot = {
  paused: boolean;
  pauseReason: PauseReason | null;
  emergencyQualified: boolean;
  viewUsable: boolean;
  classes: ClassSnapshot[];
  activeIncident: {
    id: string; startMs: number; behaviors: BehaviorCode[];
    warningId: string | null; detectionIds: string[];
  } | null;
};

type Runtime = {
  available: boolean;
  positive: boolean;
  onsetMs: number | null;
  dwellMs: number;
  sincePositiveMs: number;
  recoveryMs: number;
  level: 0 | 1 | 2;
  incidentId: string | null;
  warningId: string | null;
  cooldownUntilMs: number | null;
  acknowledged: boolean;
  detectionId: string | null;
  detectionStartMs: number;
  detectionConfidence: number;
  lastPositiveMs: number;
};

function emptyRuntime(): Runtime {
  return {
    available: false, positive: false, onsetMs: null, dwellMs: 0, sincePositiveMs: 0,
    recoveryMs: 0, level: 0, incidentId: null, warningId: null, cooldownUntilMs: null,
    acknowledged: false, detectionId: null, detectionStartMs: 0, detectionConfidence: 0,
    lastPositiveMs: 0,
  };
}

let identifierCounter = 0;

function identifier() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Deterministic RFC 4122-shaped fallback for environments without Web Crypto.
  identifierCounter += 1;
  const hex = (value: number, length: number) =>
    value.toString(16).padStart(length, '0').slice(-length);
  return `${hex(identifierCounter, 8)}-${hex(identifierCounter, 4)}-4${hex(identifierCounter, 3)}`
    + `-8${hex(identifierCounter, 3)}-${hex(Date.now(), 12)}`;
}

/**
 * Deterministic synthetic policy. It consumes only bounded cue results and
 * never infers behavior from frames, so it is not a detection or accuracy claim.
 */
export function createWarningPolicy(config: PolicyConfig = SYNTHETIC_POLICY, timing = fixtureObservationTiming) {
  const classes = new Map<BehaviorCode, Runtime>(BEHAVIOR_CODES.map((code) => [code, emptyRuntime()]));
  let paused = false;
  let pauseReason: PauseReason | null = null;
  let emergencyQualified = false;
  let viewUsable = false;
  let restoredPending = false;
  let observationBlocked = false;
  let lastFrameAtMs: number | null = null;
  let activeIncident: {
    id: string; startMs: number; lastMs: number;
    behaviors: Set<BehaviorCode>; detectionIds: Set<string>; warningId: string | null;
  } | null = null;

  function openDetection(code: BehaviorCode, runtime: Runtime, startMs: number) {
    runtime.detectionId = identifier();
    runtime.detectionStartMs = startMs;
    runtime.detectionConfidence = 0;
    runtime.lastPositiveMs = startMs;
    return runtime.detectionId;
  }

  /** Finalizes the detection span at the last positive observation, never at a recovery or pause instant. */
  function closeDetection(code: BehaviorCode, runtime: Runtime, events: PolicyEvent[]) {
    if (!runtime.detectionId) return;
    const startMs = Math.max(0, Math.round(runtime.detectionStartMs));
    const endMs = Math.max(startMs + 1, Math.round(runtime.lastPositiveMs));
    const detection: PolicyDetection = {
      id: runtime.detectionId, behavior: code, startMs, endMs,
      confidence: Math.max(0, Math.min(1, runtime.detectionConfidence)),
    };
    runtime.detectionId = null;
    events.push({
      type: 'detection', atMs: endMs, incidentId: runtime.incidentId ?? undefined,
      detection, detectionIds: [detection.id], behaviors: [code],
    });
  }

  function closeIncident(atMs: number, events: PolicyEvent[]) {
    if (!activeIncident) return;
    events.push({
      type: 'incidentClosed', atMs, incidentId: activeIncident.id,
      incidentStartMs: activeIncident.startMs, behaviors: [...activeIncident.behaviors],
      detectionIds: [...activeIncident.detectionIds],
    });
    activeIncident = null;
  }

  function closeClass(code: BehaviorCode, runtime: Runtime, atMs: number, events: PolicyEvent[]) {
    closeDetection(code, runtime, events);
    runtime.level = 0;
    runtime.incidentId = null;
    runtime.warningId = null;
    runtime.cooldownUntilMs = null;
    runtime.acknowledged = false;
    runtime.dwellMs = 0;
    runtime.onsetMs = null;
    if (![...classes.values()].some((value) => value.level > 0)) closeIncident(atMs, events);
  }

  function clearAll(atMs: number, reason: PauseReason, events: PolicyEvent[]) {
    for (const code of BEHAVIOR_CODES) {
      const runtime = classes.get(code)!;
      closeDetection(code, runtime, events);
      Object.assign(runtime, emptyRuntime());
    }
    closeIncident(atMs, events);
    emergencyQualified = false;
    pauseReason = reason;
  }

  function openOrJoinIncident(code: BehaviorCode, atMs: number, detectionId: string, events: PolicyEvent[]): string {
    if (activeIncident && atMs - activeIncident.lastMs <= 1000) {
      activeIncident.lastMs = atMs;
      activeIncident.behaviors.add(code);
      activeIncident.detectionIds.add(detectionId);
      return activeIncident.id;
    }
    closeIncident(atMs, events);
    const id = identifier();
    activeIncident = {
      id, startMs: atMs, lastMs: atMs, behaviors: new Set([code]),
      detectionIds: new Set([detectionId]), warningId: null,
    };
    return id;
  }

  function incidentIds(): string[] {
    return activeIncident ? [...activeIncident.detectionIds] : [];
  }

  function step(now: number, stepMs: number, missingMs: number): PolicyEvent[] {
    const events: PolicyEvent[] = [];
    const cues: FrameCues = lastCues;
    for (const code of BEHAVIOR_CODES) {
      const runtime = classes.get(code)!;
      const available = cues.availability[code] === true;
      const positive = available && cues.positive[code] === true;
      const confidence = cues.confidenceByBehavior?.[code] ?? cues.confidence;
      runtime.available = available;
      runtime.positive = positive;
      if (!available) {
        if (runtime.level > 0) closeClass(code, runtime, now, events);
        Object.assign(runtime, emptyRuntime());
        continue;
      }
      const settings = config[code];
      if (missingMs) {
        runtime.sincePositiveMs += missingMs;
        runtime.recoveryMs = 0;
        if (runtime.level > 0 && runtime.sincePositiveMs > settings.toleratedGapMs) {
          closeClass(code, runtime, now, events);
        }
      }
      if (positive) {
        if (runtime.onsetMs === null || runtime.sincePositiveMs > settings.toleratedGapMs) {
          runtime.onsetMs = now;
          runtime.dwellMs = stepMs;
        } else {
          runtime.dwellMs += stepMs;
        }
        runtime.sincePositiveMs = 0;
        runtime.recoveryMs = 0;
        runtime.lastPositiveMs = now;
        if (runtime.detectionId) {
          runtime.detectionConfidence = Math.max(runtime.detectionConfidence, confidence);
        }
        if (runtime.level > 0 && runtime.incidentId && activeIncident?.id === runtime.incidentId) {
          activeIncident.lastMs = now;
        }
        if (runtime.level === 0 && runtime.dwellMs >= settings.dwellMs) {
          runtime.level = 1;
          const detectionId = openDetection(code, runtime, runtime.onsetMs ?? now);
          runtime.detectionConfidence = confidence;
          runtime.lastPositiveMs = now;
          runtime.incidentId = openOrJoinIncident(code, now, detectionId, events);
          runtime.warningId = identifier();
          if (activeIncident) activeIncident.warningId = runtime.warningId;
          if (code === 'drowsiness') emergencyQualified = true;
          events.push({
            type: 'warning', atMs: now, incidentId: runtime.incidentId,
            incidentStartMs: activeIncident?.startMs, warningId: runtime.warningId,
            detection: runtime.detectionId ? {
              id: runtime.detectionId, behavior: code, startMs: runtime.detectionStartMs,
              endMs: runtime.lastPositiveMs, confidence: runtime.detectionConfidence,
            } : undefined,
            detectionIds: incidentIds(),
            behaviors: activeIncident ? [...activeIncident.behaviors] : [code], level: 1,
          });
        } else if (runtime.level === 1 && runtime.dwellMs >= settings.strongMs) {
          runtime.level = 2;
          runtime.warningId = identifier();
          if (activeIncident) activeIncident.warningId = runtime.warningId;
          events.push({
            type: 'escalation', atMs: now, incidentId: runtime.incidentId ?? undefined,
            incidentStartMs: activeIncident?.startMs, warningId: runtime.warningId,
            detection: runtime.detectionId ? {
              id: runtime.detectionId, behavior: code, startMs: runtime.detectionStartMs,
              endMs: runtime.lastPositiveMs, confidence: runtime.detectionConfidence,
            } : undefined,
            detectionIds: incidentIds(),
            behaviors: activeIncident ? [...activeIncident.behaviors] : [code], level: 2,
          });
        } else if (runtime.level > 0 && runtime.cooldownUntilMs !== null
          && now >= runtime.cooldownUntilMs && runtime.acknowledged) {
          runtime.cooldownUntilMs = null;
          runtime.acknowledged = false;
          runtime.warningId = identifier();
          if (activeIncident) activeIncident.warningId = runtime.warningId;
          events.push({
            type: 'repeat', atMs: now, incidentId: runtime.incidentId ?? undefined,
            incidentStartMs: activeIncident?.startMs, warningId: runtime.warningId,
            detectionIds: incidentIds(),
            behaviors: activeIncident ? [...activeIncident.behaviors] : [code], level: runtime.level as 1 | 2,
          });
        }
      } else {
        runtime.sincePositiveMs += stepMs;
        if (runtime.sincePositiveMs > settings.toleratedGapMs) {
          runtime.onsetMs = null;
          runtime.dwellMs = 0;
        }
        if (runtime.level > 0) {
          runtime.recoveryMs += stepMs;
          if (runtime.recoveryMs >= settings.recoveryMs) {
            const closed = runtime.detectionId ? [runtime.detectionId] : [];
            const incidentId = runtime.incidentId;
            closeDetection(code, runtime, events);
            runtime.level = 0;
            runtime.incidentId = null;
            runtime.warningId = null;
            runtime.cooldownUntilMs = null;
            runtime.acknowledged = false;
            events.push({
              type: 'recovery', atMs: now, incidentId: incidentId ?? undefined,
              detectionIds: closed, behaviors: [code],
            });
            if (![...classes.values()].some((value) => value.level > 0)) closeIncident(now, events);
          }
        }
      }
    }
    return events;
  }

  let lastCues: FrameCues = {
    feedUsable: false,
    availability: Object.fromEntries(BEHAVIOR_CODES.map((code) => [code, false])) as Record<BehaviorCode, boolean>,
    positive: {},
    confidence: 0,
  };

  return {
    ingest(frame: FrameResult): PolicyEvent[] {
      if (lastFrameAtMs !== null && frame.capturedAtMs <= lastFrameAtMs) return [];
      const delta = lastFrameAtMs === null ? timing.firstFrameCreditMs : frame.capturedAtMs - lastFrameAtMs;
      const missingMs = delta > timing.maxContinuousGapMs ? delta : 0;
      const stepMs = missingMs ? 0 : Math.min(250, delta);
      lastFrameAtMs = frame.capturedAtMs;
      lastCues = frame.cues;
      viewUsable = frame.cues.feedUsable;
      const events: PolicyEvent[] = [];
      if (!viewUsable) {
        if (!paused || pauseReason !== 'observationLoss') {
          paused = true;
          clearAll(frame.capturedAtMs, 'observationLoss', events);
          events.push({ type: 'loss', atMs: frame.capturedAtMs, behaviors: [], reason: 'observationLoss' });
          events.push({ type: 'pause', atMs: frame.capturedAtMs, behaviors: [], reason: 'observationLoss' });
        }
        restoredPending = true;
        return events;
      }
      if (paused) {
        if (restoredPending) {
          restoredPending = false;
          events.push({ type: 'viewRestored', atMs: frame.capturedAtMs, behaviors: [] });
        }
        return events;
      }
      return step(frame.capturedAtMs, stepMs, missingMs);
    },
    /** Real camera or feed loss is observation loss even when no synthetic cue reported it. */
    forceObservationLoss(atMs: number): PolicyEvent[] {
      const events: PolicyEvent[] = [];
      observationBlocked = true;
      viewUsable = false;
      if (!paused || pauseReason !== 'observationLoss') {
        paused = true;
        clearAll(atMs, 'observationLoss', events);
        events.push({ type: 'loss', atMs, behaviors: [], reason: 'observationLoss' });
        events.push({ type: 'pause', atMs, behaviors: [], reason: 'observationLoss' });
      }
      restoredPending = true;
      return events;
    },
    /** The real camera is usable again; manual resume is now allowed. */
    restoreObservation(atMs: number): PolicyEvent[] {
      if (!observationBlocked) return [];
      observationBlocked = false;
      restoredPending = false;
      viewUsable = true;
      return paused && pauseReason === 'observationLoss'
        ? [{ type: 'viewRestored', atMs, behaviors: [] }] : [];
    },
    acknowledge(incidentId: string, atMs: number): PolicyEvent[] {
      const events: PolicyEvent[] = [];
      for (const code of BEHAVIOR_CODES) {
        const runtime = classes.get(code)!;
        if (runtime.incidentId !== incidentId || runtime.level === 0) continue;
        runtime.cooldownUntilMs = atMs + config[code].cooldownMs;
        runtime.acknowledged = true;
        events.push({
          type: 'acknowledged', atMs, incidentId, warningId: runtime.warningId ?? undefined,
          behaviors: [code], level: runtime.level,
        });
      }
      return events;
    },
    pause(reason: PauseReason, atMs: number): PolicyEvent[] {
      const events: PolicyEvent[] = [];
      if (paused) return events;
      paused = true;
      pauseReason = reason;
      clearAll(atMs, reason, events);
      events.push({ type: 'pause', atMs, behaviors: [], reason });
      return events;
    },
    resume(atMs: number): PolicyEvent[] {
      if (!paused || !viewUsable || observationBlocked) return [];
      paused = false;
      pauseReason = null;
      restoredPending = false;
      for (const runtime of classes.values()) Object.assign(runtime, emptyRuntime());
      emergencyQualified = false;
      return [{ type: 'resume', atMs, behaviors: [] }];
    },
    /** Closes any live detection and incident at the session end marker so both are durable. */
    finalize(atMs: number): PolicyEvent[] {
      const events: PolicyEvent[] = [];
      for (const code of BEHAVIOR_CODES) {
        const runtime = classes.get(code)!;
        if (runtime.detectionId) closeDetection(code, runtime, events);
        Object.assign(runtime, emptyRuntime());
      }
      closeIncident(atMs, events);
      emergencyQualified = false;
      return events;
    },
    snapshot(): PolicySnapshot {
      return {
        paused, pauseReason, emergencyQualified, viewUsable: viewUsable && !observationBlocked,
        classes: BEHAVIOR_CODES.map((behavior) => {
          const runtime = classes.get(behavior)!;
          return {
            behavior, available: runtime.available, positive: runtime.positive,
            dwellMs: runtime.dwellMs, level: runtime.level, incidentId: runtime.incidentId,
          };
        }),
        activeIncident: activeIncident ? {
          id: activeIncident.id, startMs: activeIncident.startMs, behaviors: [...activeIncident.behaviors],
          warningId: activeIncident.warningId, detectionIds: [...activeIncident.detectionIds],
        } : null,
      };
    },
  };
}

export type WarningPolicy = ReturnType<typeof createWarningPolicy>;
