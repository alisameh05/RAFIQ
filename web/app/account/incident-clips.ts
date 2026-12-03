export const MAX_CLIP_DURATION_MS = 30_000;
export const MAX_CLIP_BYTES = 20_000_000;
export const LOCAL_CLIP_LIMIT = 20;
export const LOCAL_QUOTA_BYTES = 100_000_000;
export const MAX_CONTEXT_SECONDS = 5;

const SLICE_MS = 250;
const CONTEXT_GRACE_MS = 1_000;
const DEFAULT_CONTEXT: ClipPreferences = { preSeconds: 3, postSeconds: 3 };

export type ClipPreferences = {
  preSeconds: number;
  postSeconds: number;
};

export type ClipCaptureState =
  | { state: 'off' }
  | { state: 'buffering'; clipId: string }
  | { state: 'recording'; clipId: string }
  | { state: 'truncated'; clipId: string }
  | { state: 'unavailable'; reason: 'storageLimit' | 'withdrawn' | 'unsupported' };

export type ClipDescriptor = {
  clipId: string;
  incidentId: string;
  consentRevision: string;
  capturedAt: string;
  durationMs: number;
  byteLength: number;
  truncated: boolean;
};

export function admittedClipPreferences(pre: number, post: number): ClipPreferences {
  if (![pre, post].every((value) =>
    Number.isInteger(value) && value >= 0 && value <= MAX_CONTEXT_SECONDS)) {
    throw new Error('Clip context must be between 0 and 5 seconds');
  }
  return { preSeconds: pre, postSeconds: post };
}

export function fitsLocalQuota(clipCount: number, queuedBytes: number, nextBytes: number) {
  return clipCount < LOCAL_CLIP_LIMIT && queuedBytes + nextBytes <= LOCAL_QUOTA_BYTES;
}

export function clipCaptureLimits(durationMs: number, byteLength: number) {
  return {
    durationMs: Math.min(durationMs, MAX_CLIP_DURATION_MS),
    byteLength: Math.min(byteLength, MAX_CLIP_BYTES),
    truncated: durationMs > MAX_CLIP_DURATION_MS || byteLength > MAX_CLIP_BYTES,
  };
}

export function validateVideoOnlyRecorder(): boolean {
  return typeof MediaRecorder !== 'undefined'
    && typeof MediaRecorder.isTypeSupported === 'function'
    && MediaRecorder.isTypeSupported('video/webm;codecs=vp8');
}

type BufferedChunk = { at: number; blob: Blob };

type ActiveCapture = {
  clipId: string;
  incidentId: string;
  consentRevision: string;
  capturedAt: Date;
  windowStart: number;
  chunks: BufferedChunk[];
  bytes: number;
  byteTruncated: boolean;
};

/**
 * Keeps a rolling, video-only pre-event buffer in memory for the whole session.
 * An incident claims the buffered context and keeps recording through recovery.
 * The first clip is capped at 30 seconds or 20 MB, whichever comes first.
 */
export class IncidentClipCapture {
  private recorder: MediaRecorder | null = null;
  private buffer: BufferedChunk[] = [];
  private header: Blob | null = null;
  private preference: ClipPreferences = DEFAULT_CONTEXT;
  private bufferingSince = 0;
  private active: ActiveCapture | null = null;
  private stopTimer: number | null = null;
  private lastBlob: Blob | null = null;
  private discarded = false;
  private completing = false;

  constructor(
    private stream: MediaStream,
    private onAutoComplete?: (descriptor: ClipDescriptor, blob: Blob) => void,
  ) {}

  startBuffering(preference: ClipPreferences = DEFAULT_CONTEXT): boolean {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.preference = preference;
      return true;
    }
    if (!validateVideoOnlyRecorder()) return false;
    const tracks = this.stream.getVideoTracks();
    if (tracks.length !== 1 || this.stream.getAudioTracks().length !== 0) return false;

    this.preference = preference;
    this.buffer = [];
    this.header = null;
    this.active = null;
    this.stopTimer = null;
    this.lastBlob = null;
    this.discarded = false;
    this.bufferingSince = performance.now();

