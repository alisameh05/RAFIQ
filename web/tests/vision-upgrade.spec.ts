import { createHash, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, test, type Page, type Route } from '@playwright/test';
import { env } from 'onnxruntime-web/wasm';
import { isLocalLiveMode, monitoringFixtureEnabled } from '../app/account-entry/runtime-mode';
import { deriveLiveHudState } from '../app/account/live-telemetry';
import { makeObservationInterval, parseLocalItem } from '../app/account/local-records';
import { verifyVisionAssets, visionAssetRoles } from '../app/account/vision-assets';
import bundlePin from '../app/account/vision-bundle-pin.json';
import {
  ApproachTracker,
  BlinkTracker,
  classifyHeadPose,
  computeEyeAspectRatio,
  evaluateHeadPoseAndGaze,
  evaluateObjectInteractions,
  LEFT_EYE_EAR_INDICES,
  RIGHT_EYE_EAR_INDICES,
  summarizeDriverState,
  type Point,
} from '../app/account/vision-cues';
import { createWarningPolicy } from '../app/account/warning-policy';
import { createResilientObjectDetector, createYoloX, decodeYoloXOutputs } from '../app/account/yolo';
import { corsHeaders, signInFixture } from './analysis-fixture';
import { readyAnalytics } from './monitoring-fixture';

const bundleDirectory = join(__dirname, '../public/vision/cpu-v1');
const localOrigin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const localLiveOrigin = process.env.RAFIQ_LOCAL_LIVE_ORIGIN;

function readPng(file: string) {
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
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = y * rowLength + 1 + x * 3;
      const destination = (y * width + x) * 4;
      pixels[destination] = rgb[source];
      pixels[destination + 1] = rgb[source + 1];
      pixels[destination + 2] = rgb[source + 2];
      pixels[destination + 3] = 255;
    }
  }
  return { width, height, pixels, close() { /* owned by test */ } };
}

class FrameCanvas {
  private pixels = new Uint8ClampedArray(0);

  constructor(public width: number, public height: number) {}

  getContext() {
    return {
      clearRect: () => { this.pixels = new Uint8ClampedArray(0); },
      drawImage: (image: ReturnType<typeof readPng>) => { this.pixels = new Uint8ClampedArray(image.pixels); },
      getImageData: () => ({ data: this.pixels }),
    };
  }
}

