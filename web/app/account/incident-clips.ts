export const MAX_CLIP_DURATION_MS = 30_000;
export const MAX_CLIP_BYTES = 20 * 1024 * 1024;
export const LOCAL_CLIP_LIMIT = 20;
export const LOCAL_QUOTA_BYTES = 100 * 1024 * 1024;

export type ClipPreferences = {
  preSeconds: number;
  postSeconds: number;
};

export type ClipCaptureState =
  | { state: 'off' }
  | { state: 'buffering'; clipId: string }
  | { state: 'recording'; clipId: string }
  | { state: 'truncated'; clipId: string }
  | { state: 'unavailable'; reason: 'quota' | 'withdrawn' | 'unsupported' };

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
  if (![pre, post].every((value) => Number.isInteger(value) && value >= 0 && value <= 5)) {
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

export class IncidentClipCapture {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private stopTimer: number | null = null;
  private capturedBytes = 0;
  private byteTruncated = false;
  private preference: ClipPreferences = { preSeconds: 3, postSeconds: 3 };
  private preBuffer: Blob[] = [];
  private captureStartedAt = new Date();

  constructor(private stream: MediaStream, private consentRevision: string,
              private incidentId: string, private clipId = crypto.randomUUID()) {}

  start(preference: ClipPreferences): boolean {
    if (!validateVideoOnlyRecorder()) return false;
    const tracks = this.stream.getVideoTracks();
    if (tracks.length !== 1 || this.stream.getAudioTracks().length !== 0) return false;

    this.preference = preference;
    this.captureStartedAt = new Date();
    this.chunks = [];
    this.capturedBytes = 0;
    this.byteTruncated = false;
    this.startedAt = performance.now();
    const videoOnly = new MediaStream(tracks);
    this.recorder = new MediaRecorder(videoOnly, { mimeType: 'video/webm;codecs=vp8' });
    this.recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        const remaining = MAX_CLIP_BYTES - this.capturedBytes;
        if (remaining <= 0) {
          this.byteTruncated = true;
          void this.stop();
          return;
        }
        if (event.data.size > remaining) {
          this.chunks.push(event.data.slice(0, remaining));
          this.capturedBytes += remaining;
          this.byteTruncated = true;
          void this.stop();
        } else {
          this.chunks.push(event.data);
          this.capturedBytes += event.data.size;
        }
      }
    };
    this.recorder.start(250);
    this.stopTimer = window.setTimeout(() => this.stop(), MAX_CLIP_DURATION_MS);
    return true;
  }

  beginPostContext() {
    if (this.stopTimer !== null) window.clearTimeout(this.stopTimer);
    this.stopTimer = window.setTimeout(() => this.stop(), this.preference.postSeconds * 1000);
  }

  stop(): Promise<ClipDescriptor | null> {
    if (!this.recorder || this.recorder.state === 'inactive') return Promise.resolve(null);
    if (this.stopTimer !== null) window.clearTimeout(this.stopTimer);
    return new Promise((resolve) => {
      const recorder = this.recorder;
      if (!recorder) return resolve(null);
      recorder.onstop = () => {
        const blob = new Blob(this.chunks, { type: 'video/webm' });
        const limits = clipCaptureLimits(Math.round(performance.now() - this.startedAt), blob.size);
        limits.truncated = limits.truncated || this.byteTruncated;
        resolve({
          clipId: this.clipId,
          incidentId: this.incidentId,
          consentRevision: this.consentRevision,
          capturedAt: this.captureStartedAt.toISOString(),
          durationMs: limits.durationMs,
          byteLength: limits.byteLength,
          truncated: limits.truncated,
        });
      };
      recorder.stop();
    });
  }

  async blob(): Promise<Blob | null> {
    if (this.chunks.length === 0) return null;
    return new Blob(this.chunks, { type: 'video/webm' });
  }
}
