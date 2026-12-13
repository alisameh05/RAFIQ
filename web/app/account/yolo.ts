import { InferenceSession, Tensor } from 'onnxruntime-web/wasm';
import { createNanoDet, type NanoDetDetection } from './nanodet';

export type ObjectDetection = NanoDetDetection;
export type DetectorBackend = 'yolox' | 'nanodet';

export type ObjectDetector = {
  readonly backend: DetectorBackend;
  infer(image: ImageBitmap): Promise<ObjectDetection[]>;
  close(): Promise<void>;
};

const inputName = 'images';
const outputName = 'output';
const inputSize = 416;
const imageArea = inputSize * inputSize;
const numClasses = 80;
const rowStride = 5 + numClasses;
const strides = [8, 16, 32] as const;
const totalAnchors = strides.reduce((sum, stride) => sum + (inputSize / stride) ** 2, 0);
const padValue = 114.0;
const defaultScoreThreshold = 0.25;
const defaultOverlapThreshold = 0.45;
const inputDimensions = [1, 3, inputSize, inputSize];

type Box = ObjectDetection['box'];

type YoloTransform = {
  scale: number;
  resizedWidth: number;
  resizedHeight: number;
  sourceWidth: number;
  sourceHeight: number;
};

type Sample = { index: number; weight: number };

function areaSamples(source: number, destination: number): Sample[][] {
  const scale = source / destination;
  return Array.from({ length: destination }, (_, index) => {
    const first = index * scale;
    const last = Math.min(source, (index + 1) * scale);
    const samples: Sample[] = [];
    for (let pixel = Math.floor(first); pixel < last; pixel++) {
      samples.push({ index: pixel, weight: (Math.min(pixel + 1, last) - Math.max(pixel, first)) / scale });
    }
    return samples;
  });
}

class YoloXLetterbox {
  private readonly canvas = new OffscreenCanvas(1, 1);
  private readonly context = this.canvas.getContext('2d', { willReadFrequently: true });
  private transform: YoloTransform = { scale: 1, resizedWidth: 0, resizedHeight: 0, sourceWidth: 0, sourceHeight: 0 };
  private columns: Sample[][] = [];
  private rows: Sample[][] = [];
  private horizontal = new Float32Array(0);
  private readonly values = new Float32Array(3 * imageArea);

  constructor() {
    if (!this.context) throw new Error('YOLOX cannot read camera frames');
  }

  private resize(width: number, height: number) {
    this.canvas.width = width;
    this.canvas.height = height;
    const scale = Math.min(inputSize / height, inputSize / width);
    const resizedWidth = Math.max(1, Math.floor(width * scale));
    const resizedHeight = Math.max(1, Math.floor(height * scale));
    this.transform = { scale, resizedWidth, resizedHeight, sourceWidth: width, sourceHeight: height };
    this.columns = areaSamples(width, resizedWidth);
    this.rows = areaSamples(height, resizedHeight);
    this.horizontal = new Float32Array(resizedWidth * height * 3);
    this.values.fill(padValue);
  }

  prepare(image: ImageBitmap) {
    const { width, height } = image;
    const context = this.context;
    if (!context || width < 1 || height < 1) throw new Error('YOLOX received an unreadable camera frame');
    if (this.transform.resizedWidth === 0 || this.canvas.width !== width || this.canvas.height !== height) {
      this.resize(width, height);
    }
    context.clearRect(0, 0, width, height);
    context.drawImage(image, 0, 0);
    const rgba = context.getImageData(0, 0, width, height).data;
    const { resizedWidth, resizedHeight } = this.transform;
    const rowSize = resizedWidth * 3;

    // Area-resampling avoids browser-dependent Canvas scaling and matches OpenCV INTER_AREA/BGR order.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < resizedWidth; x++) {
        let blue = 0;
        let green = 0;
        let red = 0;
        for (const { index, weight } of this.columns[x]) {
          const pixel = (y * width + index) * 4;
          red += rgba[pixel] * weight;
          green += rgba[pixel + 1] * weight;
          blue += rgba[pixel + 2] * weight;
        }
        const offset = y * rowSize + x * 3;
        this.horizontal[offset] = blue;
        this.horizontal[offset + 1] = green;
        this.horizontal[offset + 2] = red;
      }
    }
    for (let y = 0; y < resizedHeight; y++) {
      for (let x = 0; x < resizedWidth; x++) {
        let blue = 0;
        let green = 0;
        let red = 0;
        for (const { index, weight } of this.rows[y]) {
          const pixel = index * rowSize + x * 3;
          blue += this.horizontal[pixel] * weight;
          green += this.horizontal[pixel + 1] * weight;
          red += this.horizontal[pixel + 2] * weight;
        }
        const offset = y * inputSize + x;
        this.values[offset] = blue;
        this.values[offset + imageArea] = green;
        this.values[offset + imageArea * 2] = red;
      }
    }
    return { transform: this.transform, tensor: new Tensor('float32', this.values, inputDimensions) };
  }
}