function makeLandmarks(options: {
  eyeHeight?: number;
  aspect?: number;
  noseShiftX?: number;
  noseDropY?: number;
} = {}): Point[] {
  const aspect = options.aspect ?? 1;
  const eyeHeight = options.eyeHeight ?? 0.015;
  const noseShiftX = options.noseShiftX ?? 0;
  const noseDropY = options.noseDropY ?? 0;
  const points: Point[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const eyeWidth = 0.05 / aspect;

  // Left eye: [33, 160, 158, 133, 153, 144]
  points[33] = { x: 0.40 - eyeWidth / 2, y: 0.35 };
  points[133] = { x: 0.40 + eyeWidth / 2, y: 0.35 };
  points[160] = { x: 0.40 - eyeWidth / 6, y: 0.35 - eyeHeight / 2 };
  points[158] = { x: 0.40 + eyeWidth / 6, y: 0.35 - eyeHeight / 2 };
  points[144] = { x: 0.40 - eyeWidth / 6, y: 0.35 + eyeHeight / 2 };
  points[153] = { x: 0.40 + eyeWidth / 6, y: 0.35 + eyeHeight / 2 };

  // Right eye: [362, 385, 387, 263, 373, 380]
  points[362] = { x: 0.60 - eyeWidth / 2, y: 0.35 };
  points[263] = { x: 0.60 + eyeWidth / 2, y: 0.35 };
  points[385] = { x: 0.60 - eyeWidth / 6, y: 0.35 - eyeHeight / 2 };
  points[387] = { x: 0.60 + eyeWidth / 6, y: 0.35 - eyeHeight / 2 };
  points[380] = { x: 0.60 - eyeWidth / 6, y: 0.35 + eyeHeight / 2 };
  points[373] = { x: 0.60 + eyeWidth / 6, y: 0.35 + eyeHeight / 2 };

  // Face frame, nose, and mouth landmarks
  points[10] = { x: 0.50, y: 0.20 };
  points[152] = { x: 0.50, y: 0.65 };
  points[234] = { x: 0.35, y: 0.40 };
  points[454] = { x: 0.65, y: 0.40 };
  points[1] = { x: 0.50 + noseShiftX, y: 0.458 + noseDropY };
  points[13] = { x: 0.50, y: 0.54 };
  return points;
}

test('cpu-v1 manifest pins clean-license YOLOX-Nano alongside NanoDet fallback', async () => {
  const manifestBytes = readFileSync(join(bundleDirectory, 'manifest.json'));
  const actualPin = createHash('sha256').update(manifestBytes).digest('hex');
  expect(actualPin).toBe(bundlePin.sha256);

  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  expect(manifest.assets.yoloModel).toMatchObject({
    filename: 'yolox_nano.onnx',
    license: 'Apache-2.0',
    revision: '0.1.1rc0',
  });
  expect(manifest.assets.objectModel).toMatchObject({
    filename: 'nanodet.onnx',
    license: 'Apache-2.0',
  });

  const files = new Map<string, ArrayBuffer>();
  files.set('/vision/cpu-v1/manifest.json', manifestBytes.buffer.slice(manifestBytes.byteOffset, manifestBytes.byteOffset + manifestBytes.byteLength));
  for (const role of visionAssetRoles) {
    const buf = readFileSync(join(bundleDirectory, manifest.assets[role].filename));
    files.set('/vision/cpu-v1/' + manifest.assets[role].filename, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  }

  const verified = await verifyVisionAssets(false, new AbortController().signal, {
    fetchBytes: async (url) => {
      const data = files.get(url);
      if (!data) throw new Error('Missing ' + url);
      return data;
    },
  });
  expect(verified.state).toBe('verified');
  if (verified.state === 'verified') {
    expect(verified.assets.yoloModel.byteLength).toBe(manifest.assets.yoloModel.bytes);
    expect(verified.assets.objectModel.byteLength).toBe(manifest.assets.objectModel.bytes);
  }

  // Tampering with yolox_nano.onnx fails verification before worker initialization.
  files.set('/vision/cpu-v1/yolox_nano.onnx', new Uint8Array([1, 2, 3, 4]).buffer);
  const tampered = await verifyVisionAssets(false, new AbortController().signal, {
    fetchBytes: async (url) => files.get(url)!,
  });
  expect(tampered.state).toBe('unavailable');
});

test('decodeYoloXOutputs decodes boxes, suppresses duplicates, and rejects bad shapes', () => {
  const raw = new Float32Array(3549 * 85);
  // Row 0 (stride 8, gx=0, gy=0): cell phone (class 67)
  raw[0] = 20;
  raw[1] = 20;
  raw[2] = Math.log(10);
  raw[3] = Math.log(20);
  raw[4] = 0.9;
  raw[5 + 67] = 0.8;
  // Row 1 (stride 8, gx=1, gy=0): overlapping lower-score duplicate cell phone -> suppressed
  const row1 = 85;
  raw[row1 + 0] = 19;
  raw[row1 + 1] = 20;
  raw[row1 + 2] = Math.log(10);
  raw[row1 + 3] = Math.log(20);
  raw[row1 + 4] = 0.7;
  raw[row1 + 5 + 67] = 0.7;
  // Row 100 (stride 8, gx=48, gy=1): bottle (class 39)
  const row100 = 100 * 85;
  raw[row100 + 0] = 2;
  raw[row100 + 1] = 3;
  raw[row100 + 2] = Math.log(8);
  raw[row100 + 3] = Math.log(16);
  raw[row100 + 4] = 0.85;
  raw[row100 + 5 + 39] = 0.75;

  const detections = decodeYoloXOutputs(raw, [1, 3549, 85], 416 / 640, 640, 480);
  expect(detections).toHaveLength(2);
  expect(detections[0]).toMatchObject({ classId: 67 });
  expect(detections[0].score).toBeCloseTo(0.72, 4);
  expect(detections[1]).toMatchObject({ classId: 39 });
  expect(detections[1].score).toBeCloseTo(0.6375, 4);

  expect(() => decodeYoloXOutputs(new Float32Array(10), [1, 10, 85], 1, 640, 480)).toThrow('incompatible');
});

test('YOLOX WASM detects phone fixtures and falls back to verified NanoDet on failure', async () => {
  const wasm = new Uint8Array(readFileSync(join(bundleDirectory, 'ort-wasm-simd-threaded.wasm')));
  const yoloModel = new Uint8Array(readFileSync(join(bundleDirectory, 'yolox_nano.onnx')));
  const nanoModel = new Uint8Array(readFileSync(join(bundleDirectory, 'nanodet.onnx')));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  const { numThreads, wasmBinary } = env.wasm;
  let yolo: Awaited<ReturnType<typeof createYoloX>> | undefined;
  let resilientInit: Awaited<ReturnType<typeof createResilientObjectDetector>> | undefined;
  let resilientRuntime: Awaited<ReturnType<typeof createResilientObjectDetector>> | undefined;
  try {
    Object.defineProperty(globalThis, 'OffscreenCanvas', { value: FrameCanvas, configurable: true });
    env.wasm.numThreads = 1;
    env.wasm.wasmBinary = wasm;

    yolo = await createYoloX(yoloModel);
    expect(yolo.backend).toBe('yolox');
    const phoneDetections = await yolo.infer(readPng('nanodet-phone.png') as unknown as ImageBitmap);
    expect(phoneDetections.some((item) => item.classId === 67 && item.score > 0.4)).toBe(true);
    const phone2xDetections = await yolo.infer(readPng('nanodet-phone-2x.png') as unknown as ImageBitmap);
    expect(phone2xDetections.some((item) => item.classId === 67 && item.score > 0.6)).toBe(true);

    // Fallback path 1: primary initialization fails -> falls back to NanoDet.
    resilientInit = await createResilientObjectDetector({
      primaryModel: new Uint8Array([0, 1, 2]),
      fallbackModel: nanoModel,
    });
    expect(resilientInit.backend).toBe('nanodet');
    const fallbackDetections = await resilientInit.infer(readPng('nanodet-phone.png') as unknown as ImageBitmap);
    expect(fallbackDetections).toHaveLength(1);
    expect(fallbackDetections[0].classId).toBe(67);

    // Fallback path 2: primary infer() throws at runtime -> switches cleanly to NanoDet.
    resilientRuntime = await createResilientObjectDetector({
      primaryModel: yoloModel,
      fallbackModel: nanoModel,
      createPrimary: async () => ({
        backend: 'yolox',
        infer: async () => { throw new Error('Simulated YOLOX runtime error'); },
        close: async () => undefined,
      }),
    });
    expect(resilientRuntime.backend).toBe('yolox');
    const recoveredDetections = await resilientRuntime.infer(readPng('nanodet-phone.png') as unknown as ImageBitmap);
    expect(resilientRuntime.backend).toBe('nanodet');
    expect(recoveredDetections).toHaveLength(1);
    expect(recoveredDetections[0].classId).toBe(67);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'OffscreenCanvas', descriptor);
    else Reflect.deleteProperty(globalThis, 'OffscreenCanvas');
    env.wasm.numThreads = numThreads;
    env.wasm.wasmBinary = wasmBinary;
    await yolo?.close();
    await resilientInit?.close();
    await resilientRuntime?.close();
  }
});

test('EAR, blink frequency, and Head_Pose extraction classify drowsiness and distraction', () => {
  const openLandmarks = makeLandmarks({ eyeHeight: 0.015, aspect: 16 / 9 });
  const leftOpen = computeEyeAspectRatio(openLandmarks, LEFT_EYE_EAR_INDICES, 16 / 9)!;
  const rightOpen = computeEyeAspectRatio(openLandmarks, RIGHT_EYE_EAR_INDICES, 16 / 9)!;
  expect(leftOpen).toBeCloseTo(0.3, 2);
  expect(rightOpen).toBeCloseTo(0.3, 2);

  const closedLandmarks = makeLandmarks({ eyeHeight: 0.005, aspect: 16 / 9 });
  const leftClosed = computeEyeAspectRatio(closedLandmarks, LEFT_EYE_EAR_INDICES, 16 / 9)!;
  const rightClosed = computeEyeAspectRatio(closedLandmarks, RIGHT_EYE_EAR_INDICES, 16 / 9)!;
  expect(leftClosed).toBeCloseTo(0.1, 2);

  const tracker = new BlinkTracker();
  expect(tracker.update(leftOpen, rightOpen, 0).drowsy).toBe(false);
  expect(tracker.update(leftClosed, rightClosed, 100)).toMatchObject({ eyeClosed: true, drowsy: true });
  expect(tracker.update(leftOpen, rightOpen, 250)).toMatchObject({ eyeClosed: false, blinkCount: 1, drowsy: false });

  // Elevated blink rate (>= 28 blinks/min after 20s) flags drowsiness even when eyes reopen.
  let metrics = tracker.update(leftOpen, rightOpen, 500);
  for (let i = 1; i <= 14; i++) {
    const t = 1_500 + i * 1_400;
    tracker.update(leftClosed, rightClosed, t);
    metrics = tracker.update(leftOpen, rightOpen, t + 120);
  }
  expect(metrics.blinkRatePerMin).toBeGreaterThanOrEqual(28);
  expect(metrics.excessiveBlinkRate).toBe(true);
  expect(metrics.drowsy).toBe(true);

  // Canonical Head_Pose labels from angles and landmark fallback
  expect(classifyHeadPose({ yaw: 0.05, pitch: 0.04, roll: 0.02 })).toBe('Forward');
  expect(classifyHeadPose({ yaw: -0.45, pitch: 0.02, roll: 0.01 })).toBe('Left');
  expect(classifyHeadPose({ yaw: 0.45, pitch: 0.02, roll: 0.01 })).toBe('Right');
  expect(classifyHeadPose({ yaw: 0.05, pitch: 0.38, roll: 0.01 })).toBe('Down/Side');
  expect(classifyHeadPose({ yaw: 0.05, pitch: 0.05, roll: 0.45 })).toBe('Down/Side');

  const emptyScores = new Map<string, number>();
  const forwardPose = evaluateHeadPoseAndGaze(openLandmarks, emptyScores, undefined, 16 / 9);
  expect(forwardPose).toMatchObject({ headPose: 'Forward', distracted: false });
  const leftPose = evaluateHeadPoseAndGaze(makeLandmarks({ noseShiftX: -0.09, aspect: 16 / 9 }), emptyScores, undefined, 16 / 9);
  expect(leftPose).toMatchObject({ headPose: 'Left', distracted: true });
  const rightPose = evaluateHeadPoseAndGaze(makeLandmarks({ noseShiftX: 0.09, aspect: 16 / 9 }), emptyScores, undefined, 16 / 9);
  expect(rightPose).toMatchObject({ headPose: 'Right', distracted: true });
  const downPose = evaluateHeadPoseAndGaze(makeLandmarks({ noseDropY: 0.09, aspect: 16 / 9 }), emptyScores, undefined, 16 / 9);
  expect(downPose).toMatchObject({ headPose: 'Down/Side', distracted: true });

  // Gaze cues alone still qualify distraction when head is Forward.
  const gazeScores = new Map([['eyeLookInLeft', 0.72], ['eyeLookOutRight', 0.72]]);
  const gazeDistracted = evaluateHeadPoseAndGaze(openLandmarks, gazeScores, undefined, 16 / 9);
  expect(gazeDistracted).toMatchObject({ headPose: 'Forward', distracted: true });
});

test('object/action fusion separates active phone, eating, drinking from presence and emits Normal', () => {
  const landmarks = makeLandmarks();
  const approaches = new ApproachTracker();

  // Unused phone on dashboard (no hand near phone) -> phoneUse false, Normal state.
  const unusedPhone = evaluateObjectInteractions(
    landmarks,
    [{ x: 0.2, y: 0.85 }],
    [{ classId: 67, score: 0.85, box: [0.8, 0.7, 0.9, 0.9] }],
    approaches,
    100,
  );
  expect(unusedPhone.availability.phoneUse).toBe(true);
  expect(unusedPhone.positive.phoneUse).toBe(false);
  expect(summarizeDriverState(true, unusedPhone.positive)).toEqual({ driverState: 'Normal', activeStates: ['Normal'] });

  // Active phone holding near face/ear -> Using Phone.
  const activePhone = evaluateObjectInteractions(
    landmarks,
    [{ x: 0.37, y: 0.42 }],
    [{ classId: 67, score: 0.88, box: [0.33, 0.36, 0.41, 0.50] }],
    approaches,
    200,
  );
  expect(activePhone.positive.phoneUse).toBe(true);
  expect(summarizeDriverState(true, activePhone.positive)).toMatchObject({ driverState: 'Using Phone' });

  // Drinking: hand holding bottle approaches mouth (frame 1 outside, frame 2 near mouth).
  evaluateObjectInteractions(
    landmarks,
    [{ x: 0.52, y: 0.78 }],
    [{ classId: 39, score: 0.82, box: [0.47, 0.68, 0.56, 0.86] }],
    approaches,
    1000,
  );
  const drinking = evaluateObjectInteractions(
    landmarks,
    [{ x: 0.51, y: 0.60 }],
    [{ classId: 39, score: 0.84, box: [0.47, 0.52, 0.55, 0.70] }],
    approaches,
    1360,
  );
  expect(drinking.positive.drinking).toBe(true);
  expect(drinking.positive.eating).toBe(false);
  expect(summarizeDriverState(true, drinking.positive)).toMatchObject({ driverState: 'Drinking' });

  // Eating: hand holding food (banana/sandwich) approaches mouth.
  approaches.clear();
  evaluateObjectInteractions(
    landmarks,
    [{ x: 0.50, y: 0.76 }],
    [{ classId: 46, score: 0.81, box: [0.46, 0.70, 0.54, 0.82] }],
    approaches,
    2000,
  );
  const eating = evaluateObjectInteractions(
    landmarks,
    [{ x: 0.50, y: 0.56 }],
    [{ classId: 46, score: 0.86, box: [0.46, 0.51, 0.54, 0.62] }],
    approaches,
    2360,
  );
  expect(eating.positive.eating).toBe(true);
  expect(eating.positive.drinking).toBe(false);
  expect(summarizeDriverState(true, eating.positive)).toMatchObject({ driverState: 'Eating' });

  // Empty hand near mouth (no object) -> neither eating nor drinking -> Normal.
  approaches.clear();
  const emptyHand = evaluateObjectInteractions(landmarks, [{ x: 0.50, y: 0.55 }], [], approaches, 3000);
  expect(emptyHand.positive).toEqual({ phoneUse: false, eating: false, drinking: false });
  expect(summarizeDriverState(true, emptyHand.positive)).toEqual({ driverState: 'Normal', activeStates: ['Normal'] });
});

test('local-live runtime never silently defaults to synthetic fixtures and D03 HUD reflects telemetry', () => {
  expect(isLocalLiveMode({ RAFIQ_MODE: 'local-live' })).toBe(true);
  expect(isLocalLiveMode({ RAFIQ_MODE: 'local-fixture' })).toBe(false);
  expect(monitoringFixtureEnabled({ RAFIQ_MODE: 'local-live', RAFIQ_MONITORING_FIXTURE: '1' })).toBe(false);
  expect(monitoringFixtureEnabled({ RAFIQ_MODE: 'local-fixture', RAFIQ_MONITORING_FIXTURE: '1' })).toBe(true);

  const policy = createWarningPolicy();
  const baseCues = {
    feedUsable: true,
    availability: { drowsiness: true, distraction: true, phoneUse: true, eating: true, drinking: true },
    positive: {},
    confidence: 0.9,
    telemetry: {
      driverState: 'Normal' as const,
      activeStates: ['Normal' as const],
      ear: 0.312,
      leftEar: 0.31,
      rightEar: 0.314,
      blinkRatePerMin: 12.5,
      blinkCount: 3,
      headPose: 'Forward' as const,
      detector: 'yolox' as const,
    },
  };
  policy.ingest({ frameId: 1, capturedAtMs: 0, generation: 0, cues: baseCues });
  const quietHud = deriveLiveHudState({ snapshot: policy.snapshot(), cues: baseCues, fixture: false, audioEnabled: true });
  expect(quietHud).toEqual({
    driverState: 'Normal',
    earDisplay: '0.312',
    blinkRateDisplay: '12.5 blinks/min',
    headPoseDisplay: 'Forward',
    confidenceDisplay: '90%',
    detectorDisplay: 'YOLOX-Nano + MediaPipe CPU',
    audioDisplay: 'On (session alerts enabled)',
  });

  const fallbackHud = deriveLiveHudState({
    snapshot: policy.snapshot(),
    cues: { ...baseCues, telemetry: { ...baseCues.telemetry, detector: 'nanodet' } },
    fixture: false,
    audioEnabled: false,
  });
  expect(fallbackHud.detectorDisplay).toBe('NanoDet (fallback)');
  expect(fallbackHud.audioDisplay).toBe('Off (muted)');

  policy.forceObservationLoss(500);
  const lossHud = deriveLiveHudState({ snapshot: policy.snapshot(), cues: null, fixture: false, audioEnabled: false });
  expect(lossHud.driverState).toBe('Observation Lost');
  expect(lossHud.earDisplay).toBe('Unavailable');
  expect(lossHud.headPoseDisplay).toBe('Unavailable');
  expect(lossHud.confidenceDisplay).toBe('Unavailable');

  // Recovering warning hysteresis: real worker cues with Normal confidence (0.9) and no active drowsiness score must not show 90%.
  const hysteresisHud = deriveLiveHudState({
    snapshot: {
      ...policy.snapshot(),
      paused: false,
      pauseReason: null,
      viewUsable: true,
      classes: [
        { behavior: 'drowsiness', available: true, positive: false, dwellMs: 2100, level: 1, incidentId: 'inc-1' },
        { behavior: 'distraction', available: true, positive: false, dwellMs: 0, level: 0, incidentId: null },
        { behavior: 'phoneUse', available: true, positive: false, dwellMs: 0, level: 0, incidentId: null },
        { behavior: 'eating', available: true, positive: false, dwellMs: 0, level: 0, incidentId: null },
        { behavior: 'drinking', available: true, positive: false, dwellMs: 0, level: 0, incidentId: null },
      ],
    },
    cues: { ...baseCues, confidenceByBehavior: {} },
    fixture: false,
    audioEnabled: false,
  });
  expect(hysteresisHud.driverState).toBe('Drowsy');
  expect(hysteresisHud.confidenceDisplay).toBe('0%');
});

test('local records accept the 64-character cpu-v1 bundle digest as the session model version', () => {
  // Live sessions pin versions.model to the bundle SHA-256; the server and session contract allow 64 characters.
  const versions = { catalog: 'rafiq-phase2-catalog-1', model: bundlePin.sha256, policy: 'rafiq-phase2-policy-1' };
  expect(versions.model).toHaveLength(64);
  const sessionId = randomUUID();
  const interval = makeObservationInterval({ sessionId, versions }, 0, 1_000, 'usable', ['drowsiness', 'distraction']);
  expect(parseLocalItem(JSON.parse(JSON.stringify(interval)))).toEqual(interval);
  expect(() => makeObservationInterval({ sessionId, versions: { ...versions, model: 'a'.repeat(65) } }, 0, 1_000, 'usable', []))
    .toThrow('Invalid local item envelope');
});

async function installSyntheticCamera(page: Page) {
  await page.addInitScript(() => {
    const originalContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (args[0] === '2d' && this.width === 160 && this.height === 120) {
        return {
          drawImage() {},
          getImageData() {
            const data = new Uint8ClampedArray(160 * 120 * 4);
            for (let index = 0; index < data.length; index += 4) {
              const shade = (index / 4) % 2 === 0 ? 200 : 40;
              data[index] = shade; data[index + 1] = shade; data[index + 2] = shade; data[index + 3] = 255;
            }
            return { data, width: 160, height: 120 };
          },
        };
      }
      return (originalContext as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext;
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'videoinput', deviceId: 'synthetic-integrated-camera', label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      return canvas.captureStream(12);
    };
  });
}

async function routeMonitoringApi(page: Page, origin: string) {
  const api = 'https://accounts.example.test/api/v1';
  const headers = { ...corsHeaders, 'access-control-allow-origin': origin };
  const sessions = new Map<string, Record<string, unknown>>();
  const sessionDevices = new Map<string, string>();
  const sessionModes = new Map<string, string>();
  const admissions: Array<Record<string, unknown>> = [];
  const syncedItems: Array<{ itemId: string; kind: string; schemaVersion: string; endMs: number | null; payload: string }> = [];
  const finalizations: Array<Record<string, unknown>> = [];
  await page.route(api + '/**', async (route: Route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers, body: '' });
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/v1/account') return route.fulfill({ headers, json: { accountId: 'acc-hud', status: 'active', verified: true } });
    if (path === '/api/v1/account/workspace') {
      return route.fulfill({ headers, json: { destination: 'dashboard', accountId: 'acc-hud', acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/readiness') {
      return route.fulfill({ headers, json: { destination: 'readiness', accountId: 'acc-hud', acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/session-context') {
      const sid = url.searchParams.get('sessionId') ?? '';
      return route.fulfill({ headers, json: {
        destination: url.searchParams.get('destination'), accountId: 'acc-hud',
        acceptedVersion: 'controlled-use-1', sessionId: sid,
        deviceId: sessionDevices.get(sid), state: sessions.get(sid)?.state ?? 'active',
        ...(sessionModes.has(sid) ? { operatingMode: sessionModes.get(sid) } : {}),
      } });
    }
    if (path === '/api/v1/account/preferences') {
      return route.fulfill({ headers, json: { cameraDeviceId: 'synthetic-integrated-camera', warningAudio: false, warningVisibility: 'default' } });
    }
    if (path === '/api/v1/recording-consent') {
      return route.fulfill({ headers, json: {
        revision: 'consent-0',
        settings: { enabled: false, behaviors: [], preSeconds: 3, postSeconds: 3 },
        catalog: { version: 'phase-1-fixture-1', behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction' } },
      } });
    }
    if (path === '/api/v1/device-keys' && route.request().method() === 'PUT') {
      return route.fulfill({ headers, json: route.request().postDataJSON() });
    }
    if (path === '/api/v1/device-keys/unwrap' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { wrappedKey: string };
      return route.fulfill({ headers, json: { dataKey: createHash('sha256').update(body.wrappedKey).digest('base64url') } });
    }
    const match = /^\/api\/v1\/sessions\/([0-9a-f-]+)(\/(?:sync|finalization))?$/i.exec(path);
    if (match) {
      const sid = match[1];
      if (route.request().method() === 'PUT' && !match[2]) {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        sessionDevices.set(sid, String(body.deviceId ?? ''));
        const readiness = body.readiness as { operatingMode?: string } | undefined;
        if (readiness?.operatingMode) sessionModes.set(sid, readiness.operatingMode);
        admissions.push(body);
        const rec = {
          sessionId: sid, startedAt: body.startedAt, endedAt: null,
          state: 'active', analyticsState: 'pending', lastDurableObservationMs: null, versions: body.versions,
        };
        sessions.set(sid, rec);
        return route.fulfill({ status: 201, headers, json: rec });
      }
      if (route.request().method() === 'PUT' && match[2] === '/sync') {
        const body = route.request().postDataJSON() as {
          items?: Array<{ itemId: string; kind: string; schemaVersion: string; endMs: number | null; payload: string }>;
        };
        syncedItems.push(...(body.items ?? []));
        return route.fulfill({ headers, json: {
          sessionId: sid,
          receipts: (body.items ?? []).map((item) => ({ itemId: item.itemId, status: 'committed', detail: null, durableAt: new Date().toISOString() })),
        } });
      }
      if (route.request().method() === 'PUT' && match[2] === '/finalization') {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        finalizations.push(body);
        const rec = { ...sessions.get(sid), state: 'ended', endedAt: body.endedAt, finalizationKind: 'normal' };
        sessions.set(sid, rec);
        return route.fulfill({ headers, json: rec });
      }
      if (route.request().method() === 'GET' && !match[2]) {
        const rec = sessions.get(sid);
        return rec ? route.fulfill({ headers, json: rec }) : route.fulfill({ status: 404, headers, json: { code: 'resource_unavailable' } });
      }
    }
    return route.fulfill({ status: 200, headers, json: {} });
  });
  return { admissions, syncedItems, finalizations };
}

test('D03 HUD renders live telemetry, audio alert toggle, and observation-loss recovery in browser', async ({ page }) => {
  test.skip(!localOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'd03hud');
  await installSyntheticCamera(page);
  await routeMonitoringApi(page, localOrigin!);

  const main = page.getByRole('main');
  await page.goto(localOrigin! + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false');
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);

  const telemetry = main.locator('.live-telemetry');
  await expect(telemetry.getByRole('heading', { name: 'Live driver telemetry' })).toBeVisible();
  await expect(telemetry).toContainText('Driver state');
  await expect(telemetry).toContainText('Eye Aspect Ratio (EAR)');
  await expect(telemetry).toContainText('Head Pose');
  await expect(telemetry).toContainText('Confidence');
  await expect(telemetry).toContainText('Normal');

  const audioButton = main.getByRole('button', { name: 'Enable audio alerts' });
  // Sample the actual signal reaching the speakers, even in headless Chromium.
  const signal = await page.evaluateHandle(() => {
    const result = { peaks: 0 };
    const connect = GainNode.prototype.connect;
    GainNode.prototype.connect = function (this: GainNode, target: AudioNode) {
      if (target === this.context.destination) {
        const analyser = this.context.createAnalyser();
        analyser.fftSize = 16384;
        Reflect.apply(connect, this, [analyser]);
        const samples = new Float32Array(analyser.fftSize);
        const timer = setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          if (samples.some(value => Math.abs(value) > 0.005)) {
            result.peaks++;
            clearInterval(timer);
          }
        }, 20);
        setTimeout(() => clearInterval(timer), 1500);
      }
      return Reflect.apply(connect, this, [target]);
    } as typeof connect;
    return result;
  });
  await expect(audioButton).toHaveAttribute('aria-pressed', 'false');
  await audioButton.click();
  await expect(main.getByRole('button', { name: 'Mute audio alerts' })).toHaveAttribute('aria-pressed', 'true');

  await main.getByRole('button', { name: 'Synthetic drowsiness', exact: true }).click();
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Drowsy', { timeout: 6_000 });
  await expect(main.locator('.live-status')).toContainText(/Warning: Drowsiness/);
  await expect.poll(() => signal.evaluate(s => s.peaks)).toBeGreaterThan(0);
  await main.getByRole('button', { name: 'Mute audio alerts' }).click();
  await expect(main.locator('.live-status')).toContainText('Stronger warning', { timeout: 6000 });
  expect(await signal.evaluate(s => s.peaks)).toBe(1);
  const before = await signal.evaluate(s => s.peaks);
  await audioButton.click();
  await expect.poll(() => signal.evaluate(s => s.peaks), { timeout: 1000 }).toBeGreaterThan(before);

  await main.getByRole('button', { name: 'Synthetic feed loss', exact: true }).click();
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Observation Lost');
  await main.getByRole('button', { name: 'Quiet view', exact: true }).click();
  await main.getByRole('button', { name: 'Resume monitoring' }).click();
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal');
});

type HarnessMode = 'normal' | 'drowsy' | 'covered';
type LiveVisionHarness = {
  mode: HarnessMode;
  initialized: number;
  initFailures: number;
  realViews: number;
  scriptedObservations: number;
  realObservations: number;
  realDetector: string | null;
  realObjects: boolean;
  coveredReplies: Array<{ feedUsable: boolean; objects: boolean; detector: string | null }>;
};

async function signInLocalLive(page: Page, origin: string) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = encode({ alg: 'RS256', typ: 'JWT', kid: 'synthetic', cat: 'cl_B7d4PD111AAA' }) + '.' + encode({
    sub: 'user_locallive', sid: 'sess_locallive', iss: 'https://clerk.example.test', azp: origin,
    iat: now, nbf: now - 10, exp: now + 600, sts: 'active',
  });
  const token = data + '.' + sign('RSA-SHA256', Buffer.from(data), process.env.RAFIQ_LOCAL_CLERK_KEY!).toString('base64url');
  await page.context().addCookies([
    { url: origin, name: '__session', value: token },
    { url: origin, name: '__client_uat', value: String(now) },
  ]);
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.addInitScript(({ token }) => {
    const session = {
      id: 'sess_locallive', status: 'active', getToken: async () => token,
      lastActiveToken: { jwt: { claims: { sub: 'user_locallive', sid: 'sess_locallive', sts: 'active' } } },
    };
    const resources = {
      client: { sessions: [session] }, session, organization: null,
      user: { id: 'user_locallive', deleteSelfEnabled: false, primaryEmailAddress: { id: 'idn', emailAddress: 'driver@example.test' } },
    };
    Object.defineProperty(window, 'Clerk', {
      value: {
        loaded: true, ...resources, __internal_lastEmittedResources: resources,
        on(event: string, listener: (s: string) => void) { if (event === 'status') queueMicrotask(() => listener('ready')); },
        off() {},
        addListener(listener: (r: object) => void) { queueMicrotask(() => listener(resources)); return () => {}; },
      },
    });
  }, { token });
}

/**
 * Supplies a synthetic textured camera stream and wraps the real vision worker.
 * Initialization and D02 framing checks always run in the real cpu-v1 worker. Because no real face is
 * available in CI, framing replies and per-frame D03 cues are scripted from `__rafiqVisionHarness.mode`,
 * while sampled live frames still go to the real worker. In `covered` mode the canvas turns black and
 * every frame is passed through so the real worker's own dark-frame result drives observation loss.
 */
async function installLiveVisionHarness(page: Page) {
  await page.addInitScript(() => {
    type Reply = { id: number; result?: unknown; failed?: true; reason?: string };
    type Request = { id: number; type: string; bitmap?: ImageBitmap };
    type Observation = { feedUsable: boolean; completed: { objects: boolean }; telemetry?: { detector?: string } };
    const harness = {
      mode: 'normal', initialized: 0, initFailures: 0, realViews: 0, scriptedObservations: 0,
      realObservations: 0, realDetector: null as string | null, realObjects: false,
      coveredReplies: [] as Array<{ feedUsable: boolean; objects: boolean; detector: string | null }>,
    };
    Object.defineProperty(window, '__rafiqVisionHarness', { value: harness });

    const originalContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      // camera-readiness samples a 160x120 canvas; report a usable textured, evenly lit image unless covered.
      if (args[0] === '2d' && this.width === 160 && this.height === 120) {
        return {
          drawImage() {},
          getImageData() {
            const data = new Uint8ClampedArray(160 * 120 * 4);
            for (let index = 0; index < data.length; index += 4) {
              const shade = harness.mode === 'covered' ? 0 : (index / 4) % 2 === 0 ? 200 : 40;
              data[index] = shade; data[index + 1] = shade; data[index + 2] = shade; data[index + 3] = 255;
            }
            return { data, width: 160, height: 120 };
          },
        };
      }
      return (originalContext as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext;
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'videoinput', deviceId: 'synthetic-integrated-camera', label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const context = canvas.getContext('2d')!;
      let tick = 0;
      const paint = () => {
        tick += 1;
        if (harness.mode === 'covered') {
          context.fillStyle = '#000';
          context.fillRect(0, 0, canvas.width, canvas.height);
          return;
        }
        for (let y = 0; y < canvas.height; y += 40) {
          for (let x = 0; x < canvas.width; x += 40) {
            const shade = 40 + ((x * 7 + y * 13 + tick * 29) % 180);
            context.fillStyle = `rgb(${shade},${shade},${shade})`;
            context.fillRect(x, y, 40, 40);
          }
        }
      };
      paint();
      window.setInterval(paint, 50);
      return canvas.captureStream(20);
    };

    function scripted(id: number): Reply {
      const drowsy = harness.mode === 'drowsy';
      return { id, result: {
        completed: { hands: true, objects: true },
        feedUsable: true,
        availability: { drowsiness: true, distraction: true, phoneUse: true, eating: true, drinking: true },
        positive: { drowsiness: drowsy, distraction: false, phoneUse: false, eating: false, drinking: false },
        confidence: drowsy ? 0.86 : 0.9,
        confidenceByBehavior: drowsy ? { drowsiness: 0.86 } : {},
        scoresByBehavior: {
          drowsiness: drowsy ? 0.86 : 0.12,
          distraction: 0.08,
          phoneUse: 0,
          eating: 0,
          drinking: 0,
        },
        telemetry: {
          driverState: drowsy ? 'Drowsy' : 'Normal', activeStates: [drowsy ? 'Drowsy' : 'Normal'],
          ear: drowsy ? 0.142 : 0.312, leftEar: drowsy ? 0.14 : 0.31, rightEar: drowsy ? 0.144 : 0.314,
          blinkRatePerMin: 12.5, blinkCount: 3, headPose: 'Forward', detector: harness.realDetector ?? 'yolox',
        },
      } };
    }

    const NativeWorker = window.Worker;
    class HarnessWorker extends NativeWorker {
      private handler: ((event: { data: Reply }) => void) | null = null;
      private readonly kinds = new Map<number, string>();
      private probing = false;
      private lastProbe = -Infinity;

      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (event: MessageEvent<Reply>) => {
          const reply = event.data;
          const kind = this.kinds.get(reply.id);
          this.kinds.delete(reply.id);
          if (kind === 'initialize') {
            if (reply.failed) harness.initFailures += 1;
            else harness.initialized += 1;
          } else if (kind === 'view') {
            harness.realViews += 1;
            if (!reply.failed) {
              this.deliver({ id: reply.id, result: harness.mode !== 'covered' });
              return;
            }
          } else if (kind === 'probe' || kind === 'observe') {
            if (!reply.failed && reply.result) {
              const observation = reply.result as Observation;
              harness.realObservations += 1;
              harness.realDetector = observation.telemetry?.detector ?? harness.realDetector;
              harness.realObjects ||= observation.completed.objects;
              if (kind === 'observe') {
                harness.coveredReplies.push({
                  feedUsable: observation.feedUsable, objects: observation.completed.objects,
                  detector: observation.telemetry?.detector ?? null,
                });
              }
            }
            if (kind === 'probe') {
              this.probing = false;
              return;
            }
          }
          this.deliver(reply);
        });
      }

      get onmessage() { return this.handler as unknown as Worker['onmessage']; }
      set onmessage(value: Worker['onmessage']) { this.handler = value as unknown as typeof this.handler; }

      private deliver(reply: Reply) {
        this.handler?.({ data: reply });
      }

      postMessage(message: Request, transfer?: Transferable[] | StructuredSerializeOptions) {
        const list = (Array.isArray(transfer) ? transfer : []) as Transferable[];
        if (message?.type === 'observe') {
          if (harness.mode === 'covered') {
            this.kinds.set(message.id, 'observe');
            super.postMessage(message, list);
            return;
          }
          harness.scriptedObservations += 1;
          const now = performance.now();
          if (!this.probing && now - this.lastProbe >= 400) {
            this.probing = true;
            this.lastProbe = now;
            this.kinds.set(message.id, 'probe');
            super.postMessage(message, list);
          } else {
            message.bitmap?.close();
          }
          const id = message.id;
          window.setTimeout(() => this.deliver(scripted(id)), 5);
          return;
        }
        if (message?.type === 'initialize' || message?.type === 'view') this.kinds.set(message.id, message.type);
        super.postMessage(message, list);
      }
    }
    window.Worker = HarnessWorker as unknown as typeof Worker;
  });
}

function harnessState(page: Page) {
  return page.evaluate(() => (window as unknown as { __rafiqVisionHarness: LiveVisionHarness }).__rafiqVisionHarness);
}

async function setHarnessMode(page: Page, mode: HarnessMode) {
  await page.evaluate((next) => {
    (window as unknown as { __rafiqVisionHarness: LiveVisionHarness }).__rafiqVisionHarness.mode = next;
  }, mode);
}

async function capturePlaintextLocalItems(page: Page) {
  const captured: Array<Record<string, unknown>> = [];
  await page.exposeFunction('__rafiqRecordPlaintextLocalItem', (text: string) => {
    captured.push(JSON.parse(text) as Record<string, unknown>);
  });
  await page.addInitScript(() => {
    const record = (window as unknown as { __rafiqRecordPlaintextLocalItem: (text: string) => void }).__rafiqRecordPlaintextLocalItem;
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = (algorithm, key, data) => {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const text = new TextDecoder().decode(bytes);
      if (text.startsWith('{')) void record(text);
      return encrypt(algorithm, key, data);
    };
  });
  return captured;
}

async function startLocalLiveSession(page: Page, options: { supervised?: boolean } = {}) {
  const origin = localLiveOrigin!;
  await signInLocalLive(page, origin);
  const plaintextItems = await capturePlaintextLocalItems(page);
  await installLiveVisionHarness(page);
  const api = await routeMonitoringApi(page, origin);

  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await expect(main.getByText('Synthetic fixture only')).toHaveCount(0);
  await expect(main.getByText('Monitoring files verified.')).toBeVisible({ timeout: 25_000 });
  await expect(main.getByText('Monitoring initialized on this device.')).toBeVisible({ timeout: 45_000 });
  expect(await harnessState(page)).toMatchObject({ initialized: 1, initFailures: 0 });

  if (options.supervised) {
    await main.getByRole('radio', { name: 'Supervised (live Emergency Mode)' }).check();
    await main.getByRole('button', { name: 'Authorize supervisor' }).click();
    await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  }
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('#camera-view-state')).toContainText('Camera view is usable.', { timeout: 15_000 });
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 });
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  return { main, api, plaintextItems };
}

