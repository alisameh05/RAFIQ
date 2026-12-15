import { FaceLandmarker, HandLandmarker } from '@mediapipe/tasks-vision';
import { env } from 'onnxruntime-web/wasm';
import type { VerifiedVisionAssets } from './vision-assets';
import type { VisionObservation, VisionWorkerReply, VisionWorkerRequest } from './vision-client';
import {
  ApproachTracker,
  BlinkTracker,
  computeEyeAspectRatio,
  evaluateHeadPoseAndGaze,
  evaluateObjectInteractions,
  LEFT_EYE_EAR_INDICES,
  RIGHT_EYE_EAR_INDICES,
  summarizeDriverState,
  withinFrame,
  type HeadPoseLabel,
  type Point,
} from './vision-cues';
import { BEHAVIOR_CODES } from './vision-frame';
import { createResilientObjectDetector, type DetectorBackend, type ObjectDetection, type ObjectDetector } from './yolo';

const handCadence = 160;
const objectCadence = 360;
const handFreshness = 330;
const objectFreshness = 700;

type Sample<T> = { at: number; value: T };

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<VisionWorkerRequest>) => void) | null;
  postMessage: (reply: VisionWorkerReply) => void;
};

function noObservation(detector: DetectorBackend = 'yolox'): VisionObservation {
  return {
    completed: { hands: false, objects: false },
    feedUsable: false,
    availability: { drowsiness: false, distraction: false, phoneUse: false, eating: false, drinking: false },
    positive: {},
    confidence: 0,
    telemetry: {
      driverState: 'Observation Lost',
      activeStates: ['Observation Lost'],
      ear: null,
      leftEar: null,
      rightEar: null,
      blinkRatePerMin: null,
      blinkCount: 0,
      headPose: null,
      detector,
    },
  };
}

function viewQuality(context: OffscreenCanvasRenderingContext2D, bitmap: ImageBitmap) {
  context.drawImage(bitmap, 0, 0, context.canvas.width, context.canvas.height);
  const pixels = context.getImageData(0, 0, context.canvas.width, context.canvas.height).data;
  let total = 0;
  let sumSquares = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const value = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
    total += value;
    sumSquares += value ** 2;
  }
  const count = pixels.length / 4;
  const mean = total / count;
  return mean >= 25 && mean <= 230 && sumSquares / count - mean ** 2 >= 144;
}

class BrowserVision {
  private readonly quality = new OffscreenCanvas(64, 36).getContext('2d', { willReadFrequently: true });
  private lastMediaPipeTime = -1;
  private lastCapturedAt = -1;
  private generation = -1;
  private lastHandAttempt = -Infinity;
  private lastObjectAttempt = -Infinity;
  private handSample?: Sample<Point[]>;
  private objectSample?: Sample<ObjectDetection[]>;
  private readonly approaches = new ApproachTracker();
  private readonly blinks = new BlinkTracker();

  constructor(
    private readonly face: FaceLandmarker,
    private readonly hands: HandLandmarker,
    private readonly detector: ObjectDetector,
  ) {}

  private timestamp() {
    this.lastMediaPipeTime = Math.max(this.lastMediaPipeTime + 1, performance.now());
    return this.lastMediaPipeTime;
  }

  checkView(bitmap: ImageBitmap) {
    if (!this.quality || !viewQuality(this.quality, bitmap)) return false;
    const [face] = this.face.detectForVideo(bitmap, this.timestamp()).faceLandmarks;
    if (!face) return false;
    const left = face[234];
    const right = face[454];
    const top = face[10];
    const chin = face[152];
    return Math.abs(left.x - right.x) >= 0.13 && chin.y - top.y >= 0.16
      && [left, right, top, chin].every((point) => withinFrame(point, 0.12, 0.04, 0.88, 0.77));
  }

  private resetTrackers() {
    this.lastHandAttempt = -Infinity;
    this.lastObjectAttempt = -Infinity;
    this.handSample = undefined;
    this.objectSample = undefined;
    this.approaches.clear();
    this.blinks.reset();
  }