function clamp(value: number, upperBound: number) {
  return Math.max(0, Math.min(upperBound, value));
}

function iou(first: Box, second: Box) {
  const width = Math.max(0, Math.min(first[2], second[2]) - Math.max(first[0], second[0]));
  const height = Math.max(0, Math.min(first[3], second[3]) - Math.max(first[1], second[1]));
  const intersection = width * height;
  const firstArea = (first[2] - first[0]) * (first[3] - first[1]);
  const secondArea = (second[2] - second[0]) * (second[3] - second[1]);
  const union = firstArea + secondArea - intersection;
  return union > 0 ? intersection / union : 0;
}

/** Decodes YOLOX raw anchor predictions [1, 3549, 85] into normalized source-frame boxes with class-aware NMS. */
export function decodeYoloXOutputs(
  raw: Float32Array,
  dims: readonly number[],
  scale: number,
  sourceWidth: number,
  sourceHeight: number,
  options: { scoreThreshold?: number; overlapThreshold?: number } = {},
): ObjectDetection[] {
  if (dims.length !== 3 || dims[0] !== 1 || dims[1] !== totalAnchors || dims[2] !== rowStride
    || raw.length !== totalAnchors * rowStride || scale <= 0 || sourceWidth < 1 || sourceHeight < 1) {
    throw new Error('YOLOX output shape is incompatible');
  }
  const scoreThreshold = options.scoreThreshold ?? defaultScoreThreshold;
  const overlapThreshold = options.overlapThreshold ?? defaultOverlapThreshold;
  const candidates: ObjectDetection[] = [];
  let row = 0;

  for (const stride of strides) {
    const grid = inputSize / stride;
    for (let gy = 0; gy < grid; gy++) {
      for (let gx = 0; gx < grid; gx++) {
        const offset = row * rowStride;
        row += 1;
        const objectness = raw[offset + 4];
        if (!Number.isFinite(objectness) || objectness <= 0) continue;

        let bestClass = 0;
        let bestClassScore = raw[offset + 5];
        for (let cls = 1; cls < numClasses; cls++) {
          const candidateScore = raw[offset + 5 + cls];
          if (candidateScore > bestClassScore) {
            bestClassScore = candidateScore;
            bestClass = cls;
          }
        }
        const score = objectness * bestClassScore;
        if (!Number.isFinite(score) || score <= scoreThreshold) continue;

        const cx = (raw[offset] + gx) * stride;
        const cy = (raw[offset + 1] + gy) * stride;
        const bw = Math.exp(raw[offset + 2]) * stride;
        const bh = Math.exp(raw[offset + 3]) * stride;
        const box: Box = [
          clamp((cx - bw / 2) / (scale * sourceWidth), 1),
          clamp((cy - bh / 2) / (scale * sourceHeight), 1),
          clamp((cx + bw / 2) / (scale * sourceWidth), 1),
          clamp((cy + bh / 2) / (scale * sourceHeight), 1),
        ];
        if (box[2] > box[0] && box[3] > box[1]) candidates.push({ classId: bestClass, score, box });
      }
    }
  }

  candidates.sort((first, second) => second.score - first.score);
  const kept: ObjectDetection[] = [];
  for (const candidate of candidates) {
    const suppresses = kept.some((existing) => existing.classId === candidate.classId
      && iou(existing.box, candidate.box) > overlapThreshold);
    if (!suppresses) kept.push(candidate);
  }
  return kept;
}

