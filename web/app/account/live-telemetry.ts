import { behaviorLabel, type DriverStateLabel, type HeadPoseLabel } from './vision-cues';
import type { FrameCues } from './vision-frame';
import type { PolicySnapshot } from './warning-policy';

export type LiveHudState = {
  driverState: string;
  earDisplay: string;
  blinkRateDisplay: string;
  headPoseDisplay: HeadPoseLabel | 'Unavailable';
  confidenceDisplay: string;
  detectorDisplay: string;
  audioDisplay: string;
};

export type LiveHudInput = {
  snapshot: PolicySnapshot;
  cues: FrameCues | null;
  fixture: boolean;
  audioEnabled: boolean;
};

/** Derives the D03 HUD display fields from the current policy snapshot and latest vision observation. */
export function deriveLiveHudState({ snapshot, cues, fixture, audioEnabled }: LiveHudInput): LiveHudState {
  const warningClasses = snapshot.classes.filter((entry) => entry.level > 0);
  const paused = snapshot.paused;
  const usable = !paused && snapshot.viewUsable;

  let driverState: string;
  if (paused) {
    driverState = snapshot.pauseReason === 'observationLoss' ? 'Observation Lost' : 'Paused';
  } else if (warningClasses.length > 0) {
    driverState = warningClasses.map((entry) => behaviorLabel(entry.behavior)).join(' + ');
  } else if (!usable) {
    driverState = 'Observation Lost';
  } else if (cues?.telemetry) {
    driverState = cues.telemetry.driverState;
  } else {
    const active: DriverStateLabel[] = [];
    for (const entry of snapshot.classes) {
      if (entry.positive) active.push(behaviorLabel(entry.behavior));
    }
    driverState = active.length > 0 ? active.join(' + ') : 'Normal';
  }

  const telemetry = cues?.telemetry;
  const ear = usable && telemetry && telemetry.ear !== null ? telemetry.ear : null;
  const blinkRate = usable && telemetry && telemetry.blinkRatePerMin !== null ? telemetry.blinkRatePerMin : null;
  const headPose = usable && telemetry?.headPose ? telemetry.headPose : 'Unavailable';

  let confidence: number | null = null;
  if (usable && cues) {
    if (warningClasses.length > 0) {
      const scores = warningClasses.map((entry) =>
        cues.confidenceByBehavior ? (cues.confidenceByBehavior[entry.behavior] ?? 0) : cues.confidence);
      confidence = Math.max(...scores);
    } else {
      confidence = cues.confidence;
    }
  }

  const detectorDisplay = fixture
    ? 'Synthetic cue fixture'
    : telemetry?.detector === 'nanodet'
      ? 'NanoDet (fallback)'
      : 'YOLOX-Nano + MediaPipe CPU';

  return {
    driverState,
    earDisplay: ear === null ? 'Unavailable' : ear.toFixed(3),
    blinkRateDisplay: blinkRate === null ? 'Unavailable' : `${blinkRate.toFixed(1)} blinks/min`,
    headPoseDisplay: headPose,
    confidenceDisplay: confidence === null ? 'Unavailable' : `${Math.round(confidence * 100)}%`,
    detectorDisplay,
    audioDisplay: audioEnabled ? 'On (session alerts enabled)' : 'Off (muted)',
  };
}
