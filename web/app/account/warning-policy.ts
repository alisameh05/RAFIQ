import { BEHAVIOR_CODES, type BehaviorCode, type FrameCues, type FrameResult } from './vision-frame';

export const POLICY_VERSION = 'synthetic-policy-1';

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

export type PolicyEvent = {
  type: 'warning' | 'escalation' | 'repeat' | 'recovery' | 'loss' | 'viewRestored'
    | 'pause' | 'resume' | 'acknowledged' | 'incidentClosed';
  atMs: number;
  incidentId?: string;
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
  activeIncident: { id: string; startMs: number; behaviors: BehaviorCode[] } | null;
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
  cooldownUntilMs: number | null;
  acknowledged: boolean;
};

function emptyRuntime(): Runtime {
  return {
    available: false, positive: false, onsetMs: null, dwellMs: 0, sincePositiveMs: 0,
    recoveryMs: 0, level: 0, incidentId: null, cooldownUntilMs: null, acknowledged: false,
  };
}

/**
 * Deterministic synthetic policy. It consumes only bounded cue results and
 * never infers behavior from frames, so it is not a detection or accuracy claim.
 */
export function createWarningPolicy(config: PolicyConfig = SYNTHETIC_POLICY) {
  const classes = new Map<BehaviorCode, Runtime>(BEHAVIOR_CODES.map((code) => [code, emptyRuntime()]));
  let paused = false;
  let pauseReason: PauseReason | null = null;
  let emergencyQualified = false;
  let viewUsable = false;
  let restoredPending = false;
  let observationBlocked = false;
  let lastFrameAtMs: number | null = null;
  let incidentCounter = 0;
  let activeIncident: { id: string; startMs: number; lastMs: number; behaviors: Set<BehaviorCode> } | null = null;

  function closeIncident(atMs: number, events: PolicyEvent[]) {
    if (!activeIncident) return;
    events.push({
      type: 'incidentClosed', atMs, incidentId: activeIncident.id,
      behaviors: [...activeIncident.behaviors],
    });
    activeIncident = null;
  }

  function clearAll(atMs: number, reason: PauseReason, events: PolicyEvent[]) {
    closeIncident(atMs, events);
    for (const code of BEHAVIOR_CODES) classes.set(code, emptyRuntime());
    emergencyQualified = false;
    pauseReason = reason;
  }

  function openOrJoinIncident(code: BehaviorCode, atMs: number): string {
    if (activeIncident && atMs - activeIncident.lastMs <= 1000) {
      activeIncident.lastMs = atMs;
      activeIncident.behaviors.add(code);
      return activeIncident.id;
    }
    closeIncident(atMs, []);
    const id = 'synthetic-incident-' + (++incidentCounter);
    activeIncident = { id, startMs: atMs, lastMs: atMs, behaviors: new Set([code]) };
    return id;
  }

  function step(now: number, stepMs: number): PolicyEvent[] {
    const events: PolicyEvent[] = [];
    const cues: FrameCues = lastCues;
    for (const code of BEHAVIOR_CODES) {
      const runtime = classes.get(code)!;
      const available = cues.availability[code] === true;
      const positive = available && cues.positive[code] === true;
      runtime.available = available;
      runtime.positive = positive;
      if (!available) {
        Object.assign(runtime, emptyRuntime());
        continue;
      }
      const settings = config[code];
      if (positive) {
        if (runtime.onsetMs === null || runtime.sincePositiveMs > settings.toleratedGapMs) {
          runtime.onsetMs = now;
          runtime.dwellMs = stepMs;
        } else {
          runtime.dwellMs += stepMs;
        }
        runtime.sincePositiveMs = 0;
        runtime.recoveryMs = 0;
        if (runtime.level > 0 && runtime.incidentId && activeIncident?.id === runtime.incidentId) {
          activeIncident.lastMs = now;
        }
        if (runtime.dwellMs >= settings.strongMs && runtime.level < 2) {
          runtime.level = 2;
          runtime.incidentId = openOrJoinIncident(code, now);
          events.push({
            type: 'escalation', atMs: now, incidentId: runtime.incidentId,
            behaviors: activeIncident ? [...activeIncident.behaviors] : [code], level: 2,
          });
        } else if (runtime.dwellMs >= settings.dwellMs && runtime.level === 0) {
          runtime.level = 1;
          runtime.incidentId = openOrJoinIncident(code, now);
          if (code === 'drowsiness') emergencyQualified = true;
          events.push({
            type: 'warning', atMs: now, incidentId: runtime.incidentId,
            behaviors: activeIncident ? [...activeIncident.behaviors] : [code], level: 1,
          });
        } else if (runtime.level > 0 && runtime.cooldownUntilMs !== null
          && now >= runtime.cooldownUntilMs && runtime.acknowledged) {
          runtime.cooldownUntilMs = null;
          runtime.acknowledged = false;
          events.push({
            type: 'repeat', atMs: now, incidentId: runtime.incidentId ?? undefined,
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
            runtime.level = 0;
            runtime.incidentId = null;
            runtime.cooldownUntilMs = null;
            runtime.acknowledged = false;
            events.push({ type: 'recovery', atMs: now, behaviors: [code] });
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
      const stepMs = lastFrameAtMs === null ? 100 : Math.min(250, frame.capturedAtMs - lastFrameAtMs);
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
      return step(frame.capturedAtMs, stepMs);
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
        events.push({ type: 'acknowledged', atMs, incidentId, behaviors: [code], level: runtime.level });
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
        } : null,
      };
    },
  };
}

export type WarningPolicy = ReturnType<typeof createWarningPolicy>;
