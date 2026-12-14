import type { CameraReadiness } from './camera-readiness';
import type { ContactAttempt, DispatchStatus } from './emergency-dispatch';
import type { FixtureEmergency } from './emergency-fixture';
import type { PenIconName } from '../pen/icons';
import type { BehaviorCode } from './vision-frame';
import type { PolicySnapshot } from './warning-policy';

/** Presentation only: maps policy, capture, sync and contact evidence to the approved D03–D04 copy. */

export const behaviorLabels: Record<BehaviorCode, string> = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking',
};

const cueLabels: Record<BehaviorCode, string> = {
  drowsiness: 'Sustained eye closure', distraction: 'Sustained off-task gaze',
  phoneUse: 'Active interaction with a phone', eating: 'Hand to mouth with food',
  drinking: 'Hand to mouth with a drink container',
};

export type StatusView = { icon: PenIconName; label: string; title: string; detail: string };

export type WarningView = {
  level: 0 | 1 | 2;
  severity: string;
  heading: string;
  lines: Array<{ behavior: BehaviorCode; text: string }>;
};

/** Every qualifying behavior keeps its own cue and duration line. */
export function warningView(snapshot: PolicySnapshot): WarningView {
  const active = snapshot.classes.filter((entry) => entry.level > 0);
  const level = active.some((entry) => entry.level === 2) ? 2 : active.length ? 1 : 0;
  const names = active.map((entry) => behaviorLabels[entry.behavior]);
  return {
    level,
    severity: level === 2 ? 'Escalated warning' : level === 1 ? 'Warning' : '',
    heading: names.length > 2 ? 'Multiple behaviors observed'
      : names.length ? [names[0], ...names.slice(1).map((name) => name.toLowerCase())].join(' and ') + ' observed' : '',
    lines: active.map((entry) => ({
      behavior: entry.behavior,
      // Dwell resets once the cue stops. The warning stays until sustained recovery closes it.
      text: [behaviorLabels[entry.behavior], cueLabels[entry.behavior],
        entry.dwellMs > 0 ? Math.floor(entry.dwellMs / 1000) + ' s' : 'Recovering'].join(' · '),
    })),
  };
}

export function unavailableBehaviors(snapshot: PolicySnapshot) {
  return snapshot.classes.filter((entry) => !entry.available).map((entry) => behaviorLabels[entry.behavior]);
}

/** Names the affected classes. A missing cue stays unknown unless evidence identifies it. */
export function partialViewNote(unavailable: string[]) {
  if (unavailable.length === 0) return '';
  const names = unavailable.map((name, index) => index === 0 ? name : name.toLowerCase());
  const list = names.length < 3 ? names.join(' and ') : names.slice(0, -1).join(', ') + ' and ' + names.at(-1);
  return `${list} observation is unavailable. The cause is unknown.`;
}

/** Observation and pause copy in one place, so the status line and the panel cannot disagree. */
export function observationView(snapshot: PolicySnapshot, camera: CameraReadiness, contactAlerts: boolean): StatusView & {
  monitoring: string;
  view: string;
} {
  const unavailable = unavailableBehaviors(snapshot);
  if (!snapshot.paused) {
    if (!snapshot.viewUsable) return {
      icon: 'scan-eye', monitoring: 'Monitoring waiting', view: 'No usable view yet', label: 'Waiting for observation',
      title: 'Waiting for a usable view', detail: 'Monitoring starts when the camera view is usable.',
    };
    if (unavailable.length) return {
      icon: 'scan-eye', monitoring: 'Monitoring active', view: 'View partly usable', label: 'View partly usable',
      title: 'Monitoring active',
      detail: 'No qualifying behavior observed for visible cues. ' + partialViewNote(unavailable),
    };
    return {
      icon: 'scan-eye', monitoring: 'Monitoring active', view: 'View usable', label: 'Usable observation',
      title: 'Monitoring active', detail: 'No qualifying behavior observed.',
    };
  }
  if (snapshot.pauseReason !== 'observationLoss') return {
    icon: 'pause', monitoring: 'Monitoring paused', view: 'Paused manually', label: 'Paused manually', title: 'Monitoring paused',
    detail: snapshot.viewUsable ? 'View usable. Select Resume monitoring to continue.'
      : 'Resume monitoring becomes available when the view is usable.',
  };
  if (snapshot.viewUsable) return {
    icon: 'circle-check', monitoring: 'Monitoring paused', view: 'View restored', label: 'View restored',
    title: 'View restored. Monitoring paused.',
    detail: contactAlerts
      ? 'Resume to start fresh observation. Previous warning and contact qualification have cleared.'
      : 'Resume to start fresh observation. The previous warning has cleared.',
  };
  const cause = lossCause(camera, contactAlerts);
  return { ...cause, monitoring: 'Monitoring paused', view: cause.title, label: 'Monitoring paused · ' + cause.label };
}

