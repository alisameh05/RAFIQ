import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { env } from 'onnxruntime-web/wasm';
import { createNanoDet } from '../app/account/nanodet';

// These two original synthetic PNGs are plain, unfiltered RGB8. Unpack their
// pixels here to run the shipping WASM against the same frames as Chromium.
function readFixture(file: string) {
  const png = readFileSync(join(__dirname, 'fixtures', file));
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect(png.subarray(24, 29)).toEqual(Buffer.from([8, 2, 0, 0, 0]));
  const data: Buffer[] = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      data.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const rgb = inflateSync(Buffer.concat(data));
  const rowLength = 1 + width * 3;
  expect(rgb.length).toBe(rowLength * height);
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    if (rgb[y * rowLength] !== 0) throw new Error('Expected unfiltered test PNG rows');
    for (let x = 0; x < width; x++) {
      const source = y * rowLength + 1 + x * 3;
      const destination = (y * width + x) * 4;
      pixels[destination] = rgb[source];
      pixels[destination + 1] = rgb[source + 1];
      pixels[destination + 2] = rgb[source + 2];
      pixels[destination + 3] = 255;
    }
  }
  return { width, height, pixels, close() { throw new Error('NanoDet does not own the input frame'); } };
}

class FrameCanvas {
  private pixels = new Uint8ClampedArray(0);

  constructor(public width: number, public height: number) {}

  getContext() {
    return {
      clearRect: () => { this.pixels = new Uint8ClampedArray(0); },
      drawImage: (image: ReturnType<typeof readFixture>) => { this.pixels = new Uint8ClampedArray(image.pixels); },
      getImageData: () => ({ data: this.pixels }),
    };
  }
}

// CPU OpenCV 4.13.0, opencv_zoo 48b10fa505aeb51fbd127fc60a5c660040e823b7
// Python NanoDet reference: RGB8 area letterbox, COCO-80 class 67 (cell phone),
// NMS at 0.6/0.35, and source-frame coordinates before display rounding.
const goldens = [
  { file: 'nanodet-phone.png', score: 0.648651719, box: [0.267201652, 0.144130253, 0.527189384, 0.851362850] },
  // Every blue byte has a +9/-9 checker pattern to distinguish area averaging from point sampling.
  { file: 'nanodet-phone-2x.png', score: 0.531332850, box: [0.481036206, 0.131143934, 0.770286439, 0.824219968] },
];

test('NanoDet WASM matches the independent OpenCV phone goldens and drops duplicate boxes', async () => {
  const bundleDirectory = join(__dirname, '../public/vision/cpu-v1');
  const wasm = new Uint8Array(readFileSync(join(bundleDirectory, 'ort-wasm-simd-threaded.wasm')));
  const model = new Uint8Array(readFileSync(join(bundleDirectory, 'nanodet.onnx')));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  const { numThreads, wasmBinary } = env.wasm;
  let detector: Awaited<ReturnType<typeof createNanoDet>> | undefined;
  try {
    Object.defineProperty(globalThis, 'OffscreenCanvas', { value: FrameCanvas, configurable: true });
    env.wasm.numThreads = 1;
    env.wasm.wasmBinary = wasm;
    detector = await createNanoDet(model);
    for (const { file, score, box } of goldens) {
      const detections = await detector.infer(readFixture(file));
      expect(detections).toHaveLength(1);
      expect(detections[0].classId).toBe(67);
      expect(detections[0].score).toBeCloseTo(score, 4);
      detections[0].box.forEach((coordinate, index) => expect(coordinate).toBeCloseTo(box[index], 4));
    }

    const white = readFixture(goldens[0].file);
    white.pixels.fill(255);
    const completed = detector.infer(white);
    const released = detector.close();
    expect(await completed).toEqual([]);
    await released;
    await expect(detector.infer(white)).rejects.toThrow('not ready');
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'OffscreenCanvas', descriptor);
    else Reflect.deleteProperty(globalThis, 'OffscreenCanvas');
    env.wasm.numThreads = numThreads;
    env.wasm.wasmBinary = wasmBinary;
    await detector?.close();
  }
});
