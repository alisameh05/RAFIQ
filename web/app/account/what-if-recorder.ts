import { makeMeasurement, type IntervalStatus, type Measurement, type MeasurementSample } from './local-records';
import type { Versions } from './session-contract';
import { BEHAVIOR_CODES, type BehaviorCode, type FrameCues } from './vision-frame';

export const LOCAL_LIVE_WHAT_IF_SERIES = 'local-live-what-if-series-v1';
export const LOCAL_LIVE_WHAT_IF_CADENCE_MS = 250;
export const LOCAL_LIVE_WHAT_IF_BATCH_SIZE = 40;
export const LOCAL_LIVE_WHAT_IF_MAX_ELAPSED_MS = 600_000;

export const WHAT_IF_SCORE_CODES: Record<BehaviorCode, string> = {
  drowsiness: 'drowsinessScore',
  distraction: 'distractionScore',
  phoneUse: 'phoneUseScore',
  eating: 'eatingScore',
  drinking: 'drinkingScore',
};

type FrameObservation = {
  atMs: number;
  scores: Partial<Record<BehaviorCode, number>>;
};

type ItemBase = {
  sessionId: string;
  versions: Versions;
};

function clampScore(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(1, value)) * 10000) / 10000;
}

/**
 * Records per-behavior score series on the exact 250 ms slots of every usable
 * `observationInterval` emitted by live camera monitoring so What-If (`D12-D13`)
 * can replay real `local-live` sessions without missing or extra ticks.
 */
export class WhatIfMeasurementRecorder {
  private readonly observations: FrameObservation[] = [];
  private readonly lastScores: Partial<Record<BehaviorCode, number>> = {};
  private readonly buffers = new Map<BehaviorCode, MeasurementSample[]>(
    BEHAVIOR_CODES.map((behavior) => [behavior, []]),
  );

  observeFrame(atMs: number, cues: FrameCues): void {
    const roundedAt = Math.max(0, Math.round(atMs));
    const scores: Partial<Record<BehaviorCode, number>> = {};
    for (const behavior of BEHAVIOR_CODES) {
      if (cues.availability[behavior] !== true) continue;
      const raw = cues.scoresByBehavior?.[behavior]
        ?? (cues.positive[behavior] === true ? (cues.confidenceByBehavior?.[behavior] ?? cues.confidence) : 0);
      const score = clampScore(raw);
      scores[behavior] = score;
      this.lastScores[behavior] = score;
    }
    this.observations.push({ atMs: roundedAt, scores });
  }

  private scoreAtTick(behavior: BehaviorCode, startMs: number, endMs: number, tick: number): number {
    let latestBefore: number | undefined;
    let earliestInInterval: number | undefined;
    for (const obs of this.observations) {
      if (obs.atMs >= endMs) break;
      const value = obs.scores[behavior];
      if (value === undefined) continue;
      if (obs.atMs <= tick) {
        latestBefore = value;
      } else if (obs.atMs >= startMs && earliestInInterval === undefined) {
        earliestInInterval = value;
      }
    }
    return latestBefore ?? earliestInInterval ?? this.lastScores[behavior] ?? 0;
  }

  commitInterval(
    base: ItemBase,
    startMs: number,
    endMs: number,
    status: IntervalStatus,
    behaviors: readonly BehaviorCode[],
  ): Measurement[] {
    const emitted: Measurement[] = [];
    if (status === 'usable' && endMs > startMs) {
      const limit = Math.min(endMs, LOCAL_LIVE_WHAT_IF_MAX_ELAPSED_MS);
      const firstTick = Math.ceil(startMs / LOCAL_LIVE_WHAT_IF_CADENCE_MS) * LOCAL_LIVE_WHAT_IF_CADENCE_MS;
      for (const behavior of behaviors) {
        const buffer = this.buffers.get(behavior);
        if (!buffer) continue;
        const code = WHAT_IF_SCORE_CODES[behavior];
        for (let tick = firstTick; tick < limit; tick += LOCAL_LIVE_WHAT_IF_CADENCE_MS) {
          const lastSample = buffer.at(-1);
          if (lastSample && tick <= lastSample.atMs) continue;
          buffer.push({
            atMs: tick,
            code,
            value: this.scoreAtTick(behavior, startMs, endMs, tick),
            unit: 'score',
          });
          if (buffer.length >= LOCAL_LIVE_WHAT_IF_BATCH_SIZE) {
            const chunk = buffer.splice(0, LOCAL_LIVE_WHAT_IF_BATCH_SIZE);
            emitted.push(makeMeasurement(base, LOCAL_LIVE_WHAT_IF_SERIES, chunk));
          }
        }
      }
    }
    while (this.observations.length > 0 && this.observations[0].atMs < endMs) {
      this.observations.shift();
    }
    return emitted;
  }

  flush(base: ItemBase): Measurement[] {
    const emitted: Measurement[] = [];
    for (const behavior of BEHAVIOR_CODES) {
      const buffer = this.buffers.get(behavior);
      if (!buffer) continue;
      while (buffer.length > 0) {
        const chunk = buffer.splice(0, LOCAL_LIVE_WHAT_IF_BATCH_SIZE);
        emitted.push(makeMeasurement(base, LOCAL_LIVE_WHAT_IF_SERIES, chunk));
      }
    }
    return emitted;
  }
}
