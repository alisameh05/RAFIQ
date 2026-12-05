import { expect, test } from '@playwright/test';
import { fitsLocalQuota, IncidentClipCapture, MAX_CLIP_BYTES, type ClipDescriptor } from '../app/account/incident-clips';

let now = 0;
let deadline: { at: number; complete: () => void } | undefined;
let output: VideoEncoderInit['output'];

class CaptureEncoder {
  state = 'configured';
  constructor(callbacks: VideoEncoderInit) { output = callbacks.output; }
  configure() {}
  close() { this.state = 'closed'; }
  flush() { return Promise.resolve(); }
}

function emitFrame(at: number, marker: number, size = 1) {
  output({
    type: 'key', timestamp: at * 1000, byteLength: size,
    copyTo: (bytes: Uint8Array) => { bytes.fill(marker); },
  } as EncodedVideoChunk);
}

const originalNow = performance.now;
const globals: Record<string, unknown> = {
  window: {
    setTimeout(complete: () => void, delay: number) {
      deadline = { at: now + delay, complete };
      return 1;
    },
    clearTimeout() { deadline = undefined; },
  },
  VideoEncoder: CaptureEncoder,
  MediaStream: class {
    getVideoTracks() { return [{}]; }
    getAudioTracks() { return []; }
  },
  OffscreenCanvas: class {
    getContext() { return {}; }
  },
};

test.beforeEach(() => {
  now = 0;
  deadline = undefined;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
});

test.afterEach(() => {
  Object.defineProperty(performance, 'now', { configurable: true, value: originalNow });
  for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
});

function capture(preSeconds: number, postSeconds: number) {
  const clips: { descriptor: ClipDescriptor; blob: Blob }[] = [];
  const video = {
    videoWidth: 640, videoHeight: 360, srcObject: new MediaStream(),
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => undefined,
  } as unknown as HTMLVideoElement;
  const handle = new IncidentClipCapture(video, (descriptor, blob) => { clips.push({ descriptor, blob }); });
  expect(handle.startBuffering({ preSeconds, postSeconds })).toBe(true);
  return { handle, clips };
}

for (const context of [0, 3, 5]) {
  test(`CLIP keeps only the selected ${context}-second context`, async () => {
    const { handle, clips } = capture(context, context);
    const start = 6_000;
    emitFrame(start - context * 1000 - 10, 0xf1);
    if (context) emitFrame(start - context * 1000, 0xf2);
    now = start;
    handle.capture('incident', 'consent-1');
    emitFrame(start + 100, 0xf3);
    now = start + 1_000;
    handle.beginPostContext();
    expect(deadline?.at).toBe(start + 1_000 + context * 1000);
    emitFrame(deadline!.at - 10, 0xf4);
    emitFrame(deadline!.at + 10, 0xf5);
    now = deadline!.at;
    deadline!.complete();
    await expect.poll(() => clips.length).toBe(1);
    const webm = Buffer.from(await clips[0].blob.arrayBuffer()).toString('hex');
    const hasFrame = (marker: string) => webm.includes('a38581000080' + marker);
    expect(hasFrame('f1')).toBe(false);
    expect(hasFrame('f2')).toBe(context > 0);
    expect(hasFrame('f3')).toBe(true);
    expect(hasFrame('f4')).toBe(true);
    expect(hasFrame('f5')).toBe(false);
    expect(clips[0].descriptor.durationMs).toBe(1_000 + 2 * context * 1000);
  });
}

test('CLIP caps duration at 30 seconds', async () => {
  const { handle, clips } = capture(3, 5);
  now = 3_000;
  handle.capture('incident', 'consent-1');
  emitFrame(3_200, 1);
  now = 28_000;
  handle.beginPostContext();
  expect(deadline?.at).toBe(30_000);
  now = 30_000;
  deadline!.complete();
  await expect.poll(() => clips.length).toBe(1);
  expect(clips[0].descriptor).toMatchObject({ durationMs: 30_000, truncated: true });
});

test('CLIP stops at a complete frame before the 20 MB cap', async () => {
  const { handle, clips } = capture(0, 0);
  handle.capture('incident', 'consent-1');
  now = 100;
  emitFrame(100, 3);
  now = 200;
  emitFrame(200, 4, MAX_CLIP_BYTES);
  emitFrame(300, 5);
  await expect.poll(() => clips.length).toBe(1);
  expect(clips[0].descriptor.truncated).toBe(true);
  expect(clips[0].blob.size).toBeLessThan(MAX_CLIP_BYTES);
  const bytes = new Uint8Array(await clips[0].blob.arrayBuffer());
  expect(bytes.at(-1)).toBe(3);
});

test('CLIP checks both local limits independently', () => {
  expect(fitsLocalQuota(19, 99_999_999, 1)).toBe(true);
  expect(fitsLocalQuota(20, 1, 1)).toBe(false);
  expect(fitsLocalQuota(1, 100_000_000, 1)).toBe(false);
});

test('DAT-03 discards a capture in progress when recording is withdrawn', async () => {
  const { handle, clips } = capture(3, 3);
  now = 4_000;
  handle.capture('incident', 'consent-1');
  emitFrame(now + 250, 1);
  now = 5_000;
  handle.beginPostContext();
  const finish = deadline?.complete;
  expect(finish).toBeDefined();
  handle.discard();
  expect(deadline).toBeUndefined();
  emitFrame(now + 250, 2);
  finish?.();
  await handle.finishAtEnd();
  expect(clips).toHaveLength(0);
});
