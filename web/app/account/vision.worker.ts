import { FaceLandmarker, HandLandmarker, type NormalizedLandmark } from '@mediapipe/tasks-vision';
import { env } from 'onnxruntime-web/wasm';
import { createNanoDet, type NanoDet, type NanoDetDetection } from './nanodet';
import type { VerifiedVisionAssets } from './vision-assets';
import type { VisionObservation, VisionWorkerReply, VisionWorkerRequest } from './vision-client';
import { BEHAVIOR_CODES } from './vision-frame';

const handCadence = 160;
const objectCadence = 360;
const handFreshness = 330;
const objectFreshness = 700;

type Point = { x: number; y: number };
type ToolContext = { classIds: readonly number[]; target: Point[]; maximum: number };
type Sample<T> = { at: number; value: T };

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<VisionWorkerRequest>) => void) | null;
  postMessage: (reply: VisionWorkerReply) => void;
};

function within(point: Point, xmin: number, ymin: number, xmax: number, ymax: number) {
  return point.x >= xmin && point.x <= xmax && point.y >= ymin && point.y <= ymax;
}

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function boxDistance(point: Point, box: NanoDetDetection['box']) {
  return distance(point, {
    x: Math.max(box[0], Math.min(box[2], point.x)),
    y: Math.max(box[1], Math.min(box[3], point.y)),
  });
}

function nearestInteraction(hands: Point[], objects: NanoDetDetection[], context: ToolContext) {
  let nearest = Infinity;
  let confidence = 0;
  let objectNearTarget = false;
  for (const object of objects) {
    if (!context.classIds.includes(object.classId)) continue;
    if (context.target.some((target) => boxDistance(target, object.box) <= context.maximum)) objectNearTarget = true;
    for (const hand of hands) {
      if (boxDistance(hand, object.box) > context.maximum * 0.65) continue;
      for (const target of context.target) {
        const candidate = Math.max(distance(hand, target), boxDistance(target, object.box));
        if (candidate >= nearest) continue;
        nearest = candidate;
        confidence = object.score;
      }
    }
  }
  return { nearest, confidence, objectNearTarget };
}

