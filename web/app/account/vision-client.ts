import type { VerifiedVisionAssets } from './vision-assets';
import type { FrameCues } from './vision-frame';

export type VisionFrame = { capturedAtMs: number; generation: number };
export type VisionObservation = FrameCues & { completed: { hands: boolean; objects: boolean } };
export type VisionWorkerRequest =
  | { id: number; type: 'initialize'; assets: VerifiedVisionAssets }
  | { id: number; type: 'view'; bitmap: ImageBitmap }
  | ({ id: number; type: 'observe'; bitmap: ImageBitmap } & VisionFrame);

type VisionValue = boolean | VisionObservation | null;
export type VisionWorkerReply = { id: number; result: VisionValue } | { id: number; failed: true; reason?: string };

export type VisionClient = {
  checkView(bitmap: ImageBitmap): Promise<boolean>;
  observe(bitmap: ImageBitmap, frame: VisionFrame): Promise<VisionObservation>;
  close(): void;
};

type Pending = {
  resolve: (value: VisionValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export async function createVisionClient(assets: VerifiedVisionAssets, signal: AbortSignal): Promise<VisionClient> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./vision.worker.ts', import.meta.url));
  const pending = new Map<number, Pending>();
  let closed = false;
  let nextId = 0;

  function close(reason = 'The monitoring worker closed') {
    if (closed) return;
    closed = true;
    worker.terminate();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
    pending.clear();
  }

  worker.onmessage = ({ data }: MessageEvent<VisionWorkerReply>) => {
    const item = pending.get(data.id);
    if (!item) return;
    pending.delete(data.id);
    clearTimeout(item.timer);
    if ('failed' in data) item.reject(new Error(data.reason ?? 'Monitoring worker operation failed'));
    else item.resolve(data.result);
  };
  worker.onerror = (event) => close(event.message || 'The monitoring worker script could not load');
  worker.onmessageerror = () => close('The monitoring worker could not read its message');

  function send(request: VisionWorkerRequest, transfer: Transferable[], timeout: number): Promise<VisionValue> {
    return new Promise((resolve, reject) => {
      if (closed) {
        if ('bitmap' in request) request.bitmap.close();
        reject(new Error('The monitoring worker closed'));
        return;
      }
      const timer = setTimeout(() => close('The monitoring worker timed out'), timeout);
      pending.set(request.id, { resolve, reject, timer });
      try {
        worker.postMessage(request, transfer);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(request.id);
        if ('bitmap' in request) request.bitmap.close();
        reject(error);
      }
    });
  }

  const abort = () => close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await send({ id: ++nextId, type: 'initialize', assets }, [], 30_000);
    signal.throwIfAborted();
  } catch (error) {
    close();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }

  return {
    async checkView(bitmap) {
      return await send({ id: ++nextId, type: 'view', bitmap }, [bitmap], 5_000) === true;
    },
    async observe(bitmap, frame) {
      const result = await send({ id: ++nextId, type: 'observe', bitmap, ...frame }, [bitmap], 5_000);
      if (!result || typeof result !== 'object') throw new Error('Unexpected monitoring observation');
      return result;
    },
    close,
  };
}

const CAPTURE_INTERVAL_MS = 80;
const FRAME_MAX_AGE_MS = 700;

export function observeCamera(video: HTMLVideoElement, client: VisionClient, options: {
  clock: () => number;
  generation: () => number;
  onObservation: (frame: VisionFrame, cues: VisionObservation) => void;
  onLoss: () => void;
}) {
  type QueuedFrame = VisionFrame & { bitmap: ImageBitmap; capturedAt: number };
  let active = true;
  let capturing = false;
  let processing = false;
  let pending: QueuedFrame | undefined;
  let callback = 0;
  let lastCapture = -Infinity;
  let lastObservation = performance.now();

  function fresh(frame: QueuedFrame) {
    return active && frame.generation === options.generation() && performance.now() - frame.capturedAt <= FRAME_MAX_AGE_MS;
  }

  async function processLatest() {
    if (processing || !pending) return;
    const frame = pending;
    pending = undefined;
    if (!fresh(frame)) {
      frame.bitmap.close();
      return;
    }
    processing = true;
    try {
      const { capturedAtMs, generation } = frame;
      const cues = await client.observe(frame.bitmap, { capturedAtMs, generation });
      if (!fresh(frame)) return;
      lastObservation = performance.now();
      options.onObservation({ capturedAtMs, generation }, cues);
    } catch {
      if (fresh(frame)) options.onLoss();
    } finally {
      processing = false;
      void processLatest();
    }
  }

  function schedule(now: number) {
    if (!active) return;
    callback = video.requestVideoFrameCallback(schedule);
    if (capturing || now - lastCapture < CAPTURE_INTERVAL_MS) return;
    lastCapture = now;
    capturing = true;
    const generation = options.generation();
    const capturedAtMs = options.clock();
    void createImageBitmap(video).then((bitmap) => {
      if (!active || generation !== options.generation()) {
        bitmap.close();
        return;
      }
      pending?.bitmap.close();
      pending = { bitmap, generation, capturedAtMs, capturedAt: now };
      void processLatest();
    }).catch(() => {
      if (active && generation === options.generation()) options.onLoss();
    }).finally(() => { capturing = false; });
  }

  callback = video.requestVideoFrameCallback(schedule);
  const watchdog = window.setInterval(() => {
    if (active && performance.now() - lastObservation > FRAME_MAX_AGE_MS) options.onLoss();
  }, 120);
  return () => {
    active = false;
    video.cancelVideoFrameCallback(callback);
    window.clearInterval(watchdog);
    pending?.bitmap.close();
    pending = undefined;
  };
}
