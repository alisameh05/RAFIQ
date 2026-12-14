import { PenIcon, type PenIconName } from '../pen';
import { clipLength, clipMoment, type ClipEvidence } from './clip-playback-contract';
import './clip-review.css';

export type ClipState = 'available' | 'segment' | 'queued' | 'uploading' | 'pending' | 'expired' | 'unavailable';

const labels: Record<ClipState, { icon: PenIconName; label: string }> = {
  available: { icon: 'circle-play', label: 'Available' },
  segment: { icon: 'scissors', label: 'Available first segment' },
  queued: { icon: 'clock-3', label: 'Queued' },
  uploading: { icon: 'upload', label: 'Uploading' },
  pending: { icon: 'clock-3', label: 'Pending' },
  expired: { icon: 'clock-3', label: 'Expired' },
  unavailable: { icon: 'circle-slash', label: 'Unavailable' },
};

const reasons: Record<string, string> = {
  revoked: 'Recording consent changed', storageLimit: 'Storage limit reached',
};

/** Only a transfer verified on this device reads as queued or uploading. Remote pending stays Pending. */
export function clipState(clip: Pick<ClipEvidence, 'state' | 'expiresAt' | 'truncated' | 'unavailableReason'>,
  transfer?: 'queued' | 'uploading'): ClipState {
  if (clip.unavailableReason === 'expired' || Date.parse(clip.expiresAt) <= Date.now()) return 'expired';
  if (clip.state === 'unavailable') return 'unavailable';
  if (transfer) return transfer;
  if (clip.state === 'pending') return 'pending';
  return clip.truncated ? 'segment' : 'available';
}

/** D10 and D08 share this availability and expiry readout (Pen vm0JS). */
export function ClipStatus({ clip, transfer }: {
  clip: Pick<ClipEvidence, 'state' | 'expiresAt' | 'truncated' | 'unavailableReason' | 'durationMs'>;
  transfer?: 'queued' | 'uploading';
}) {
  const state = clipState(clip, transfer);
  const { icon, label } = labels[state];
  const expiry = clipMoment(clip.expiresAt);
  const moment = <time dateTime={clip.expiresAt}>{expiry.date} · {expiry.time}</time>;
  return <div className="clip-status" data-clip-state={state}>
    <strong><PenIcon name={icon} size={19} />{label}</strong>
    <span>{state === 'unavailable' ? reasons[clip.unavailableReason ?? ''] ?? 'Recording could not be kept'
      : <>{state === 'expired' ? 'Expired' : state === 'available' || state === 'segment' ? 'Expires' : 'Queue expires'} {moment}</>}</span>
    <small>{state === 'available' || state === 'segment' ? clipLength(clip.durationMs)
      : state === 'queued' || state === 'uploading' ? 'On this device'
        : state === 'pending' ? 'Hosted recording is processing · Playback unavailable' : 'Incident retained'}</small>
  </div>;
}