function hasShape(metadata: InferenceSession.ValueMetadata | undefined, shape: readonly number[]) {
  return metadata?.isTensor && metadata.type === 'float32' && metadata.shape.length === shape.length
    && shape.every((dimension, index) => metadata.shape[index] === dimension);
}

/** Creates an ONNX Runtime Web WASM detector for the pinned Apache-2.0 YOLOX-Nano model. */
export async function createYoloX(model: Uint8Array): Promise<ObjectDetector> {
  const letterbox = new YoloXLetterbox();
  const session = await InferenceSession.create(model, { executionProviders: ['wasm'], logSeverityLevel: 3 });
  const input = session.inputMetadata[0];
  const output = session.outputMetadata[0];
  if (session.inputMetadata.length !== 1 || input?.name !== inputName || !hasShape(input, inputDimensions)
    || session.outputMetadata.length !== 1 || output?.name !== outputName || !hasShape(output, [1, totalAnchors, rowStride])) {
    await session.release();
    throw new Error('YOLOX model layout is incompatible');
  }

  let pending: Promise<ObjectDetection[]> | undefined;
  let closing: Promise<void> | undefined;

  async function run(image: ImageBitmap) {
    const { tensor, transform } = letterbox.prepare(image);
    let outputs: InferenceSession.ReturnType | undefined;
    try {
      outputs = await session.run({ [inputName]: tensor });
      const prediction = outputs[outputName];
      if (!prediction || !(prediction.data instanceof Float32Array)) {
        throw new Error('YOLOX output tensor is missing');
      }
      return decodeYoloXOutputs(
        prediction.data,
        prediction.dims,
        transform.scale,
        transform.sourceWidth,
        transform.sourceHeight,
      );
    } finally {
      tensor.dispose();
      if (outputs) Object.values(outputs).forEach((value) => value.dispose());
    }
  }

  return {
    backend: 'yolox',
    async infer(image) {
      if (closing || pending) throw new Error('YOLOX is not ready for another frame');
      pending = run(image).finally(() => { pending = undefined; });
      return pending;
    },
    close() {
      closing ??= Promise.allSettled([pending]).then(() => session.release());
      return closing;
    },
  };
}

export type FallbackDetectorOptions = {
  primaryModel: Uint8Array;
  fallbackModel: Uint8Array;
  createPrimary?: (model: Uint8Array) => Promise<ObjectDetector>;
  createFallback?: (model: Uint8Array) => Promise<Omit<ObjectDetector, 'backend'>>;
};

/**
 * Initializes YOLOX as the primary object detector and falls back to NanoDet if
 * primary initialization or inference fails.
 */
export async function createResilientObjectDetector({
  primaryModel,
  fallbackModel,
  createPrimary = createYoloX,
  createFallback = createNanoDet,
}: FallbackDetectorOptions): Promise<ObjectDetector> {
  let active: ObjectDetector | undefined;
  let backend: DetectorBackend = 'yolox';
  let fallbackUsed = false;

  async function activateFallback(): Promise<ObjectDetector> {
    const previous = active;
    fallbackUsed = true;
    const nano = await createFallback(fallbackModel);
    const wrapped: ObjectDetector = {
      backend: 'nanodet',
      infer: (image) => nano.infer(image),
      close: () => nano.close(),
    };
    active = wrapped;
    backend = 'nanodet';
    if (previous) void previous.close().catch(() => undefined);
    return wrapped;
  }

  try {
    active = await createPrimary(primaryModel);
    backend = active.backend;
  } catch {
    await activateFallback();
  }

  return {
    get backend() {
      return backend;
    },
    async infer(image) {
      if (!active) throw new Error('Object detector is unavailable');
      try {
        return await active.infer(image);
      } catch (error) {
        if (fallbackUsed) throw error;
        const fallback = await activateFallback();
        return fallback.infer(image);
      }
    },
    async close() {
      await active?.close();
    },
  };
}
