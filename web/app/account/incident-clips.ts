import { webmFrame, webmHeader } from './clip-webm';

export const MAX_CLIP_DURATION_MS = 30_000;
export const MAX_CLIP_BYTES = 20_000_000;
export const LOCAL_CLIP_LIMIT = 20;
export const LOCAL_QUOTA_BYTES = 100_000_000;
const SAMPLE_MS = 125;

export type ClipPreferences = { preSeconds: number; postSeconds: number };

export type ClipDescriptor = {
  clipId: string;
  incidentId: string;
  incidentStartMs?: number;
  consentRevision: string;
  capturedAt: string;
  durationMs: number;
  byteLength: number;
  truncated: boolean;
};

export function admittedClipPreferences(pre: number, post: number): ClipPreferences {
  if (![pre, post].every((value) => Number.isInteger(value) && value >= 0 && value <= 5)) {
    throw new Error('Clip context must be between 0 and 5 seconds');
  }
  return { preSeconds: pre, postSeconds: post };
}

export function fitsLocalQuota(clipCount: number, queuedBytes: number, nextBytes: number) {
  return clipCount < LOCAL_CLIP_LIMIT && queuedBytes + nextBytes <= LOCAL_QUOTA_BYTES;
}

type Sample = { at: number; bytes: Uint8Array<ArrayBuffer> };
type ActiveCapture = {
  clipId: string;
  incidentId: string;
  consentRevision: string;
  capturedAt: string;
  start: number;
  end: number;
  frames: Uint8Array<ArrayBuffer>[];
  byteLength: number;
};

