import { InferenceSession, Tensor } from 'onnxruntime-web/wasm';

type Box = [number, number, number, number];

export type NanoDetDetection = { classId: number; score: number; box: Box };

export type NanoDet = {
  infer(image: ImageBitmap): Promise<NanoDetDetection[]>;
  close(): Promise<void>;
};

const inputName = 'input.1';
const size = 416;
const imageArea = size * size;
const classCount = 80;
const bins = 8;
const scoreThreshold = 0.35;
const overlapThreshold = 0.6;
const inputDimensions = [1, 3, size, size];
const mean = [103.53, 116.28, 123.675];
const standardDeviation = [57.375, 57.12, 58.395];

// The pinned ONNX graph lists all class outputs before the box outputs.
// The OpenCV Python reference receives these in interleaved order.
const levels = [
  { stride: 8, classOutput: '792', boxOutput: '795' },
  { stride: 16, classOutput: '814', boxOutput: '817' },
  { stride: 32, classOutput: '836', boxOutput: '839' },
];

type Transform = {
  width: number;
  height: number;
  left: number;
  top: number;
};

export type AreaSample = { index: number; weight: number };

export function areaSamples(source: number, destination: number): AreaSample[][] {
  const scale = source / destination;
  return Array.from({ length: destination }, (_, index) => {
    const first = index * scale;
    const last = Math.min(source, (index + 1) * scale);
    const samples: AreaSample[] = [];
    for (let pixel = Math.floor(first); pixel < last; pixel++) {
      samples.push({ index: pixel, weight: (Math.min(pixel + 1, last) - Math.max(pixel, first)) / scale });
    }
    return samples;
  });
}

class Letterbox {
  private readonly canvas = new OffscreenCanvas(1, 1);
  private readonly context = this.canvas.getContext('2d', { willReadFrequently: true });
  private transform: Transform = { width: 0, height: 0, left: 0, top: 0 };
  private columns: AreaSample[][] = [];
  private rows: AreaSample[][] = [];
  private horizontal = new Float32Array(0);
  private readonly values = new Float32Array(inputDimensions[1] * imageArea);

  constructor() {
    if (!this.context) throw new Error('NanoDet cannot read camera frames');
  }

  private resize(width: number, height: number) {
    this.canvas.width = width;
    this.canvas.height = height;
    const resizedWidth = Math.max(1, Math.floor(size * (width / Math.max(width, height))));
    const resizedHeight = Math.max(1, Math.floor(size * (height / Math.max(width, height))));
    this.transform = {
      width: resizedWidth,
      height: resizedHeight,
      left: Math.floor((size - resizedWidth) / 2),
      top: Math.floor((size - resizedHeight) / 2),
    };
    this.columns = areaSamples(width, resizedWidth);
    this.rows = areaSamples(height, resizedHeight);
    this.horizontal = new Float32Array(resizedWidth * height * 3);
    // Zero-valued letterbox padding is normalized together with RGB pixels.
    for (let channel = 0; channel < 3; channel++) {
      this.values.fill(-mean[channel] / standardDeviation[channel], channel * imageArea, (channel + 1) * imageArea);
    }
  }

  prepare(image: ImageBitmap) {
    const { width, height } = image;
    const context = this.context;
    if (!context || width < 1 || height < 1) throw new Error('NanoDet received an unreadable camera frame');
    if (this.transform.width === 0 || this.canvas.width !== width || this.canvas.height !== height) {
      this.resize(width, height);
    }
    context.clearRect(0, 0, width, height);
    context.drawImage(image, 0, 0);
    const rgba = context.getImageData(0, 0, width, height).data;
    const transform = this.transform;
    const rowSize = transform.width * 3;

    // The Python reference uses OpenCV INTER_AREA for letterboxing. Canvas's
    // scaling filter is browser-dependent, so weight pixel footprints here.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < transform.width; x++) {
        let red = 0;
        let green = 0;
        let blue = 0;
        for (const { index, weight } of this.columns[x]) {
          const pixel = (y * width + index) * 4;
          red += rgba[pixel] * weight;
          green += rgba[pixel + 1] * weight;
          blue += rgba[pixel + 2] * weight;
        }
        const offset = y * rowSize + x * 3;
        this.horizontal[offset] = red;
        this.horizontal[offset + 1] = green;
        this.horizontal[offset + 2] = blue;
      }
    }
    for (let y = 0; y < transform.height; y++) {
      for (let x = 0; x < transform.width; x++) {
        let red = 0;
        let green = 0;
        let blue = 0;
        for (const { index, weight } of this.rows[y]) {
          const pixel = index * rowSize + x * 3;
          red += this.horizontal[pixel] * weight;
          green += this.horizontal[pixel + 1] * weight;
          blue += this.horizontal[pixel + 2] * weight;
        }
        const offset = (y + transform.top) * size + x + transform.left;
        this.values[offset] = (Math.round(red) - mean[0]) / standardDeviation[0];
        this.values[offset + imageArea] = (Math.round(green) - mean[1]) / standardDeviation[1];
        this.values[offset + imageArea * 2] = (Math.round(blue) - mean[2]) / standardDeviation[2];
      }
    }

    return { transform, tensor: new Tensor('float32', this.values, inputDimensions) };
  }
}

function numericTensor(value: Tensor | undefined, rows: number, columns: number) {
  if (!value || value.type !== 'float32' || value.dims.length !== 3 || value.dims[0] !== 1
    || value.dims[1] !== rows || value.dims[2] !== columns || !(value.data instanceof Float32Array)) {
    throw new Error('NanoDet output shape is incompatible');
  }
  return value.data;
}

