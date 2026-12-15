import type { ObjectDetection } from './yolo';
import { BEHAVIOR_CODES, type BehaviorCode, type PositiveCues } from './vision-frame';

export type Point = { x: number; y: number };
export type HeadPoseLabel = 'Forward' | 'Down/Side' | 'Left' | 'Right';
export type DriverStateLabel =
  | 'Normal'
  | 'Drowsy'
  | 'Distracted'
  | 'Using Phone'
  | 'Eating'
  | 'Drinking'
  | 'Observation Lost';

/** Standard 6-point MediaPipe Face Landmarker eye contours for EAR calculation. */
export const LEFT_EYE_EAR_INDICES = [33, 160, 158, 133, 153, 144] as const;
export const RIGHT_EYE_EAR_INDICES = [362, 385, 387, 263, 373, 380] as const;

export const EAR_CLOSED_THRESHOLD = 0.21;
export const EAR_OPEN_THRESHOLD = 0.22;
export const BLINK_RATE_DROWSY_PER_MIN = 28;
export const HEAD_YAW_THRESHOLD_RAD = 0.36;
export const HEAD_PITCH_THRESHOLD_RAD = 0.32;
export const HEAD_ROLL_THRESHOLD_RAD = 0.42;
export const GAZE_DISTRACTION_THRESHOLD = 0.65;

export const PHONE_CLASS_IDS = [67] as const;
export const DRINK_CLASS_IDS = [39, 40, 41] as const;
export const FOOD_CLASS_IDS = [42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55] as const;

export function withinFrame(point: Point, xmin = 0.02, ymin = 0.02, xmax = 0.98, ymax = 0.98) {
  return point.x >= xmin && point.x <= xmax && point.y >= ymin && point.y <= ymax;
}

/** Euclidean distance in aspect-ratio-corrected normalized coordinates. */
export function distanceScaled(a: Point, b: Point, aspectRatio = 1) {
  return Math.hypot((a.x - b.x) * aspectRatio, a.y - b.y);
}

export function boxDistanceScaled(point: Point, box: ObjectDetection['box'], aspectRatio = 1) {
  return distanceScaled(point, {
    x: Math.max(box[0], Math.min(box[2], point.x)),
    y: Math.max(box[1], Math.min(box[3], point.y)),
  }, aspectRatio);
}

/** Computes Soukupova & Cech Eye Aspect Ratio from 6 eye landmarks. */
export function computeEyeAspectRatio(
  landmarks: readonly Point[] | undefined,
  indices: readonly [number, number, number, number, number, number],
  aspectRatio = 1,
): number | null {
  if (!landmarks) return null;
  const points = indices.map((index) => landmarks[index]);
  if (points.some((point) => !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || !withinFrame(point))) {
    return null;
  }
  const [p1, p2, p3, p4, p5, p6] = points;
  const horizontal = distanceScaled(p1, p4, aspectRatio);
  if (horizontal <= 1e-6) return null;
  const verticalA = distanceScaled(p2, p6, aspectRatio);
  const verticalB = distanceScaled(p3, p5, aspectRatio);
  return (verticalA + verticalB) / (2 * horizontal);
}

export type EyeMetrics = {
  ear: number;
  leftEar: number;
  rightEar: number;
  eyeClosed: boolean;
  blinkCount: number;
  blinkRatePerMin: number;
  excessiveBlinkRate: boolean;
  drowsy: boolean;
  confidence: number;
};

/** Tracks per-frame EAR, blink completions, and sliding 60s blink frequency for drowsiness. */
export class BlinkTracker {
  private firstSeenMs: number | null = null;
  private closed = false;
  private closedSinceMs = 0;
  private blinkTimestamps: number[] = [];

  reset() {
    this.firstSeenMs = null;
    this.closed = false;
    this.closedSinceMs = 0;
    this.blinkTimestamps = [];
  }