test('local-live mode rejects synthetic fixtures and verifies cpu-v1 bundle in D02', async ({ page }) => {
  test.skip(!localLiveOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires a local-live Next.js server.');
  const origin = localLiveOrigin!;
  await signInLocalLive(page, origin);
  await installSyntheticCamera(page);
  await routeMonitoringApi(page, origin);

  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await expect(main.getByText('Synthetic fixture only')).toHaveCount(0);
  await expect(main.getByText('Monitoring files verified.')).toBeVisible({ timeout: 25_000 });
  await expect(main.getByText('Monitoring initialized on this device.')).toBeVisible({ timeout: 30_000 });
});

test('local-live D02 hands the cpu-v1 worker and stream to D03 for live telemetry, loss pause, resume and end', async ({ page }) => {
  test.skip(!localLiveOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires a local-live Next.js server.');
  test.setTimeout(150_000);
  const { main, api, plaintextItems } = await startLocalLiveSession(page);

  // D02 framed the view through the real worker and pinned the verified bundle in the admitted session.
  const afterAdmission = await harnessState(page);
  expect(afterAdmission.realViews).toBeGreaterThanOrEqual(1);
  expect(api.admissions).toHaveLength(1);
  expect((api.admissions[0].versions as { model: string }).model).toBe(bundlePin.sha256);
  expect((api.admissions[0].readiness as { operatingMode: string }).operatingMode).toBe('stationary');

  // D03 consumed the handed-off client and stream: live analysis, no synthetic injection.
  const telemetry = main.locator('.live-telemetry');
  const state = main.locator('.session-state');
  await expect(telemetry.getByRole('heading', { name: 'Live driver telemetry' })).toBeVisible({ timeout: 15_000 });
  await expect(main.getByRole('heading', { name: 'Synthetic cue injection' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: /^Synthetic / })).toHaveCount(0);
  await expect(main.getByText('Synthetic cue fixture only', { exact: false })).toHaveCount(0);
  await expect(state).toContainText('On-device camera analysis');
  await expect(main.locator('video')).toHaveCount(1);

  for (const label of ['Driver state', 'Eye Aspect Ratio (EAR)', 'Blink rate', 'Head Pose', 'Confidence', 'Object detector']) {
    await expect(telemetry.getByRole('term').filter({ hasText: label })).toHaveCount(1);
  }
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal', { timeout: 15_000 });
  await expect(telemetry).toContainText('0.312');
  await expect(telemetry).toContainText('Forward');
  await expect(telemetry).toContainText('90%');

  // Sampled live frames reached the real worker, which reports its own detector backend.
  await expect.poll(async () => (await harnessState(page)).realObservations, { timeout: 30_000 }).toBeGreaterThan(0);
  const live = await harnessState(page);
  expect(live.realDetector).toBe('yolox');
  expect(live.realObjects).toBe(true);
  await expect(telemetry).toContainText('YOLOX-Nano + MediaPipe CPU');

  // Audio alerts toggle and the Live state row follows.
  await expect(state).toContainText('Off (muted)');
  await main.getByRole('button', { name: 'Enable audio alerts' }).click();
  await expect(main.getByRole('button', { name: 'Mute audio alerts' })).toHaveAttribute('aria-pressed', 'true');
  await expect(state).toContainText('On (session alerts enabled)');
  await main.getByRole('button', { name: 'Mute audio alerts' }).click();
  await expect(main.getByRole('button', { name: 'Enable audio alerts' })).toHaveAttribute('aria-pressed', 'false');
  await expect(state).toContainText('Off (muted)');

  // Sustained eye closure becomes a local warning.
  await setHarnessMode(page, 'drowsy');
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Drowsy', { timeout: 10_000 });
  await expect(main.locator('.live-status')).toContainText(/Warning: Drowsiness/, { timeout: 10_000 });
  await expect(telemetry).toContainText('0.142');

  // Covering the camera: the real worker rejects the dark frames, the warning clears and monitoring pauses.
  await setHarnessMode(page, 'covered');
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Observation Lost', { timeout: 10_000 });
  await expect(main.locator('.live-status')).toContainText('Observation-loss pause');
  await expect(main.locator('.live-status')).not.toContainText('Warning: Drowsiness');
  await expect(state).toContainText('Unusable feed; monitoring paused');
  await expect(telemetry).toContainText('Unavailable');
  const resume = main.getByRole('button', { name: 'Resume monitoring' });
  await expect(resume).toBeDisabled();
  // The real worker rejects dark frames before running any model (a frame already in flight may still be textured).
  await expect.poll(async () => (await harnessState(page)).coveredReplies
    .filter((reply) => !reply.objects).length, { timeout: 10_000 }).toBeGreaterThan(0);
  const covered = await harnessState(page);
  expect(covered.coveredReplies.every((reply) => !reply.feedUsable && reply.detector === 'yolox')).toBe(true);
  await page.waitForTimeout(1_000);
  await expect(resume).toBeDisabled();

  // Uncovering restores the view, but monitoring stays paused until the driver resumes.
  await setHarnessMode(page, 'normal');
  await expect(resume).toBeEnabled({ timeout: 10_000 });
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Observation Lost');
  await expect(main.locator('.live-status')).toContainText('Observation-loss pause');
  await resume.click();
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal', { timeout: 10_000 });
  await expect(main.locator('.live-status')).toContainText('Quiet');

  // End session is available in local-live and finalizes with committed required records.
  await main.getByRole('button', { name: 'End session' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(page).toHaveURL(/\/account\/summary\?session=/, { timeout: 30_000 });
  expect(api.finalizations).toHaveLength(1);
  expect(api.finalizations[0]).toMatchObject({ kind: 'normal' });
  const requiredIds = api.finalizations[0].requiredItemIds as string[];
  expect(requiredIds.length).toBeGreaterThan(0);

  // Every usable observationInterval is backed by exact 250 ms What-If measurement batches.
  const syncedMeasurements = api.syncedItems.filter((item) => item.kind === 'measurement');
  expect(syncedMeasurements.length).toBeGreaterThan(0);
  for (const item of syncedMeasurements) {
    expect(item.endMs).toBeNull();
    expect(item.payload.length).toBeLessThanOrEqual(8192);
    expect(requiredIds).toContain(item.itemId);
  }
  const intervals = plaintextItems
    .filter((item) => item.kind === 'observationInterval' && requiredIds.includes(String(item.itemId)))
    .map((item) => ({
      startMs: Number(item.startMs),
      endMs: Number(item.endMs),
      status: String(item.status),
      behaviors: (item.observableBehaviors as string[]) ?? [],
    }));
  const measurements = plaintextItems
    .filter((item) => item.kind === 'measurement' && requiredIds.includes(String(item.itemId)));
  expect(measurements.length).toBeGreaterThan(0);
  const expectedTicksByBehavior = new Map<string, number[]>();
  for (const interval of intervals) {
    if (interval.status !== 'usable') continue;
    const firstTick = Math.ceil(interval.startMs / 250) * 250;
    for (const behavior of interval.behaviors) {
      const list = expectedTicksByBehavior.get(behavior) ?? [];
      for (let tick = firstTick; tick < interval.endMs; tick += 250) list.push(tick);
      expectedTicksByBehavior.set(behavior, list);
    }
  }
  const recordedTicksByBehavior = new Map<string, number[]>();
  const codeToBehavior: Record<string, string> = {
    drowsinessScore: 'drowsiness',
    distractionScore: 'distraction',
    phoneUseScore: 'phoneUse',
    eatingScore: 'eating',
    drinkingScore: 'drinking',
  };
  for (const item of measurements) {
    expect(item.seriesVersion).toBe('local-live-what-if-series-v1');
    const samples = item.samples as Array<{ atMs: number; code: string; value: number; unit: string }>;
    let prev = -1;
    for (const sample of samples) {
      expect(sample.atMs).toBeGreaterThan(prev);
      expect(sample.atMs % 250).toBe(0);
      expect(sample.unit).toBe('score');
      prev = sample.atMs;
      const behavior = codeToBehavior[sample.code];
      expect(behavior).toBeTruthy();
      const list = recordedTicksByBehavior.get(behavior) ?? [];
      list.push(sample.atMs);
      recordedTicksByBehavior.set(behavior, list);
    }
  }
  for (const [behavior, expectedTicks] of expectedTicksByBehavior) {
    expect((recordedTicksByBehavior.get(behavior) ?? []).sort((a, b) => a - b)).toEqual(expectedTicks.sort((a, b) => a - b));
  }
});

test('local-live passive supervised motion hides telemetry while warnings stay visible', async ({ page }) => {
  test.skip(!localLiveOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires a local-live Next.js server.');
  test.setTimeout(150_000);
  const { main, api } = await startLocalLiveSession(page, { supervised: true });
  expect((api.admissions[0].readiness as { operatingMode: string }).operatingMode).toBe('supervised');

  const telemetry = main.locator('.live-telemetry');
  const status = main.locator('.live-status');
  await expect(main.getByRole('heading', { name: 'Emergency Mode' })).toBeVisible({ timeout: 15_000 });
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal', { timeout: 15_000 });

  await setHarnessMode(page, 'drowsy');
  await expect(status).toContainText(/Warning: Drowsiness/, { timeout: 10_000 });

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rafiq-fixture-motion', { detail: true })));
  await expect(main.getByText('Passive supervised presentation.', { exact: false })).toBeVisible();
  await expect(telemetry).toHaveCount(0);
  await expect(main.locator('.session-state')).toHaveCount(0);
  await expect(main.getByRole('button', { name: /audio alerts/ })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'End session' })).toHaveCount(0);
  await expect(status).toBeVisible();
  await expect(status).toContainText(/Warning: Drowsiness/);
  await expect(status.locator('.warning-cue')).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rafiq-fixture-motion', { detail: false })));
  await expect(telemetry).toBeVisible();
  await expect(main.getByRole('button', { name: 'End session' })).toBeVisible();
});

/** An ended camera session whose analytics nobody has requested, as the API reports it after End session. */
async function openEndedSummary(page: Page, start: (route: Route, ready: () => void) => Promise<void>) {
  const origin = localLiveOrigin!;
  const sessionId = randomUUID();
  const starts: Array<{ key?: string; body: unknown }> = [];
  const headers = { ...corsHeaders, 'access-control-allow-origin': origin };
  let analytics: Record<string, unknown> = {
    state: 'unavailable', reason: 'No validated R output is available for this session.', result: null,
  };
  await signInLocalLive(page, origin);
  await routeMonitoringApi(page, origin);
  await page.route('https://accounts.example.test/api/v1/sessions/' + sessionId + '**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers, body: '' });
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/sync')) return route.fulfill({ headers, json: { sessionId, receipts: [], durableItemIds: ['one'] } });
    if (!path.endsWith('/analytics')) return route.fulfill({ headers, json: {
      sessionId, startedAt: '2026-12-15T07:38:31.000Z', endedAt: '2026-12-15T07:39:43.000Z',
      state: 'ended', analyticsState: 'pending', lastDurableObservationMs: 72_000, finalizationKind: 'normal',
      versions: { catalog: 'rafiq-phase2-catalog-1', model: bundlePin.sha256, policy: 'rafiq-phase2-policy-1' },
    } });
    if (request.method() === 'GET') return route.fulfill({ headers, json: analytics });
    starts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
    return start(route, () => { analytics = readyAnalytics(sessionId); });
  });
  await page.goto(origin + '/account/summary?session=' + sessionId);
  return { row: page.getByRole('region', { name: 'Session status' }).getByRole('listitem').nth(1), sessionId, starts };
}

test('local-live D05 starts analytics for an ended session and opens its details when ready', async ({ page }) => {
  test.skip(!localLiveOrigin, 'Requires scripts/local-live-e2e.mjs');
  let finish = () => {};
  const { row, sessionId, starts } = await openEndedSummary(page, (route, ready) => {
    finish = ready;
    return route.fulfill({
      status: 202, headers: { ...corsHeaders, 'access-control-allow-origin': localLiveOrigin!, 'Retry-After': '2' },
      json: {
        state: 'pending', reason: 'The calculation is queued.', result: null,
        job: { jobId: randomUUID(), state: 'queued' },
        statusPath: new URL(route.request().url()).pathname,
      },
    });
  });
  await expect(row).toContainText('Processing analytics');
  finish();
  await expect(page.getByRole('link', { name: 'Open session details' }))
    .toHaveAttribute('href', '/account/detail?session=' + sessionId, { timeout: 20_000 });
  expect(starts).toEqual([{ key: expect.stringMatching(/^[0-9a-f-]{36}$/), body: { schemaVersion: 1 } }]);
});

test('local-live D05 explains refused analytics and retries an interrupted start with the same request', async ({ page }) => {
  test.skip(!localLiveOrigin, 'Requires scripts/local-live-e2e.mjs');
  const responses = [
    { status: 503, code: 'account_unavailable' },
    { status: 413, code: 'analytics_input_too_large' },
  ];
  const { row, starts } = await openEndedSummary(page, (route) => {
    const { status, code } = responses.shift()!;
    return route.fulfill({
      status, headers: { ...corsHeaders, 'access-control-allow-origin': localLiveOrigin! }, json: { code },
    });
  });
  await expect(row).toContainText('Couldn’t check analytics status');
  await row.getByRole('button', { name: 'Check again' }).click();
  await expect(row).toContainText('Analytics unavailable');
  await expect(row).toContainText('This session has too many records to analyze.');
  expect(starts).toHaveLength(2);
  expect(starts[1].key).toBe(starts[0].key);
});

test('local-live D03 warnings and telemetry stay steady without motion under reduced motion', async ({ page }) => {
  test.skip(!localLiveOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires a local-live Next.js server.');
  test.setTimeout(150_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { main } = await startLocalLiveSession(page);
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);

  const telemetry = main.locator('.live-telemetry');
  const status = main.locator('.live-status');
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal', { timeout: 15_000 });
  await setHarnessMode(page, 'drowsy');
  await expect(status).toHaveAttribute('data-warning-level', '1', { timeout: 10_000 });

  const motion = await page.evaluate(() => [...document.querySelectorAll(
    '.live-status, .live-status *, .live-telemetry, .live-telemetry *',
  )].map((element) => {
    const style = getComputedStyle(element);
    return {
      transitions: style.transitionDuration.split(',').map((value) => value.trim()),
      animation: style.animationName,
    };
  }));
  expect(motion.length).toBeGreaterThan(10);
  for (const entry of motion) {
    expect(entry.transitions.every((value) => value === '0s')).toBe(true);
    expect(entry.animation).toBe('none');
  }
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);

  // The warning cue and telemetry hold steady across samples rather than flashing.
  for (let sample = 0; sample < 3; sample++) {
    await expect(status.locator('.warning-cue')).toBeVisible();
    await expect(status).toContainText(/Warning: Drowsiness/);
    await expect(telemetry).toHaveAttribute('data-driver-state', 'Drowsy');
    await expect(telemetry).toContainText('0.142');
    await page.waitForTimeout(400);
  }
});

test('browser vision worker falls back to verified NanoDet when YOLOX cannot initialize', async ({ page }) => {
  test.skip(!localOrigin, 'Requires the isolated local web fixture.');
  test.setTimeout(150_000);
  await page.addInitScript(() => {
    const flags = { breakYolo: false, replaced: 0 };
    Object.defineProperty(window, '__rafiqYoloFault', { value: flags });
    const NativeWorker = window.Worker;
    class FaultWorker extends NativeWorker {
      postMessage(message: { type?: string; assets?: Record<string, ArrayBuffer> }, transfer?: Transferable[] | StructuredSerializeOptions) {
        let next = message;
        if (flags.breakYolo && message?.type === 'initialize' && message.assets) {
          // An incompatible primary model; nanodet.onnx stays the verified bundle file.
          next = { ...message, assets: { ...message.assets, yoloModel: new Uint8Array([0, 1, 2, 3]).buffer } };
          flags.replaced += 1;
        }
        super.postMessage(next, (Array.isArray(transfer) ? transfer : []) as Transferable[]);
      }
    }
    window.Worker = FaultWorker as unknown as typeof Worker;
  });
  await page.goto(localOrigin! + '/vision/verification');
  const status = page.getByRole('status');
  const image = join(__dirname, 'fixtures', 'nanodet-phone.png');

  async function inspectWith(breakYolo: boolean) {
    await page.evaluate((value) => {
      (window as unknown as { __rafiqYoloFault: { breakYolo: boolean } }).__rafiqYoloFault.breakYolo = value;
    }, breakYolo);
    await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
    await expect(status).toHaveText(/^Initialized [0-9a-f]{64}$/, { timeout: 60_000 });
    await page.getByLabel('Reference image').setInputFiles([]);
    await page.getByLabel('Reference image').setInputFiles(image);
    await expect(status).toHaveText('Face, hand and object analysis completed', { timeout: 30_000 });
    const telemetry = JSON.parse(await page.getByTestId('vision-telemetry').innerText()) as { detector: string };
    const completed = JSON.parse(await page.getByTestId('vision-completed').innerText()) as { hands: boolean; objects: boolean };
    return { telemetry, completed };
  }

  const primary = await inspectWith(false);
  expect(primary.telemetry.detector).toBe('yolox');
  expect(primary.completed.objects).toBe(true);

  const fallback = await inspectWith(true);
  expect(await page.evaluate(() => (window as unknown as { __rafiqYoloFault: { replaced: number } }).__rafiqYoloFault.replaced)).toBe(1);
  expect(fallback.telemetry.detector).toBe('nanodet');
  expect(fallback.completed).toEqual({ hands: true, objects: true });
});