function predictedDistance(offset: number, values: Float32Array) {
  let max = -Infinity;
  for (let bin = 0; bin < bins; bin++) max = Math.max(max, values[offset + bin]);
  let numerator = 0;
  let denominator = 0;
  for (let bin = 0; bin < bins; bin++) {
    const weight = Math.exp(values[offset + bin] - max);
    numerator += bin * weight;
    denominator += weight;
  }
  const distance = numerator / denominator;
  if (!Number.isFinite(distance)) throw new Error('NanoDet returned an invalid box');
  return distance;
}

function clamp(value: number, upperBound: number) {
  return Math.max(0, Math.min(upperBound, value));
}

function overlap(first: Box, second: Box) {
  const intersectionWidth = Math.max(0, Math.min(first[2], second[2]) - Math.max(first[0], second[0]));
  const intersectionHeight = Math.max(0, Math.min(first[3], second[3]) - Math.max(first[1], second[1]));
  const intersection = intersectionWidth * intersectionHeight;
  const firstArea = (first[2] - first[0]) * (first[3] - first[1]);
  const secondArea = (second[2] - second[0]) * (second[3] - second[1]);
  return intersection / (firstArea + secondArea - intersection);
}

function decode(outputs: InferenceSession.ReturnType, transform: Transform): NanoDetDetection[] {
  // Match OpenCV Zoo's Python reference, including class-agnostic NMS.
  const proposed: NanoDetDetection[] = [];
  for (const { stride, classOutput, boxOutput } of levels) {
    const grid = size / stride;
    const count = grid * grid;
    const scores = numericTensor(outputs[classOutput], count, classCount);
    const distances = numericTensor(outputs[boxOutput], count, 4 * bins);
    const choices: { index: number; classId: number; score: number }[] = [];
    for (let index = 0; index < count; index++) {
      const offset = index * classCount;
      let score = scores[offset];
      let classId = 0;
      for (let label = 1; label < classCount; label++) {
        const probability = scores[offset + label];
        if (probability > score) {
          score = probability;
          classId = label;
        }
      }
      if (score > scoreThreshold) choices.push({ index, classId, score });
    }
    choices.sort((first, second) => second.score - first.score);
    for (const { index, classId, score } of choices.slice(0, 1000)) {
      const x = (index % grid) * stride + (stride - 1) / 2;
      const y = Math.floor(index / grid) * stride + (stride - 1) / 2;
      const offset = index * 4 * bins;
      const box: Box = [
        clamp(x - stride * predictedDistance(offset, distances), size),
        clamp(y - stride * predictedDistance(offset + bins, distances), size),
        clamp(x + stride * predictedDistance(offset + 2 * bins, distances), size),
        clamp(y + stride * predictedDistance(offset + 3 * bins, distances), size),
      ];
      if (box[2] > box[0] && box[3] > box[1]) proposed.push({ classId, score, box });
    }
  }

  proposed.sort((first, second) => second.score - first.score);
  const kept: NanoDetDetection[] = [];
  for (const candidate of proposed) {
    if (kept.every(({ box }) => overlap(box, candidate.box) <= overlapThreshold)) kept.push(candidate);
  }

  return kept.map<NanoDetDetection>(({ classId, score, box }) => ({ classId, score, box: [
    clamp((box[0] - transform.left) / transform.width, 1),
    clamp((box[1] - transform.top) / transform.height, 1),
    clamp((box[2] - transform.left) / transform.width, 1),
    clamp((box[3] - transform.top) / transform.height, 1),
  ] })).filter(({ box }) => box[2] > box[0] && box[3] > box[1]);
}

function hasShape(metadata: InferenceSession.ValueMetadata | undefined, shape: readonly number[]) {
  return metadata?.isTensor && metadata.type === 'float32' && metadata.shape.length === shape.length
    && shape.every((dimension, index) => metadata.shape[index] === dimension);
}

export async function createNanoDet(model: Uint8Array): Promise<NanoDet> {
  const letterbox = new Letterbox();
  const session = await InferenceSession.create(model, { executionProviders: ['wasm'], logSeverityLevel: 3 });
  const outputMetadata = new Map(session.outputMetadata.map((output) => [output.name, output]));
  const validOutputs = levels.every(({ stride, classOutput, boxOutput }) => {
    const count = (size / stride) ** 2;
    return hasShape(outputMetadata.get(classOutput), [1, count, classCount])
      && hasShape(outputMetadata.get(boxOutput), [1, count, 4 * bins]);
  });
  const input = session.inputMetadata[0];
  if (session.inputMetadata.length !== 1 || input.name !== inputName || !hasShape(input, inputDimensions)
    || outputMetadata.size !== levels.length * 2 || !validOutputs) {
    await session.release();
    throw new Error('NanoDet model layout is incompatible');
  }

  let pending: Promise<NanoDetDetection[]> | undefined;
  let closing: Promise<void> | undefined;

  async function run(image: ImageBitmap) {
    const { tensor, transform } = letterbox.prepare(image);
    let outputs: InferenceSession.ReturnType | undefined;
    try {
      outputs = await session.run({ [inputName]: tensor });
      return decode(outputs, transform);
    } finally {
      tensor.dispose();
      if (outputs) Object.values(outputs).forEach((output) => output.dispose());
    }
  }

  return {
    async infer(image) {
      if (closing || pending) throw new Error('NanoDet is not ready for another frame');
      pending = run(image).finally(() => { pending = undefined; });
      return pending;
    },
    close() {
      closing ??= Promise.allSettled([pending]).then(() => session.release());
      return closing;
    },
  };
}