function noObservation(): VisionObservation {
  return {
    completed: { hands: false, objects: false },
    feedUsable: false,
    availability: { drowsiness: false, distraction: false, phoneUse: false, eating: false, drinking: false },
    positive: {}, confidence: 0,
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
  private objectSample?: Sample<NanoDetDetection[]>;
  private approaches = new Map<string, { lastOutsideAt: number; activeUntil: number }>();

  constructor(private face: FaceLandmarker, private hands: HandLandmarker, private detector: NanoDet) {}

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
      && [left, right, top, chin].every((point) => within(point, 0.12, 0.04, 0.88, 0.77));
  }

  private approachesMouth(kind: string, nearest: number, limit: number, now: number) {
    const state = this.approaches.get(kind) ?? { lastOutsideAt: -Infinity, activeUntil: -Infinity };
    if (nearest > limit && nearest <= limit * 3) state.lastOutsideAt = now;
    if (nearest <= limit && now - state.lastOutsideAt <= 1_400) {
      state.activeUntil = now + 2_600;
      state.lastOutsideAt = -Infinity;
    }
    if (nearest > limit) state.activeUntil = -Infinity;
    this.approaches.set(kind, state);
    return now <= state.activeUntil;
  }

  async observe(bitmap: ImageBitmap, now: number, generation: number): Promise<VisionObservation> {
    if (generation < this.generation || now <= this.lastCapturedAt) return noObservation();
    this.lastCapturedAt = now;
    if (generation !== this.generation) {
      this.generation = generation;
      this.lastHandAttempt = -Infinity;
      this.lastObjectAttempt = -Infinity;
      this.handSample = undefined;
      this.objectSample = undefined;
      this.approaches.clear();
    }
    if (!this.quality || !viewQuality(this.quality, bitmap)) {
      this.handSample = undefined;
      this.objectSample = undefined;
      this.approaches.clear();
      return noObservation();
    }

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

    const cues = noObservation();
    const behaviorConfidence: NonNullable<VisionObservation['confidenceByBehavior']> = {};
    cues.confidenceByBehavior = behaviorConfidence;
    const [landmarks] = face.faceLandmarks;
    const [expressions] = face.faceBlendshapes;
    const [pose] = face.facialTransformationMatrixes;
    const scores = new Map(expressions?.categories.map((category) => [category.categoryName, category.score]));
    const left = scores.get('eyeBlinkLeft');
    const right = scores.get('eyeBlinkRight');
    const projected = (point: NormalizedLandmark | undefined) => point && within(point, 0.02, 0.02, 0.98, 0.98);
    if (landmarks && projected(landmarks[33]) && projected(landmarks[263]) && left !== undefined && right !== undefined) {
      cues.availability.drowsiness = true;
      cues.positive.drowsiness = left >= 0.55 && right >= 0.55;
      if (cues.positive.drowsiness) cues.confidence = behaviorConfidence.drowsiness = Math.min(left, right);
    }
    if (pose?.data.length === 16 && landmarks && projected(landmarks[1])) {
      const yaw = Math.atan2(pose.data[8], pose.data[10]);
      const pitch = Math.atan2(-pose.data[9], Math.hypot(pose.data[8], pose.data[10]));
      const horizontal = Math.max(scores.get('eyeLookInLeft') ?? 0, scores.get('eyeLookOutLeft') ?? 0);
      const otherEye = Math.max(scores.get('eyeLookInRight') ?? 0, scores.get('eyeLookOutRight') ?? 0);
      const down = Math.min(scores.get('eyeLookDownLeft') ?? 0, scores.get('eyeLookDownRight') ?? 0);
      const gaze = Math.max(Math.min(horizontal, otherEye), down);
      cues.availability.distraction = true;
      cues.positive.distraction = Math.abs(yaw) >= 0.43 || Math.abs(pitch) >= 0.38 || gaze >= 0.65;
      if (cues.positive.distraction) {
        behaviorConfidence.distraction = Math.max(gaze, 0.6);
        cues.confidence = Math.max(cues.confidence, behaviorConfidence.distraction);
      }
    }

    const hands = this.handSample && now - this.handSample.at <= handFreshness ? this.handSample.value : undefined;
    const objects = this.objectSample && now - this.objectSample.at <= objectFreshness ? this.objectSample.value : undefined;
    cues.completed = { hands: hands !== undefined, objects: objects !== undefined };
    cues.feedUsable = cues.availability.drowsiness || cues.availability.distraction;
    if (!hands || !objects || !landmarks || !projected(landmarks[13])
      || !projected(landmarks[234]) || !projected(landmarks[454])) return cues;
    const mouth = landmarks[13];
    const width = distance(landmarks[234], landmarks[454]);
    const behaviors = {
      phoneUse: { classIds: [67], target: [landmarks[234], landmarks[454], landmarks[152]], maximum: width * 0.9 },
      eating: { classIds: [42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55], target: [mouth], maximum: width * 0.36 },
      drinking: { classIds: [39, 40, 41], target: [mouth], maximum: width * 0.39 },
    };
    for (const behavior of BEHAVIOR_CODES) {
      if (behavior === 'drowsiness' || behavior === 'distraction') continue;
      const context = behaviors[behavior];
      const interaction = nearestInteraction(hands, objects, context);
      const available = hands.length > 0 || !interaction.objectNearTarget;
      cues.availability[behavior] = available;
      if (!available) {
        this.approaches.delete(behavior);
        continue;
      }
      const positive = behavior === 'phoneUse' ? interaction.nearest <= context.maximum
        : this.approachesMouth(behavior, interaction.nearest, context.maximum, now);
      cues.positive[behavior] = positive;
      if (positive) {
        behaviorConfidence[behavior] = interaction.confidence;
        cues.confidence = Math.max(cues.confidence, interaction.confidence);
      }
    }
    cues.feedUsable ||= cues.availability.phoneUse || cues.availability.eating || cues.availability.drinking;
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
    const detector = await createNanoDet(new Uint8Array(assets.objectModel));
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
