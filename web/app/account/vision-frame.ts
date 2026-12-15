import type { DriverStateLabel, HeadPoseLabel } from './vision-cues';
import type { DetectorBackend } from './yolo';

export type BehaviorCode = 'drowsiness' | 'distraction' | 'phoneUse' | 'eating' | 'drinking';

export const BEHAVIOR_CODES: readonly BehaviorCode[] = [
  'drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking',
];

export type VisionTelemetry = {
  driverState: DriverStateLabel;
  activeStates: DriverStateLabel[];
  ear: number | null;
  leftEar: number | null;
  rightEar: number | null;
  blinkRatePerMin: number | null;
  blinkCount: number;
  headPose: HeadPoseLabel | null;
  detector: DetectorBackend;
};

export type SyntheticCues = {
  feedUsable: boolean;
  eyeClosure?: boolean;
  longBlink?: boolean;
  isolatedYawn?: boolean;
  offTaskGaze?: boolean;
  phoneContext?: boolean;
  phoneInteraction?: boolean;
  handToMouth?: boolean;
  foodContext?: boolean;
  drinkContext?: boolean;
  eyeCuesUsable?: boolean;
  faceCuesUsable?: boolean;
  handCuesUsable?: boolean;
  objectCuesUsable?: boolean;
  confidence?: number;
};

export type CueAvailability = Record<BehaviorCode, boolean>;
export type PositiveCues = Partial<Record<BehaviorCode, boolean>>;

export type FrameCues = {
  feedUsable: boolean;
  availability: CueAvailability;
  positive: PositiveCues;
  confidence: number;
  confidenceByBehavior?: Partial<Record<BehaviorCode, number>>;
  scoresByBehavior?: Partial<Record<BehaviorCode, number>>;
  telemetry?: VisionTelemetry;
};

export type FrameInput = {
  frameId: number;
  capturedAtMs: number;
  generation: number;
  cues: SyntheticCues;
};

export type FrameResult = Omit<FrameInput, 'cues'> & { cues: FrameCues };