  async observe(bitmap: ImageBitmap, now: number, generation: number): Promise<VisionObservation> {
    if (generation < this.generation || now <= this.lastCapturedAt) {
      return noObservation(this.detector.backend);
    }
    this.lastCapturedAt = now;
    if (generation !== this.generation) {
      this.generation = generation;
      this.resetTrackers();
    }
    if (!this.quality || !viewQuality(this.quality, bitmap)) {
      this.resetTrackers();
      return noObservation(this.detector.backend);
    }

    const aspectRatio = bitmap.height > 0 ? bitmap.width / bitmap.height : 1;
    const timestamp = this.timestamp();
    const face = this.face.detectForVideo(bitmap, timestamp);
    if (now - this.lastHandAttempt >= handCadence) {
      this.lastHandAttempt = now;
      try {
        const { landmarks } = this.hands.detectForVideo(bitmap, timestamp);
        const value = landmarks.flatMap((hand) => [hand[4], hand[8], hand[9]]);
        this.handSample = { at: now, value };
      } catch {
        this.handSample = undefined;
      }
    }
    if (now - this.lastObjectAttempt >= objectCadence) {
      this.lastObjectAttempt = now;
      try {
        this.objectSample = { at: now, value: await this.detector.infer(bitmap) };
      } catch {
        this.objectSample = undefined;
      }
    }

    const cues = noObservation(this.detector.backend);
    const behaviorConfidence: NonNullable<VisionObservation['confidenceByBehavior']> = {};
    const behaviorScores: NonNullable<VisionObservation['scoresByBehavior']> = {};
    const roundScore = (value: number) => Math.round(Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0)) * 10000) / 10000;
    cues.confidenceByBehavior = behaviorConfidence;
    cues.scoresByBehavior = behaviorScores;
    const [landmarks] = face.faceLandmarks;
    const [expressions] = face.faceBlendshapes;
    const [pose] = face.facialTransformationMatrixes;
    const scores = new Map(expressions?.categories.map((category) => [category.categoryName, category.score]));

    let ear: number | null = null;
    let leftEar: number | null = null;
    let rightEar: number | null = null;
    let blinkRatePerMin: number | null = null;
    let blinkCount = 0;
    let headPose: HeadPoseLabel | null = null;

    if (landmarks) {
      leftEar = computeEyeAspectRatio(landmarks, LEFT_EYE_EAR_INDICES, aspectRatio);
      rightEar = computeEyeAspectRatio(landmarks, RIGHT_EYE_EAR_INDICES, aspectRatio);
      if (leftEar !== null && rightEar !== null) {
        const eyeMetrics = this.blinks.update(leftEar, rightEar, now);
        ear = eyeMetrics.ear;
        leftEar = eyeMetrics.leftEar;
        rightEar = eyeMetrics.rightEar;
        blinkRatePerMin = eyeMetrics.blinkRatePerMin;
        blinkCount = eyeMetrics.blinkCount;
        const leftBlinkScore = scores.get('eyeBlinkLeft') ?? 0;
        const rightBlinkScore = scores.get('eyeBlinkRight') ?? 0;
        const blendshapeClosure = leftBlinkScore >= 0.55 && rightBlinkScore >= 0.55 && ear < 0.24;
        cues.availability.drowsiness = true;
        cues.positive.drowsiness = eyeMetrics.drowsy || blendshapeClosure;
        if (cues.positive.drowsiness) {
          behaviorConfidence.drowsiness = Math.max(eyeMetrics.confidence, blendshapeClosure ? Math.min(leftBlinkScore, rightBlinkScore) : 0);
          cues.confidence = behaviorConfidence.drowsiness;
          behaviorScores.drowsiness = roundScore(Math.max(0.65, behaviorConfidence.drowsiness ?? 0.65));
        } else {
          const earProximity = ear < 0.30 ? Math.max(0, (0.30 - ear) / (0.30 - 0.21)) * 0.60 : 0;
          behaviorScores.drowsiness = roundScore(Math.min(0.64, Math.max(Math.min(leftBlinkScore, rightBlinkScore) * 0.64, earProximity)));
        }
      }

      const poseResult = evaluateHeadPoseAndGaze(landmarks, scores, pose?.data, aspectRatio);
      if (poseResult) {
        headPose = poseResult.headPose;
        cues.availability.distraction = true;
        cues.positive.distraction = poseResult.distracted;
        if (poseResult.distracted) {
          behaviorConfidence.distraction = poseResult.confidence;
          cues.confidence = Math.max(cues.confidence, poseResult.confidence);
          behaviorScores.distraction = roundScore(Math.max(0.65, poseResult.confidence));
        } else {
          behaviorScores.distraction = roundScore(Math.min(0.64, poseResult.rawScore));
        }
      }
    }

    const hands = this.handSample && now - this.handSample.at <= handFreshness ? this.handSample.value : undefined;
    const objects = this.objectSample && now - this.objectSample.at <= objectFreshness ? this.objectSample.value : undefined;
    cues.completed = { hands: hands !== undefined, objects: objects !== undefined };

    if (hands && objects && landmarks) {
      const interaction = evaluateObjectInteractions(landmarks, hands, objects, this.approaches, now, aspectRatio);
      for (const behavior of BEHAVIOR_CODES) {
        if (behavior === 'drowsiness' || behavior === 'distraction') continue;
        cues.availability[behavior] = interaction.availability[behavior];
        if (!interaction.availability[behavior]) continue;
        const positive = interaction.positive[behavior];
        cues.positive[behavior] = positive;
        behaviorScores[behavior] = roundScore(interaction.rawScore[behavior] ?? 0);
        if (positive) {
          const score = interaction.confidence[behavior] ?? 0;
          behaviorConfidence[behavior] = score;
          cues.confidence = Math.max(cues.confidence, score);
        }
      }
    }

    cues.feedUsable = cues.availability.drowsiness || cues.availability.distraction
      || cues.availability.phoneUse || cues.availability.eating || cues.availability.drinking;

    const { driverState, activeStates } = summarizeDriverState(cues.feedUsable, cues.positive);
    if (cues.feedUsable && cues.confidence === 0 && driverState === 'Normal') {
      cues.confidence = cues.completed.hands && cues.completed.objects ? 0.9 : 0.78;
    }

    cues.telemetry = {
      driverState,
      activeStates,
      ear,
      leftEar,
      rightEar,
      blinkRatePerMin,
      blinkCount,
      headPose,
      detector: this.detector.backend,
    };
    return cues;
  }
}