  update(leftEar: number, rightEar: number, nowMs: number): EyeMetrics {
    const ear = (leftEar + rightEar) / 2;
    this.firstSeenMs ??= nowMs;
    if (!this.closed && ear < EAR_CLOSED_THRESHOLD) {
      this.closed = true;
      this.closedSinceMs = nowMs;
    } else if (this.closed && ear >= EAR_OPEN_THRESHOLD) {
      const durationMs = nowMs - this.closedSinceMs;
      this.closed = false;
      if (durationMs >= 50 && durationMs <= 600) {
        this.blinkTimestamps.push(nowMs);
      }
    }
    const cutoff = nowMs - 60_000;
    while (this.blinkTimestamps.length > 0 && this.blinkTimestamps[0] < cutoff) {
      this.blinkTimestamps.shift();
    }
    const elapsedMs = Math.max(0, nowMs - this.firstSeenMs);
    const denominatorMs = Math.min(60_000, Math.max(15_000, elapsedMs));
    const blinkRatePerMin = Math.round((this.blinkTimestamps.length * 60_000 / denominatorMs) * 10) / 10;
    const excessiveBlinkRate = elapsedMs >= 20_000 && blinkRatePerMin >= BLINK_RATE_DROWSY_PER_MIN;
    const eyeClosed = ear < EAR_CLOSED_THRESHOLD;
    const drowsy = eyeClosed || excessiveBlinkRate;
    const closureConfidence = eyeClosed
      ? Math.min(0.98, Math.max(0.65, 0.65 + ((EAR_CLOSED_THRESHOLD - ear) / 0.13) * 0.33))
      : 0;
    const rateConfidence = excessiveBlinkRate
      ? Math.min(0.92, Math.max(0.6, 0.6 + ((blinkRatePerMin - BLINK_RATE_DROWSY_PER_MIN) / 20) * 0.3))
      : 0;
    return {
      ear: Math.round(ear * 1000) / 1000,
      leftEar: Math.round(leftEar * 1000) / 1000,
      rightEar: Math.round(rightEar * 1000) / 1000,
      eyeClosed,
      blinkCount: this.blinkTimestamps.length,
      blinkRatePerMin,
      excessiveBlinkRate,
      drowsy,
      confidence: Math.max(closureConfidence, rateConfidence),
    };
  }
}

export type HeadPoseResult = {
  headPose: HeadPoseLabel;
  yaw: number;
  pitch: number;
  roll: number;
  gaze: number;
  distracted: boolean;
  confidence: number;
  rawScore: number;
};

export function extractHeadPoseAngles(
  landmarks: readonly Point[],
  matrixData?: ArrayLike<number> | null,
  aspectRatio = 1,
): { yaw: number; pitch: number; roll: number } | null {
  if (matrixData && matrixData.length === 16) {
    const yaw = Math.atan2(matrixData[8], matrixData[10]);
    const pitch = Math.atan2(-matrixData[9], Math.hypot(matrixData[8], matrixData[10]));
    const roll = Math.atan2(matrixData[1], matrixData[0]);
    if (Number.isFinite(yaw) && Number.isFinite(pitch) && Number.isFinite(roll)) {
      return { yaw, pitch, roll };
    }
  }
  const nose = landmarks[1];
  const left = landmarks[234];
  const right = landmarks[454];
  const top = landmarks[10];
  const chin = landmarks[152];
  const leftEye = landmarks[33];
  const rightEye = landmarks[263];
  if (!nose || !left || !right || !top || !chin || !leftEye || !rightEye) return null;
  const faceWidth = (right.x - left.x) * aspectRatio;
  const faceHeight = chin.y - top.y;
  if (faceWidth <= 1e-4 || faceHeight <= 1e-4) return null;
  const midX = (left.x + right.x) / 2;
  const yaw = (((nose.x - midX) * aspectRatio) / (faceWidth * 0.5)) * 0.85;
  const eyeMidY = (leftEye.y + rightEye.y) / 2;
  const noseDrop = (nose.y - eyeMidY) / faceHeight;
  const pitch = (noseDrop - 0.24) * 2.2;
  const roll = Math.atan2(rightEye.y - leftEye.y, (rightEye.x - leftEye.x) * aspectRatio);
  return { yaw, pitch, roll };
}

/** Maps yaw/pitch/roll angles into canonical Head_Pose labels. */
export function classifyHeadPose(angles: { yaw: number; pitch: number; roll: number }): HeadPoseLabel {
  if (Math.abs(angles.pitch) >= HEAD_PITCH_THRESHOLD_RAD || Math.abs(angles.roll) >= HEAD_ROLL_THRESHOLD_RAD) {
    return 'Down/Side';
  }
  if (angles.yaw <= -HEAD_YAW_THRESHOLD_RAD) return 'Left';
  if (angles.yaw >= HEAD_YAW_THRESHOLD_RAD) return 'Right';
  return 'Forward';
}