function boundedConfidence(value: number | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export type SyntheticScenario =
  | 'quiet' | 'drowsiness' | 'ordinaryBlink' | 'isolatedYawn' | 'distraction' | 'phoneUse'
  | 'unusedPhone' | 'eating' | 'drinking' | 'emptyHand' | 'obstruction'
  | 'occludedEyes' | 'lowConfidence' | 'loss';

const scenarios: Record<SyntheticScenario, SyntheticCues> = {
  quiet: { feedUsable: true, confidence: 0.8 },
  drowsiness: { feedUsable: true, eyeClosure: true, eyeCuesUsable: true, confidence: 0.8 },
  ordinaryBlink: { feedUsable: true, longBlink: false, eyeCuesUsable: true, confidence: 0.8 },
  isolatedYawn: { feedUsable: true, isolatedYawn: true, eyeCuesUsable: true, confidence: 0.8 },
  distraction: { feedUsable: true, offTaskGaze: true, faceCuesUsable: true, confidence: 0.8 },
  phoneUse: {
    feedUsable: true, phoneContext: true, phoneInteraction: true,
    handCuesUsable: true, objectCuesUsable: true, confidence: 0.8,
  },
  unusedPhone: {
    feedUsable: true, phoneContext: true, phoneInteraction: false,
    handCuesUsable: true, objectCuesUsable: true, confidence: 0.8,
  },
  eating: {
    feedUsable: true, handToMouth: true, foodContext: true,
    handCuesUsable: true, objectCuesUsable: true, confidence: 0.8,
  },
  drinking: {
    feedUsable: true, handToMouth: true, drinkContext: true,
    handCuesUsable: true, objectCuesUsable: true, confidence: 0.8,
  },
  emptyHand: {
    feedUsable: true, handToMouth: true, foodContext: false, drinkContext: false,
    handCuesUsable: true, objectCuesUsable: true, confidence: 0.8,
  },
  obstruction: {
    feedUsable: true, faceCuesUsable: false, eyeCuesUsable: false,
    handCuesUsable: false, objectCuesUsable: false, confidence: 0.2,
  },
  occludedEyes: { feedUsable: true, eyeCuesUsable: false, confidence: 0.5 },
  lowConfidence: { feedUsable: true, faceCuesUsable: true, eyeCuesUsable: true, confidence: 0.1 },
  loss: {
    feedUsable: false, faceCuesUsable: false, eyeCuesUsable: false,
    handCuesUsable: false, objectCuesUsable: false, confidence: 0,
  },
};

/** Deterministic cue injection at a real integration boundary; never a model output. */
export function syntheticScenarioCues(name: SyntheticScenario): SyntheticCues {
  return { ...scenarios[name] };
}

/** Maps injected fixture cues to parallel class availability and positive evidence. */
export function deriveCues(source: SyntheticCues): FrameCues {
  const feedUsable = source.feedUsable === true;
  const availability: CueAvailability = {
    drowsiness: feedUsable && source.eyeCuesUsable !== false,
    distraction: feedUsable && source.faceCuesUsable !== false,
    phoneUse: feedUsable && source.handCuesUsable !== false && source.objectCuesUsable !== false,
    eating: feedUsable && source.handCuesUsable !== false && source.objectCuesUsable !== false,
    drinking: feedUsable && source.handCuesUsable !== false && source.objectCuesUsable !== false,
  };
  const positive: PositiveCues = {
    drowsiness: availability.drowsiness && (source.eyeClosure === true || source.longBlink === true),
    distraction: availability.distraction && source.offTaskGaze === true,
    phoneUse: availability.phoneUse && source.phoneContext === true && source.phoneInteraction === true,
    eating: availability.eating && source.handToMouth === true && source.foodContext === true,
    drinking: availability.drinking && source.handToMouth === true && source.drinkContext === true,
  };
  return { feedUsable, availability, positive, confidence: boundedConfidence(source.confidence) };
}

/**
 * Keeps only the newest pending frame while a job runs. Late, out-of-order and
 * generation-discarded work is dropped without contributing evidence.
 */
export class VisionFrameScheduler {
  private latest: FrameInput | null = null;
  private drainPromise: Promise<void> | null = null;
  private generation = 0;
  private newestSubmittedId = 0;
  private lastCapturedAtMs = -Infinity;
  private droppedFrames = 0;
  private results: FrameResult[] = [];

  constructor(private readonly process: (frame: FrameInput) => Promise<FrameCues>) {}

  submit(frame: FrameInput) {
    if (frame.generation !== this.generation || frame.capturedAtMs < this.lastCapturedAtMs) {
      this.droppedFrames += 1;
      return;
    }
    if (this.latest) this.droppedFrames += 1;
    this.latest = frame;
    this.newestSubmittedId = Math.max(this.newestSubmittedId, frame.frameId);
    this.drainPromise ??= this.run().finally(() => { this.drainPromise = null; });
  }

  discardGeneration(generation: number) {
    this.generation = generation;
    this.latest = null;
  }

  async settle() {
    if (this.drainPromise) await this.drainPromise;
  }

  queueDepth() {
    return this.latest ? 1 : 0;
  }

  dropped() {
    return this.droppedFrames;
  }

  takeResults() {
    return this.results.splice(0);
  }

  private async run() {
    while (this.latest) {
      const frame = this.latest;
      this.latest = null;
      let cues: FrameCues;
      try {
        cues = await this.process(frame);
      } catch {
        this.droppedFrames += 1;
        continue;
      }
      if (frame.generation !== this.generation || frame.frameId !== this.newestSubmittedId
        || frame.capturedAtMs < this.lastCapturedAtMs) {
        this.droppedFrames += 1;
        continue;
      }
      this.lastCapturedAtMs = frame.capturedAtMs;
      this.results.push({ ...frame, cues });
    }
  }
}
