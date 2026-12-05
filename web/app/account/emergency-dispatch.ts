import { GateProblem, monitoringTabId, type GateRequest } from './session-contract';
import { cancellationMs } from './emergency-fixture';

const maxSampleAgeMs = 250;
const channelLabels = { email: 'Email', whatsapp: 'WhatsApp' };
const stateLabels = {
  pending: 'Pending', accepted: 'Accepted', delivered: 'Delivered', failed: 'Failed', unconfirmed: 'Unconfirmed',
};

type Channel = keyof typeof channelLabels;
export type ContactAttempt = {
  attemptId: string; channel: Channel; state: keyof typeof stateLabels; contactOrder: number; updatedAt: string;
};
export type StopReason = 'canceled' | 'recovered' | 'paused' | 'observationLost' | 'ended' | 'revoked' | 'disconnected';
export type DispatchStatus = { message?: string; attempts: ContactAttempt[] };

function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function channel(value: unknown): value is Channel {
  return value === 'email' || value === 'whatsapp';
}

export function parseAttempts(value: unknown): ContactAttempt[] {
  if (!Array.isArray(value)) throw new Error('Invalid contact attempt evidence');
  return value.map((entry: unknown) => {
    const { attemptId, channel: label, state, contactOrder, updatedAt } = record(entry);
    if (typeof attemptId !== 'string' || !channel(label) || typeof state !== 'string'
      || !Object.hasOwn(stateLabels, state) || (contactOrder !== 1 && contactOrder !== 2)
      || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
      throw new Error('Invalid contact attempt outcome');
    }
    return { attemptId, channel: label, state: state as ContactAttempt['state'], contactOrder, updatedAt };
  });
}

export function attemptLabel(attempt: ContactAttempt) {
  return 'Contact ' + attempt.contactOrder + ' · ' + channelLabels[attempt.channel] + ' · ' + stateLabels[attempt.state];
}

