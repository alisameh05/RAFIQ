import type { VisionClient } from './vision-client';

export type VisionHandoff = { client: VisionClient; stream: MediaStream };

let pending: {
  accountId: string; sessionId: string; value: VisionHandoff; release: () => void; cleanup: () => void;
} | undefined;

export function offerVisionHandoff(accountId: string, sessionId: string, value: VisionHandoff) {
  pending?.release();
  function release() {
    cleanup();
    value.client.close();
    for (const track of value.stream.getTracks()) track.stop();
  }
  const timeout = window.setTimeout(release, 30_000);
  const cleanup = () => {
    window.clearTimeout(timeout);
    window.removeEventListener('pagehide', release);
    window.removeEventListener('rafiq:camera-cleanup', release);
    pending = undefined;
  };
  window.addEventListener('pagehide', release, { once: true });
  window.addEventListener('rafiq:camera-cleanup', release, { once: true });
  pending = { accountId, sessionId, value, release, cleanup };
}

export function takeVisionHandoff(accountId: string, sessionId: string) {
  if (pending?.accountId !== accountId || pending.sessionId !== sessionId) return null;
  const result = pending.value;
  pending.cleanup();
  return result;
}
