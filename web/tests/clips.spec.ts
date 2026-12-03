import { expect, test } from '@playwright/test';
import {
  IncidentClipCapture, MAX_CLIP_BYTES, MAX_CLIP_DURATION_MS,
} from '../app/account/incident-clips';

const CLIP_ID = 'incident-1';
const CONSENT = 'consent-1';

let clock = 0;
let scheduled: Array<{ id: number; delay: number; callback: () => void }> = [];
let nextTimerId = 1;

class FakeMediaStream {
  constructor(private tracks: unknown[]) {}
  getVideoTracks() { return this.tracks; }
  getAudioTracks() { return []; }
}

const created: FakeMediaRecorder[] = [];

class FakeMediaRecorder {
  static isTypeSupported() { return true; }
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(readonly stream: unknown) {
    created.push(this);
  }

  start() { this.state = 'recording'; }

  stop() {
    if (this.state === 'inactive') return;
    // Defer the stop event so overlapping triggers can race, as they do with a real recorder.
    queueMicrotask(() => {
      this.state = 'inactive';
      this.onstop?.();
    });
  }

  emit(bytes: number) {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) });
  }
}

const originalPerformanceNow = performance.now;

function installFixtures() {
  clock = 0;
  scheduled = [];
  created.length = 0;
  nextTimerId = 1;
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => clock });
  const fakeWindow = {
    setTimeout(callback: () => void, delay = 0) {
      const id = nextTimerId++;
      scheduled.push({ id, delay, callback });
      return id;
    },
    clearTimeout(id: number) {
      scheduled = scheduled.filter((timer) => timer.id !== id);
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'MediaRecorder', {
    configurable: true,
    writable: true,
    value: FakeMediaRecorder,
  });
  Object.defineProperty(globalThis, 'MediaStream', { configurable: true, writable: true, value: FakeMediaStream });
}

function removeFixtures() {
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: originalPerformanceNow });
  for (const name of ['window', 'MediaRecorder', 'MediaStream']) {
    Reflect.deleteProperty(globalThis, name);
  }
  created.length = 0;
}

function start(preSeconds: number, postSeconds: number) {
  const capture = new IncidentClipCapture(new FakeMediaStream([{ stop() {} }]) as unknown as MediaStream);
  expect(capture.startBuffering({ preSeconds, postSeconds })).toBe(true);
  return capture;
}

test.beforeEach(installFixtures);
test.afterEach(removeFixtures);

test('CLIP holds only the configured pre-event context', () => {
  const capture = start(1, 0);
  const recorder = created.at(-1)!;
  clock = 0;
  recorder.emit(10); // stream header, retained for playback
  clock = 500;
  recorder.emit(10); // older than the 1-second window plus grace
  clock = 3000;
  recorder.emit(10);
  clock = 3500;
  recorder.emit(10);

  clock = 4000;
  expect(capture.capture(CLIP_ID, CONSENT)).toBeTruthy();
  return capture.stop().then((descriptor) => {
    // Header plus the two chunks inside the requested window.
    expect(descriptor?.byteLength).toBe(30);
    expect(descriptor?.durationMs).toBe(1000);
    expect(descriptor?.truncated).toBe(false);
  });
});

test('CLIP supports a zero-second pre-event context', () => {
  const capture = start(0, 0);
  const recorder = created.at(-1)!;
  clock = 0;
  recorder.emit(10);
  clock = 1000;
  recorder.emit(10);
  clock = 2500;
  recorder.emit(10);

  expect(capture.capture(CLIP_ID, CONSENT)).toBeTruthy();
  return capture.stop().then((descriptor) => {
    expect(descriptor?.byteLength).toBe(20);
  });
});

test('CLIP caps context and post-event at the immutable 30-second limit', () => {
  const capture = start(3, 5);
  const recorder = created.at(-1)!;
  clock = 0;
  recorder.emit(10);
  clock = 3000;
  capture.capture(CLIP_ID, CONSENT);
  expect(scheduled.at(-1)?.delay).toBe(MAX_CLIP_DURATION_MS - 3000);

  clock = 28000;
  capture.beginPostContext();
  // The 5-second post window is clamped to the remaining 2 seconds of the cap.
  expect(scheduled.at(-1)?.delay).toBe(2000);

  clock = 40000;
  return capture.stop().then((descriptor) => {
    expect(descriptor?.durationMs).toBe(MAX_CLIP_DURATION_MS);
    expect(descriptor?.truncated).toBe(true);
  });
});

test('CLIP publishes one clip when byte and timer completion race', async () => {
  const completed: Array<{ clipId: string; incidentId: string; byteLength: number }> = [];
  const capture = new IncidentClipCapture(
    new FakeMediaStream([{ stop() {} }]) as unknown as MediaStream,
    (descriptor) => completed.push(descriptor),
  );
  expect(capture.startBuffering({ preSeconds: 0, postSeconds: 0 })).toBe(true);
  const recorder = created.at(-1)!;
  clock = 0;
  recorder.emit(10);

  capture.capture(CLIP_ID, CONSENT);
  recorder.emit(MAX_CLIP_BYTES);
  recorder.emit(1);
  recorder.emit(1);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(completed).toHaveLength(1);
  expect(completed[0]).toMatchObject({ incidentId: CLIP_ID, byteLength: MAX_CLIP_BYTES });
});