export function evaluateHeadPoseAndGaze(
  landmarks: readonly Point[],
  scores: ReadonlyMap<string, number>,
  matrixData?: ArrayLike<number> | null,
  aspectRatio = 1,
): HeadPoseResult | null {
  if (!landmarks[1] || !withinFrame(landmarks[1])) return null;
  const angles = extractHeadPoseAngles(landmarks, matrixData, aspectRatio);
  if (!angles) return null;
  const headPose = classifyHeadPose(angles);
  const horizontal = Math.max(scores.get('eyeLookInLeft') ?? 0, scores.get('eyeLookOutLeft') ?? 0);
  const otherEye = Math.max(scores.get('eyeLookInRight') ?? 0, scores.get('eyeLookOutRight') ?? 0);
  const down = Math.min(scores.get('eyeLookDownLeft') ?? 0, scores.get('eyeLookDownRight') ?? 0);
  const gaze = Math.max(Math.min(horizontal, otherEye), down);
  const distracted = headPose !== 'Forward' || gaze >= GAZE_DISTRACTION_THRESHOLD;
  const rawScore = Math.min(
    0.98,
    Math.max(
      gaze,
      Math.abs(angles.yaw) / 0.7,
      Math.abs(angles.pitch) / 0.6,
      Math.abs(angles.roll) / 0.7,
    ),
  );
  const poseConfidence = Math.min(0.98, Math.max(rawScore, distracted ? 0.65 : 0));
  return {
    headPose,
    yaw: angles.yaw,
    pitch: angles.pitch,
    roll: angles.roll,
    gaze,
    distracted,
    confidence: distracted ? poseConfidence : 0,
    rawScore,
  };
}

type ObjectInteractionContext = { classIds: readonly number[]; target: Point[]; maximum: number; handObjectLimit: number };

function nearestObjectInteraction(
  hands: readonly Point[],
  objects: readonly ObjectDetection[],
  context: ObjectInteractionContext,
  aspectRatio: number,
) {
  let nearest = Infinity;
  let confidence = 0;
  let objectNearTarget = false;
  let maxMatchingScore = 0;
  for (const object of objects) {
    if (!context.classIds.includes(object.classId)) continue;
    maxMatchingScore = Math.max(maxMatchingScore, object.score);
    if (context.target.some((target) => boxDistanceScaled(target, object.box, aspectRatio) <= context.maximum)) {
      objectNearTarget = true;
    }
    for (const hand of hands) {
      if (boxDistanceScaled(hand, object.box, aspectRatio) > context.handObjectLimit) continue;
      for (const target of context.target) {
        const candidate = Math.max(
          distanceScaled(hand, target, aspectRatio),
          boxDistanceScaled(target, object.box, aspectRatio),
        );
        if (candidate >= nearest) continue;
        nearest = candidate;
        confidence = object.score;
      }
    }
  }
  return { nearest, confidence, objectNearTarget, maxMatchingScore };
}

type ApproachBehavior = 'eating' | 'drinking';

/** Tracks hand-to-mouth approach transitions for eating and drinking actions. */
export class ApproachTracker {
  private states = new Map<ApproachBehavior, { lastOutsideAt: number; sustainedNearSince: number; activeUntil: number }>();

  clear() {
    this.states.clear();
  }

  delete(kind: ApproachBehavior) {
    this.states.delete(kind);
  }

  evaluate(kind: ApproachBehavior, nearest: number, limit: number, nowMs: number) {
    const state = this.states.get(kind) ?? { lastOutsideAt: -Infinity, sustainedNearSince: -Infinity, activeUntil: -Infinity };
    if (nearest > limit && nearest <= limit * 4.5) {
      state.lastOutsideAt = nowMs;
      state.sustainedNearSince = -Infinity;
    }
    if (nearest <= limit) {
      if (state.sustainedNearSince === -Infinity) state.sustainedNearSince = nowMs;
      if (nowMs - state.lastOutsideAt <= 1_800 || nowMs - state.sustainedNearSince >= 250) {
        state.activeUntil = nowMs + 2_600;
        state.lastOutsideAt = -Infinity;
      }
    } else if (nearest > limit * 1.15) {
      state.sustainedNearSince = -Infinity;
      state.activeUntil = -Infinity;
    }
    this.states.set(kind, state);
    return nowMs <= state.activeUntil;
  }
}