export function attemptTime(updatedAt: string) {
  return new Date(updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

function firstTarget(contacts: unknown) {
  if (!Array.isArray(contacts)) return;
  for (const item of contacts) {
    const { contactId, destinationVersion, channels } = record(item);
    if (typeof contactId !== 'string' || typeof destinationVersion !== 'string' || !Array.isArray(channels)) continue;
    for (const entry of channels) {
      const eligibility = record(entry);
      if (eligibility.status === 'eligible' && channel(eligibility.channel)) {
        return { contactId, destinationVersion, channel: eligibility.channel };
      }
    }
  }
}

type Countdown = {
  id: string;
  path: string;
  proof: { monitoringTabId: string };
  scope: AbortController;
  readyAt: number;
  startedAt?: string;
  attempted: boolean;
  onObservation?: () => void;
};

export class EmergencyDispatch {
  private readonly base: string;
  private countdown?: Countdown;
  private lastSequence?: Countdown;
  private lastObservation?: { capturedAt: number; observedAt: string };
  private readonly reads = new AbortController();
  private readonly pendingStops = new Map<Countdown, StopReason>();
  private flushingStops?: Promise<void>;
  private expiryTimer?: number;

  constructor(sessionId: string, private readonly request: GateRequest,
    private readonly show: (status: DispatchStatus) => void,
    private readonly extendCancellation: (deadlineMs: number) => void) {
    this.base = '/sessions/' + encodeURIComponent(sessionId) + '/emergency';
  }

  start(incidentId: string) {
    if (!navigator.onLine || document.hidden || this.countdown) return;
    const id = crypto.randomUUID();
    const path = this.base + '/sequences/' + id;
    const proof = { monitoringTabId: monitoringTabId() };
    const scope = new AbortController();
    const countdown: Countdown = { id, path, proof, scope, readyAt: Infinity, attempted: false };
    this.countdown = countdown;
    this.lastSequence = countdown;
    window.clearTimeout(this.expiryTimer);
    this.show({ message: 'Checking contact eligibility…', attempts: [] });
    void this.flushStops().then(() => {
      const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(2_000)]);
      return this.request(path, signal, 'PUT', { ...proof, incidentId });
    }).then((value) => {
      if (scope.signal.aborted) return;
      if (value.state !== 'active' || typeof value.countdownStartedAt !== 'string' || typeof value.deadline !== 'string') {
        throw new Error();
      }
      const lifetime = Date.parse(value.deadline) - Date.parse(value.countdownStartedAt);
      if (!Number.isFinite(lifetime) || lifetime <= 0) throw new Error();
      countdown.startedAt = value.countdownStartedAt;
      // PostgreSQL starts its full cancellation window when it records this sequence.
      countdown.readyAt = performance.now() + cancellationMs;
      this.extendCancellation(countdown.readyAt);
      this.expiryTimer = window.setTimeout(() => {
        if (countdown.attempted) void this.reconcile(countdown);
      }, lifetime);
    }).catch(() => {
      if (!scope.signal.aborted) this.show({ message: 'The contact alert could not be authorized.', attempts: [] });
    });
  }

  observe(capturedAt: number, cancellationElapsed: boolean) {
    const countdown = this.countdown;
    if (!cancellationElapsed || !countdown) {
      this.lastObservation = undefined;
      return;
    }
    const now = performance.now();
    this.lastObservation = { capturedAt, observedAt: new Date(Date.now() - (now - capturedAt)).toISOString() };
    countdown.onObservation?.();
    if (!countdown.startedAt || countdown.attempted || now < countdown.readyAt) return;
    if (!this.usableObservation(countdown)) return;
    countdown.attempted = true;
    void this.send(countdown, countdown.startedAt);
  }

  stop(reason: StopReason) {
    this.lastObservation = undefined;
    const countdown = this.countdown;
    this.countdown = undefined;
    if (!countdown) return;
    countdown.scope.abort();
    // Even if countdown creation is in flight, persist the stop using its original ID.
    this.pendingStops.set(countdown, reason);
    void this.flushStops();
    if (countdown.attempted) void this.reconcile(countdown);
    else if (!this.reads.signal.aborted) this.show({ attempts: [] });
  }

  reconnect() {
    void this.flushStops();
    if (this.lastSequence?.attempted) void this.reconcile(this.lastSequence);
  }

  close() {
    this.reads.abort();
    window.clearTimeout(this.expiryTimer);
    this.stop('revoked');
  }

  private flushStops() {
    if (this.flushingStops) return this.flushingStops;
    if (!navigator.onLine || this.pendingStops.size === 0) return Promise.resolve();
    this.flushingStops = (async () => {
      for (const [countdown, reason] of this.pendingStops) {
        try {
          await this.request(countdown.path + '/invalidation', AbortSignal.timeout(2_000), 'PUT',
            { ...countdown.proof, reason });
          this.pendingStops.delete(countdown);
        } catch (error) {
          if (error instanceof GateProblem && error.status && [401, 403, 404, 409].includes(error.status)) {
            this.pendingStops.delete(countdown);
          }
        }
      }
    })().finally(() => { this.flushingStops = undefined; });
    return this.flushingStops;
  }

  private usableObservation(countdown: Countdown) {
    const current = this.lastObservation;
    return current && this.countdown === countdown && !countdown.scope.signal.aborted
      && navigator.onLine && !document.hidden && performance.now() - current.capturedAt <= maxSampleAgeMs
      ? current : undefined;
  }

  private async observeAfterChallenge(countdown: Countdown) {
    const after = performance.now();
    const signal = AbortSignal.any([countdown.scope.signal, AbortSignal.timeout(500)]);
    signal.throwIfAborted();
    try {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        countdown.onObservation = () => {
          const sample = this.usableObservation(countdown);
          if (sample && sample.capturedAt > after) resolve();
        };
      });
      return this.usableObservation(countdown);
    } finally {
      countdown.onObservation = undefined;
    }
  }

  private async send(countdown: Countdown, countdownStartedAt: string) {
    const { scope, proof } = countdown;
    let confirming = false;
    try {
      const settings = await this.request('/emergency/settings', scope.signal);
      const choice = firstTarget(settings.contacts);
      if (!choice) {
        if (!scope.signal.aborted) this.show({ message: 'No contact channel is eligible.', attempts: [] });
        return;
      }
      if (!this.usableObservation(countdown)) return;
      const target = { ...proof, ...choice, sequenceId: countdown.id, countdownStartedAt };
      const challenge = await this.request(this.base + '/confirmation', scope.signal, 'POST', target);
      if (typeof challenge.challenge !== 'string') throw new Error();
      const observation = await this.observeAfterChallenge(countdown);
      if (!observation) throw new Error();
      confirming = true;
      this.show({ message: 'Checking the contact attempt…', attempts: [] });
      const receipt = await this.request(this.base + '/attempts',
        AbortSignal.any([scope.signal, AbortSignal.timeout(2_000)]), 'POST', {
          target, challenge: challenge.challenge, observedAt: observation.observedAt,
          usableCamera: true, qualifyingDrowsiness: true, supervisorAuthorized: true, uncanceled: true, location: null,
        });
      if (!scope.signal.aborted) this.show({ attempts: parseAttempts([receipt]) });
    } catch {
      if (confirming) {
        // Reconcile only by reading the durable record, even if the HTTP reply is lost.
        await this.reconcile(countdown);
      } else if (!scope.signal.aborted) {
        this.show({ message: 'The contact alert could not be authorized.', attempts: [] });
      }
    }
  }

  private async reconcile(countdown: Countdown) {
    if (this.reads.signal.aborted || !navigator.onLine || this.lastSequence !== countdown) return;
    try {
      const status = await this.request(countdown.path, this.reads.signal);
      if (this.reads.signal.aborted || this.lastSequence !== countdown) return;
      const attempts = parseAttempts(status.attempts);
      this.show({ attempts, message: attempts.length ? undefined : status.state === 'active'
        ? 'The contact attempt has no confirmed outcome yet.' : 'No contact attempt was recorded.' });
    } catch (error) {
      if (this.reads.signal.aborted || this.lastSequence !== countdown) return;
      const missing = error instanceof GateProblem && error.status === 404;
      this.show({ message: missing ? 'No contact attempt was recorded.' : 'The saved contact outcome is unavailable.',
        attempts: [] });
    }
  }
}
