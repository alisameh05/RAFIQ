import { clipNeedsTransfer, type QueuedClip } from './clip-private-store';
import type { PenIconName } from '../pen/icons';

export type OutcomeTone = 'neutral' | 'ready' | 'attention';
export type OutcomeRow = {
  icon: PenIconName;
  title: string;
  reason?: string;
  tone?: OutcomeTone;
  /** Work is in flight, so the row shows the compact arc in place of its icon. */
  busy?: boolean;
};

const unavailableReasons: Record<string, string> = {
  storageLimit: 'A local storage limit prevented a clip from being saved.',
  expired: 'A queued clip expired before upload.',
  withdrawn: 'Recording consent was withdrawn. Unsent clips were discarded.',
  unsupported: 'This browser could not create a playable clip.',
};

function unavailableReason(clips: QueuedClip[]) {
  const reasons = new Set(clips.filter((clip) => clip.state === 'unavailable')
    .map((clip) => unavailableReasons[clip.unavailableReason ?? ''] ?? 'The service did not accept a clip.'));
  return [...reasons].join(' ');
}

/** Optional clip evidence from this device. Byte transfer alone never reads as available. */
export function clipOutcome(clips: QueuedClip[], { choice, online, retrying = false }: {
  choice: string | null;
  online: boolean;
  retrying?: boolean;
}): OutcomeRow & { canRetry?: boolean } {
  if (clips.length === 0) {
    if (choice === 'saved') return {
      icon: 'circle-minus', title: 'No clips were created',
      reason: 'No clips match the recording settings or no clip was created.',
    };
    return choice === null
      ? { icon: 'circle-minus', title: 'No clips on this device', reason: 'Clip uploads are listed on the device that recorded them.' }
      : { icon: 'circle-minus', title: 'Recording was off', reason: 'Recording off for this session' };
  }
  const queued = clips.filter(clipNeedsTransfer);
  const interrupted = queued.filter((clip) => clip.state === 'retryable' || clip.state === 'checkingExpiry');
  const available = clips.filter((clip) => clip.state === 'published').length;
  const unavailable = clips.filter((clip) => clip.state === 'unavailable').length;
  const truncated = clips.filter((clip) => clip.truncated && clip.state !== 'unavailable').length;
  const counts = [
    available && `${available} available`, queued.length && `${queued.length} queued`,
    unavailable && `${unavailable} unavailable`,
  ].filter(Boolean).join(' · ');
  const kept = truncated ? `Only the first segment was kept for ${truncated} clip${truncated === 1 ? '' : 's'}.` : '';
  const mixed = [available, queued.length, unavailable].filter(Boolean).length > 1;

  if (queued.length) {
    const transfer: OutcomeRow & { canRetry?: boolean } = !online
      ? { icon: 'wifi-off', title: 'Waiting for connection', reason: 'Eligible clips will upload when the connection returns.' }
      : retrying ? { icon: 'refresh-cw', title: 'Retrying…', reason: 'Resuming this upload.', busy: true }
        : interrupted.length ? {
          icon: 'circle-alert', title: 'Transfer interrupted', tone: 'attention', canRetry: true,
          reason: 'The upload can be retried while the saved clip remains eligible.',
        } : { icon: 'clock-3', title: 'Clips queued', reason: 'Waiting for confirmation that each clip is available.' };
    return {
      ...transfer, title: mixed ? counts : transfer.title,
      reason: [mixed && transfer.title + '.', transfer.reason, unavailable && unavailableReason(clips), kept]
        .filter(Boolean).join(' '),
    };
  }
  if (available) return {
    icon: 'circle-check', tone: 'ready', title: mixed ? counts : 'Clips available',
    reason: mixed ? [unavailableReason(clips), kept].filter(Boolean).join(' ') : [counts, kept].filter(Boolean).join('. '),
  };
  return { icon: 'circle-alert', tone: 'attention', title: 'Clips unavailable', reason: unavailableReason(clips) };
}