export function evaluateObjectInteractions(
  landmarks: readonly Point[],
  hands: readonly Point[],
  objects: readonly ObjectDetection[],
  approaches: ApproachTracker,
  nowMs: number,
  aspectRatio = 1,
): {
  availability: Record<'phoneUse' | 'eating' | 'drinking', boolean>;
  positive: Record<'phoneUse' | 'eating' | 'drinking', boolean>;
  confidence: Partial<Record<'phoneUse' | 'eating' | 'drinking', number>>;
  rawScore: Partial<Record<'phoneUse' | 'eating' | 'drinking', number>>;
} {
  const mouth = landmarks[13];
  const leftCheek = landmarks[234];
  const rightCheek = landmarks[454];
  const chin = landmarks[152];
  if (!mouth || !leftCheek || !rightCheek || !chin
    || !withinFrame(mouth) || !withinFrame(leftCheek) || !withinFrame(rightCheek)) {
    return {
      availability: { phoneUse: false, eating: false, drinking: false },
      positive: { phoneUse: false, eating: false, drinking: false },
      confidence: {},
      rawScore: {},
    };
  }
  const faceWidth = Math.max(0.08, distanceScaled(leftCheek, rightCheek, aspectRatio));
  const upperTorso: Point = { x: chin.x, y: Math.min(0.95, chin.y + faceWidth * 0.65) };
  const contexts: Record<'phoneUse' | 'eating' | 'drinking', ObjectInteractionContext> = {
    phoneUse: {
      classIds: PHONE_CLASS_IDS,
      target: [leftCheek, rightCheek, chin, upperTorso],
      maximum: faceWidth * 1.1,
      handObjectLimit: faceWidth * 0.55,
    },
    eating: {
      classIds: FOOD_CLASS_IDS,
      target: [mouth],
      maximum: faceWidth * 0.68,
      handObjectLimit: faceWidth * 0.38,
    },
    drinking: {
      classIds: DRINK_CLASS_IDS,
      target: [mouth],
      maximum: faceWidth * 0.72,
      handObjectLimit: faceWidth * 0.38,
    },
  };

  const availability = { phoneUse: false, eating: false, drinking: false };
  const positive = { phoneUse: false, eating: false, drinking: false };
  const confidence: Partial<Record<'phoneUse' | 'eating' | 'drinking', number>> = {};
  const rawScore: Partial<Record<'phoneUse' | 'eating' | 'drinking', number>> = {};

  for (const behavior of ['phoneUse', 'eating', 'drinking'] as const) {
    const context = contexts[behavior];
    const interaction = nearestObjectInteraction(hands, objects, context, aspectRatio);
    const available = hands.length > 0 || !interaction.objectNearTarget;
    availability[behavior] = available;
    if (!available) {
      if (behavior !== 'phoneUse') approaches.delete(behavior);
      continue;
    }
    const isPositive = behavior === 'phoneUse'
      ? interaction.nearest <= context.maximum
      : approaches.evaluate(behavior, interaction.nearest, context.maximum, nowMs);
    positive[behavior] = isPositive;
    if (isPositive) {
      confidence[behavior] = interaction.confidence;
      rawScore[behavior] = Math.max(0.25, Math.min(1, interaction.confidence || 0.25));
    } else {
      rawScore[behavior] = Math.min(0.24, Math.max(0, interaction.maxMatchingScore * 0.24));
    }
  }

  return { availability, positive, confidence, rawScore };
}

const BEHAVIOR_TO_STATE: Record<BehaviorCode, Exclude<DriverStateLabel, 'Normal' | 'Observation Lost'>> = {
  drowsiness: 'Drowsy',
  distraction: 'Distracted',
  phoneUse: 'Using Phone',
  eating: 'Eating',
  drinking: 'Drinking',
};

const STATE_PRIORITY: readonly BehaviorCode[] = ['drowsiness', 'phoneUse', 'distraction', 'drinking', 'eating'];

/** Maps usable frame positives into canonical driverState ('Normal' when usable and quiet). */
export function summarizeDriverState(feedUsable: boolean, positive: PositiveCues): {
  driverState: DriverStateLabel;
  activeStates: DriverStateLabel[];
} {
  if (!feedUsable) return { driverState: 'Observation Lost', activeStates: ['Observation Lost'] };
  const active = STATE_PRIORITY.filter((code) => positive[code] === true).map((code) => BEHAVIOR_TO_STATE[code]);
  if (active.length === 0) return { driverState: 'Normal', activeStates: ['Normal'] };
  return { driverState: active[0], activeStates: active };
}

export function behaviorLabel(code: BehaviorCode) {
  return BEHAVIOR_TO_STATE[code];
}

export { BEHAVIOR_CODES };