function lossCause(camera: CameraReadiness, contactAlerts: boolean): StatusView {
  if (camera.state === 'requesting' || camera.state === 'checking') return {
    icon: 'scan-eye', label: 'Checking view', title: 'Checking the camera view',
    detail: 'Resume monitoring becomes available when the view is usable.',
  };
  if (camera.cause === 'lighting') return {
    icon: 'sun', label: 'Poor lighting',
    title: camera.message.includes('bright') ? 'The view is too bright' : 'The view is too dark',
    detail: 'Improve lighting while stationary. Resume monitoring becomes available when the view is usable.',
  };
  if (camera.cause === 'obstruction') return {
    icon: 'scan-eye', label: 'Obstruction', title: 'Camera view obstructed',
    detail: 'Clear the lens. Resume monitoring when your face and the required cues are visible.',
  };
  if (camera.state !== 'ready' && camera.state !== 'unusable') return {
    icon: 'video-off', label: 'Camera loss', title: 'Camera feed lost',
    detail: 'Reconnect the camera. Resume requires a usable view.'
      + (contactAlerts ? ' The previous contact countdown is closed.' : ''),
  };
  return {
    icon: 'scan-eye', label: 'Unreliable view', title: 'Observation confidence is too low',
    detail: 'Check camera placement and framing. Resume requires a usable view.',
  };
}

export type RecordingInput = {
  saved: boolean; withdrawn: boolean; stopped: boolean; capturing: boolean; paused: boolean; supported: boolean;
};

export function recordingView({ saved, withdrawn, stopped, capturing, paused, supported }: RecordingInput): StatusView & {
  canStop: boolean;
} {
  const view = (icon: PenIconName, title: string, detail: string, canStop = false) =>
    ({ icon, label: 'Recording', title, detail, canStop });
  if (withdrawn) return view('shield-off', 'Recording stopped',
    'Unsent clips were discarded, including pending transfers. Reconnect cannot restore them.');
  if (!saved || !supported) return view('video-off', 'Recording off for this session', 'No incident clip is expected.');
  if (stopped) return view('square', 'Recording stopped',
    'Current capture has ended. Clips already queued keep their own status.');
  if (capturing) return view('circle-dot', 'Capturing incident clip',
    'Capturing video-only context for this incident.', true);
  return view('video', 'Clip recording on',
    paused ? 'Capture waits while monitoring is paused.' : 'Armed for eligible incidents.', true);
}

export type SyncPhase = 'syncing' | 'current' | 'waiting' | 'delayed';

export function syncView(phase: SyncPhase, { online, blocked, keyFailed, localFailed }: {
  online: boolean; blocked: number; keyFailed: boolean; localFailed: boolean;
}): { icon: PenIconName; title: string } {
  if (keyFailed) return { icon: 'circle-alert', title: 'Session records unavailable' };
  if (blocked > 0 || localFailed) return { icon: 'circle-alert', title: 'Some records unavailable' };
  if (!online) return { icon: 'wifi-off', title: 'Records waiting to sync' };
  if (phase === 'current') return { icon: 'circle-check', title: 'Session records up to date' };
  if (phase === 'delayed') return { icon: 'circle-alert', title: 'Sync delayed' };
  if (phase === 'waiting') return { icon: 'upload', title: 'Records waiting to sync' };
  return { icon: 'upload', title: 'Syncing session records' };
}