async function initialize(assets: VerifiedVisionAssets) {
  const loaderBytes = new Blob([assets.mediaPipeLoader], { type: 'text/javascript' });
  const faceLoader = URL.createObjectURL(loaderBytes);
  const handLoader = URL.createObjectURL(loaderBytes);
  const mediaPipeWasm = URL.createObjectURL(new Blob([assets.mediaPipeWasm], { type: 'application/wasm' }));
  const onnxLoader = URL.createObjectURL(new Blob([assets.onnxLoader], { type: 'text/javascript' }));
  const files = { wasmBinaryPath: mediaPipeWasm };
  env.wasm.numThreads = 1;
  env.wasm.proxy = false;
  env.wasm.wasmPaths = { mjs: onnxLoader };
  env.wasm.wasmBinary = assets.onnxWasm;
  let face: FaceLandmarker | undefined;
  let hands: HandLandmarker | undefined;
  try {
    face = await FaceLandmarker.createFromOptions({ ...files, wasmLoaderPath: faceLoader }, {
      baseOptions: { modelAssetBuffer: new Uint8Array(assets.faceModel), delegate: 'CPU' },
      canvas: new OffscreenCanvas(1, 1), runningMode: 'VIDEO', numFaces: 1,
      outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
    });
    hands = await HandLandmarker.createFromOptions({ ...files, wasmLoaderPath: handLoader }, {
      baseOptions: { modelAssetBuffer: new Uint8Array(assets.handModel), delegate: 'CPU' },
      canvas: new OffscreenCanvas(1, 1), runningMode: 'VIDEO', numHands: 2,
    });
    const detector = await createResilientObjectDetector({
      primaryModel: new Uint8Array(assets.yoloModel),
      fallbackModel: new Uint8Array(assets.objectModel),
    });
    return new BrowserVision(face, hands, detector);
  } catch (error) {
    hands?.close();
    face?.close();
    throw error;
  } finally {
    URL.revokeObjectURL(faceLoader);
    URL.revokeObjectURL(handLoader);
    URL.revokeObjectURL(mediaPipeWasm);
    URL.revokeObjectURL(onnxLoader);
  }
}

let vision: BrowserVision | undefined;
let busy = false;

scope.onmessage = async ({ data }) => {
  if (busy) {
    if ('bitmap' in data) data.bitmap.close();
    scope.postMessage({ id: data.id, failed: true });
    return;
  }
  busy = true;
  try {
    if (data.type === 'initialize') {
      vision = await initialize(data.assets);
      scope.postMessage({ id: data.id, result: null });
    } else if (vision) {
      const result = data.type === 'view' ? vision.checkView(data.bitmap)
        : await vision.observe(data.bitmap, data.capturedAtMs, data.generation);
      scope.postMessage({ id: data.id, result });
    } else {
      scope.postMessage({ id: data.id, failed: true });
    }
  } catch (error) {
    const reason = data.type === 'initialize' && error instanceof Error ? error.message : undefined;
    scope.postMessage({ id: data.id, failed: true, reason });
  } finally {
    if ('bitmap' in data) data.bitmap.close();
    busy = false;
  }
};
