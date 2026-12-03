import { BEHAVIOR_CODES, type BehaviorCode, type FrameCues } from '../../account/vision-frame';
import type { PolicyEvent, PolicySnapshot } from '../../account/warning-policy';

export const samplePeriodMs = 100;

type SampleState = 'usable' | 'observationLoss' | 'deliberatePause';
type Label = 'present' | 'absent' | 'unavailable';
type WarningKind = 'warning' | 'escalation' | 'repeat';

export type WarningPresentation = {
  level: 1 | 2;
  behaviors: BehaviorCode[];
  warningId?: string;
  kind?: WarningKind;
};

export type VisibleWarning = {
  warningId: string;
  visibleMs: number;
  behaviors: BehaviorCode[];
  level: 1 | 2;
  kind: WarningKind;
};

function isWarning(event: PolicyEvent): event is PolicyEvent & { type: WarningKind; warningId: string } {
  return Boolean(event.warningId)
    && (event.type === 'warning' || event.type === 'escalation' || event.type === 'repeat');
}

export function presentWarning(snapshot: PolicySnapshot, events: PolicyEvent[], previous: WarningPresentation | null): WarningPresentation | null {
  const classes = snapshot.classes.filter((entry) => entry.level > 0);
  if (!classes.length || snapshot.paused) return null;
  const level = classes.some((entry) => entry.level === 2) ? 2 : 1;
  const behaviors = classes.map((entry) => entry.behavior);
  const event = events.findLast(isWarning);
  if (event) return { behaviors, level, warningId: event.warningId, kind: event.type };
  if (previous?.level === level && previous.behaviors.join() === behaviors.join()) return previous;
  return { behaviors, level };
}

export function createStudyTimeline() {
  const timestampMs: number[] = [];
  const state: SampleState[] = [];
  const behaviors: Record<BehaviorCode, Label[]> = { drowsiness: [], distraction: [], phoneUse: [], eating: [], drinking: [] };
  const warnings: VisibleWarning[] = [];
  const seen = new Set<string>();
  let current: SampleState = 'observationLoss';

  function advance(count: number) {
    while (state.length < count) {
      timestampMs.push(state.length * samplePeriodMs);
      state.push(current);
      for (const code of BEHAVIOR_CODES) behaviors[code].push('unavailable');
    }
  }

  return {
    record(atMs: number, next: SampleState, cues?: FrameCues) {
      const index = Math.floor(atMs / samplePeriodMs);
      if (index < state.length - 1) return;
      advance(index + 1);
      current = next;
      state[index] = next;
      for (const code of BEHAVIOR_CODES) {
        behaviors[code][index] = next === 'usable' && cues?.feedUsable && cues.availability[code]
          ? cues.positive[code] ? 'present' : 'absent'
          : 'unavailable';
      }
    },
    visible(warning: WarningPresentation, visibleMs: number) {
      const { warningId, kind, behaviors, level } = warning;
      if (warningId && kind && !seen.has(warningId)) {
        seen.add(warningId);
        warnings.push({ warningId, kind, behaviors, level, visibleMs });
      }
    },
    finish(durationMs: number) {
      const count = Math.ceil(durationMs / samplePeriodMs);
      advance(count);
      timestampMs.length = count;
      state.length = count;
      for (const code of BEHAVIOR_CODES) behaviors[code].length = count;
      return { prediction: { timestampMs, state, behaviors }, warnings: warnings.filter((item) => item.visibleMs < durationMs) };
    },
  };
}