export class IncidentClipCapture {
  private encoder: VideoEncoder | null = null;
  private frameCallback: number | null = null;
  private timer: number | null = null;
  private buffer: Sample[] = [];
  private bufferBytes = 0;
  private active: ActiveCapture | null = null;
  private preference = { preSeconds: 3, postSeconds: 3 };
  private startedAt = 0;
  private lastSample = -Infinity;
  private width = 0;
  private height = 0;
  private completion: Promise<void> | null = null;
  private discarded = false;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly onComplete: (descriptor: ClipDescriptor, blob: Blob) => void | Promise<void>,
  ) {}

  startBuffering(preference: ClipPreferences): boolean {
    const stream = this.video.srcObject;
    if (!(stream instanceof MediaStream) || stream.getVideoTracks().length !== 1 || stream.getAudioTracks().length
      || typeof VideoEncoder === 'undefined' || typeof OffscreenCanvas === 'undefined'
      || typeof this.video.requestVideoFrameCallback !== 'function'
      || !this.video.videoWidth || !this.video.videoHeight) return false;
    this.preference = preference;
    this.startedAt = performance.now();
    // The recording is optional evidence. Bound the cost alongside live inference.
    const ratio = Math.min(1, 640 / this.video.videoWidth, 360 / this.video.videoHeight);
    this.width = Math.max(2, 2 * Math.floor(this.video.videoWidth * ratio / 2));
    this.height = Math.max(2, 2 * Math.floor(this.video.videoHeight * ratio / 2));
    const canvas = new OffscreenCanvas(this.width, this.height);
    const context = canvas.getContext('2d');
    if (!context) return false;
    const encoder = new VideoEncoder({
      output: (chunk) => this.receive(chunk),
      error: () => { void this.finishAtEnd().finally(() => this.discard()); },
    });
    try {
      encoder.configure({ codec: 'vp8', width: this.width, height: this.height,
        bitrate: 1_000_000, framerate: 8, latencyMode: 'realtime' });
    } catch {
      encoder.close();
      return false;
    }
    this.encoder = encoder;
    const sample = (now: number) => {
      if (this.encoder !== encoder || encoder.state !== 'configured') return;
      this.frameCallback = this.video.requestVideoFrameCallback(sample);
      if (this.completion || now - this.lastSample < SAMPLE_MS || encoder.encodeQueueSize > 1) return;
      this.lastSample = now;
      context.drawImage(this.video, 0, 0, this.width, this.height);
      const frame = new VideoFrame(canvas, { timestamp: Math.round(now * 1000), duration: SAMPLE_MS * 1000 });
      try {
        // Each buffered frame can be the beginning of an independently playable clip.
        encoder.encode(frame, { keyFrame: true });
      } finally {
        frame.close();
      }
    };
    this.frameCallback = this.video.requestVideoFrameCallback(sample);
    return true;
  }

  private receive(chunk: EncodedVideoChunk) {
    if (this.discarded || chunk.type !== 'key') return;
    if (chunk.byteLength > MAX_CLIP_BYTES) {
      this.finish(true);
      return;
    }
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const sample = { at: chunk.timestamp / 1000, bytes };
    const active = this.active;
    if (active) {
      this.append(active, sample);
      return;
    }
    this.buffer.push(sample);
    this.bufferBytes += bytes.length;
    const cutoff = sample.at - this.preference.preSeconds * 1000;
    while (this.buffer.length && (this.buffer[0].at < cutoff || this.bufferBytes > MAX_CLIP_BYTES)) {
      this.bufferBytes -= this.buffer.shift()!.bytes.length;
    }
  }

  private append(active: ActiveCapture, sample: Sample) {
    if (sample.at < active.start || sample.at >= active.end) return;
    const frame = webmFrame(Math.round(sample.at - active.start), sample.bytes);
    if (active.byteLength + frame.length > MAX_CLIP_BYTES) {
      active.end = sample.at;
      this.finish(true);
      return;
    }
    active.frames.push(frame);
    active.byteLength += frame.length;
    if (active.byteLength === MAX_CLIP_BYTES) {
      active.end = sample.at + 1;
      this.finish(true);
    }
  }

  capture(incidentId: string, consentRevision: string): string | null {
    if (!this.encoder || this.active || this.completion) return null;
    const now = performance.now();
    const start = Math.max(this.startedAt, now - this.preference.preSeconds * 1000);
    const clipId = crypto.randomUUID();
    const active: ActiveCapture = {
      clipId, incidentId, consentRevision, start, end: start + MAX_CLIP_DURATION_MS,
      capturedAt: new Date(Date.now() - (now - start)).toISOString(), frames: [],
      byteLength: webmHeader(this.width, this.height, 0).reduce((size, bytes) => size + bytes.length, 0),
    };
    this.active = active;
    const buffer = this.buffer;
    this.buffer = [];
    this.bufferBytes = 0;
    for (const frame of buffer) {
      this.append(active, frame);
      if (this.active !== active) return clipId;
    }
    this.schedule(active, true);
    return clipId;
  }

  beginPostContext() {
    const active = this.active;
    if (!active) return;
    const requestedEnd = performance.now() + this.preference.postSeconds * 1000;
    const truncated = requestedEnd >= active.end;
    active.end = Math.min(requestedEnd, active.end);
    this.schedule(active, truncated);
  }

  private schedule(active: ActiveCapture, truncated: boolean) {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.finish(truncated), Math.max(0, active.end - performance.now()));
  }

  async finishAtEnd() {
    await this.finish(Boolean(this.active));
  }

  private finish(truncated: boolean) {
    if (this.completion) return this.completion;
    const active = this.active;
    if (!active) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    const durationMs = Math.max(1, Math.min(MAX_CLIP_DURATION_MS,
      Math.round(Math.min(performance.now(), active.end) - active.start)));
    this.completion = (this.encoder?.flush() ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (this.active !== active) return;
      this.active = null;
      const blob = new Blob(active.frames.length
        ? [...webmHeader(this.width, this.height, durationMs), ...active.frames] : [], { type: 'video/webm' });
      await this.onComplete({ clipId: active.clipId, incidentId: active.incidentId,
        consentRevision: active.consentRevision, capturedAt: active.capturedAt,
        durationMs, byteLength: blob.size, truncated }, blob);
    }).finally(() => { this.completion = null; });
    return this.completion;
  }

  discard() {
    this.discarded = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    if (this.frameCallback !== null) this.video.cancelVideoFrameCallback(this.frameCallback);
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = null;
    this.active = null;
    this.buffer = [];
    this.bufferBytes = 0;
  }
}