    const videoOnly = new MediaStream(tracks);
    const recorder = new MediaRecorder(videoOnly, { mimeType: 'video/webm;codecs=vp8' });
    this.recorder = recorder;
    recorder.ondataavailable = (event) => this.receive(recorder, event.data);
    recorder.start(SLICE_MS);
    return true;
  }

  private receive(recorder: MediaRecorder, data: Blob) {
    if (recorder !== this.recorder || this.discarded || data.size === 0) return;
    if (!this.header) this.header = data;
    if (this.active) {
      this.appendActive(data);
      return;
    }
    const at = performance.now();
    this.buffer.push({ at, blob: data });
    this.pruneBuffer(at);
  }

  private pruneBuffer(now: number) {
    const cutoff = now - this.preference.preSeconds * 1000 - CONTEXT_GRACE_MS;
    // Keep the leading chunk: it carries the WebM header needed for playback.
    while (this.buffer.length > 1 && this.buffer[1].at < cutoff) {
      this.buffer.splice(1, 1);
    }
  }

  /** Claim the pre-event buffer for an incident. Returns the stable clip ID. */
  capture(incidentId: string, consentRevision: string): string | null {
    if (!this.recorder || this.recorder.state === 'inactive' || this.active) return null;
    if (!this.header || this.buffer.length === 0) return null;

    const now = performance.now();
    const requestedStart = now - this.preference.preSeconds * 1000;
    const windowStart = Math.max(this.bufferingSince, requestedStart);
    const cutoff = windowStart - CONTEXT_GRACE_MS;
    const header = this.buffer[0];
    const selected = [header, ...this.buffer.slice(1).filter((chunk) => chunk.at >= cutoff)];

    let bytes = selected.reduce((total, chunk) => total + chunk.blob.size, 0);
    let byteTruncated = false;
    while (bytes > MAX_CLIP_BYTES && selected.length > 1) {
      const removed = selected.splice(1, 1)[0];
      bytes -= removed.blob.size;
      byteTruncated = true;
    }

    const clipId = crypto.randomUUID();
    this.active = {
      clipId,
      incidentId,
      consentRevision,
      capturedAt: new Date(Date.now() - Math.max(0, now - windowStart)),
      windowStart,
      chunks: selected,
      bytes,
      byteTruncated,
    };
    this.buffer = [];
    this.stopTimer = window.setTimeout(
      () => { void this.complete(true); },
      Math.max(0, MAX_CLIP_DURATION_MS - (now - windowStart)),
    );
    return clipId;
  }

  private appendActive(data: Blob) {
    const active = this.active;
    if (!active) return;
    const remaining = MAX_CLIP_BYTES - active.bytes;
    if (remaining <= 0) {
      active.byteTruncated = true;
      void this.complete(true);
      return;
    }
    if (data.size > remaining) {
      active.chunks.push({ at: performance.now(), blob: data.slice(0, remaining) });
      active.bytes += remaining;
      active.byteTruncated = true;
      void this.complete(true);
      return;
    }
    active.chunks.push({ at: performance.now(), blob: data });
    active.bytes += data.size;
  }

  /** Start the post-event window; stop at its end or at the immutable cap. */
  beginPostContext() {
    const active = this.active;
    if (!active) return;
    if (this.stopTimer !== null) window.clearTimeout(this.stopTimer);
    const now = performance.now();
    const remaining = MAX_CLIP_DURATION_MS - (now - active.windowStart);
    const post = this.preference.postSeconds * 1000;
    this.stopTimer = window.setTimeout(
      () => { void this.complete(true); },
      Math.max(0, Math.min(post, remaining)),
    );
  }

  private async complete(auto: boolean): Promise<ClipDescriptor | null> {
    // A timer, a byte-limit hit and an explicit call can race for the same
    // clip. Only one of them may publish the stable ID.
    if (this.completing) return null;
    this.completing = true;
    try {
      const descriptor = await this.stop();
      if (this.discarded) return descriptor;
      if (auto && descriptor && this.lastBlob) {
        const blob = this.lastBlob;
        this.onAutoComplete?.(descriptor, blob);
        if (!this.discarded) this.startBuffering(this.preference);
      }
      return descriptor;
    } finally {
      this.completing = false;
    }
  }

  stop(): Promise<ClipDescriptor | null> {
    const active = this.active;
    if (!active || !this.recorder || this.recorder.state === 'inactive') {
      return Promise.resolve(null);
    }
    if (this.stopTimer !== null) {
      window.clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const recorder = this.recorder;
    const recordedAt = performance.now();
    return new Promise((resolve) => {
      recorder.onstop = () => {
        const blob = new Blob(active.chunks.map((chunk) => chunk.blob), { type: 'video/webm' });
        const elapsed = recordedAt - active.windowStart;
        const limits = clipCaptureLimits(Math.round(elapsed), blob.size);
        this.lastBlob = blob;
        this.active = null;
        this.recorder = null;
        this.header = null;
        this.buffer = [];
        resolve({
          clipId: active.clipId,
          incidentId: active.incidentId,
          consentRevision: active.consentRevision,
          capturedAt: active.capturedAt.toISOString(),
          durationMs: Math.max(1, limits.durationMs),
          byteLength: limits.byteLength,
          truncated: limits.truncated || active.byteTruncated,
        });
      };
      recorder.stop();
    });
  }

  /** Stop without producing a clip, for withdrawal or end of session. */
  discard() {
    this.discarded = true;
    if (this.stopTimer !== null) {
      window.clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const recorder = this.recorder;
    this.recorder = null;
    this.active = null;
    this.buffer = [];
    this.header = null;
    this.lastBlob = null;
    if (recorder && recorder.state !== 'inactive') {
      recorder.ondataavailable = null;
      // Leave onstop attached: a pending stop still needs to settle, and
      // completion skips enqueueing once this buffer is discarded.
      recorder.stop();
    }
  }

  async blob(): Promise<Blob | null> {
    return this.lastBlob;
  }
}