const stopDetails: Partial<Record<FixtureEmergency['state'], string>> = {
  cleared: 'Contact alert stopped. Continuous observation is unavailable.',
  recovered: 'Contact alert stopped. Drowsiness was no longer observed.',
  observationLost: 'Contact alert stopped. Observation was lost.',
  paused: 'Contact alert stopped. Monitoring was paused.',
  ended: 'Contact alert stopped. The session ended.',
};

export type SequenceView = { icon: PenIconName; title: string; detail: string };

/** A closed sequence can keep different per-contact evidence, so its title never claims delivery. */
export function sequenceView(state: FixtureEmergency['state'], { message, attempts }: DispatchStatus, {
  dispatch, online,
}: { dispatch: boolean; online: boolean }): SequenceView {
  if (state === 'revoked') return {
    icon: attempts.length ? 'circle-stop' : 'shield-off',
    title: attempts.length ? 'Further attempts stopped' : 'Contact alert withheld', detail: 'Contact alerts withheld. Supervisor access revoked.',
  };
  if (state === 'canceled') return {
    icon: 'circle-stop', title: 'Contact alert canceled.', detail: 'No contact alert was sent.',
  };
  const stopped = stopDetails[state];
  if (stopped) return {
    icon: 'circle-stop', title: attempts.length ? 'Further attempts stopped' : 'Contact alert sequence closed',
    detail: stopped,
  };
  if (state === 'completed') {
    if (!dispatch) return {
      icon: 'circle-stop', title: 'Contact alert sequence closed',
      detail: 'Cancellation window elapsed. No contact alert was sent.',
    };
    return { ...dispatchTitle(attempts, message), detail: 'Cancellation window elapsed.' };
  }
  if (dispatch && !online) return {
    icon: 'wifi-off', title: 'Contact alert withheld', detail: 'RAFIQ is offline. Contact alerts need a connection.',
  };
  return {
    icon: 'shield', title: 'Standing by',
    detail: dispatch ? 'Contact alerts are available for sustained drowsiness.' : 'Eligible session · No active countdown.',
  };
}

function dispatchTitle(attempts: ContactAttempt[], message: string | undefined) {
  const has = (state: ContactAttempt['state']) => attempts.some((attempt) => attempt.state === state);
  if (has('delivered')) return { icon: 'circle-stop', title: 'Contact alert sequence closed' } as const;
  if (has('pending')) return { icon: 'timer', title: 'Contact alert in progress' } as const;
  if (has('accepted')) return { icon: 'inbox', title: 'Contact alert in progress' } as const;
  if (has('unconfirmed')) return { icon: 'timer', title: 'Contact alert sequence closed' } as const;
  if (attempts.length) return { icon: 'circle-x', title: 'Contact alert not delivered' } as const;
  if (message === 'No contact channel is eligible.' || message === 'The contact alert could not be authorized.') {
    return { icon: 'shield-off', title: 'Contact alert withheld' } as const;
  }
  if (message === 'No contact attempt was recorded.') {
    return { icon: 'circle-stop', title: 'Contact alert sequence closed' } as const;
  }
  return { icon: 'search', title: 'Checking contact alert status' } as const;
}

export const attemptEvidence: Record<ContactAttempt['state'], { icon: PenIconName; detail: string }> = {
  pending: { icon: 'timer', detail: 'Attempt in progress.' },
  accepted: { icon: 'inbox', detail: 'Provider accepted the alert. Awaiting delivery confirmation.' },
  delivered: { icon: 'circle-check', detail: 'Provider confirmed delivery.' },
  failed: { icon: 'circle-x', detail: 'This channel reported a final failure.' },
  unconfirmed: { icon: 'circle-dashed', detail: 'Delivery could not be confirmed.' },
};

/** Keeps recorded attempts grouped by configured contact order. */
export function attemptsByContact(attempts: ContactAttempt[]) {
  return [1, 2].map((order) => ({ order, attempts: attempts.filter((attempt) => attempt.contactOrder === order) }))
    .filter((group) => group.attempts.length > 0);
}
