import { canRetryRead, GateProblem, monitoringTabId, type GateRequest } from './session-contract';
import { cancellationMs } from './emergency-fixture';

const maxSampleAgeMs = 250;
const maxLocationAgeMs = 24 * 60 * 60 * 1_000;
export const initialDeliveryPollMs = 2_000;

/** Timeout for confirmation and the sequence start, stop and status requests. Local-live talks to cloud
 *  services and keeps a generous window so slow connections never block an eligible alert. */
export function confirmationTimeoutMs(liveRuntime: boolean) {
  return liveRuntime ? 20_000 : 2_000;
}

/** Attempt request timeout; in local-live the claim, rechecks and provider call cross the network. */
export function attemptTimeoutMs(liveRuntime: boolean) {
  return liveRuntime ? 45_000 : 7_000;
}
const channelLabels = { email: 'Email' };
const stateLabels = {
  pending: 'Pending', accepted: 'Accepted', delivered: 'Delivered', failed: 'Failed', unconfirmed: 'Unconfirmed',
};

type Channel = keyof typeof channelLabels;
type ContactUpdate = { state: keyof typeof stateLabels; updatedAt: string };
export type ContactAttempt = ContactUpdate & {
  attemptId: string; channel: Channel; contactOrder: number; updates?: ContactUpdate[];
};
export type StopReason = 'canceled' | 'recovered' | 'paused' | 'observationLost' | 'ended' | 'revoked' | 'disconnected';
export type DispatchStatus = { message?: string; attempts: ContactAttempt[] };

function record(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function channel(value: unknown): value is Channel {
  return value === 'email';
}

export function parseAttempts(value: unknown): ContactAttempt[] {
  if (!Array.isArray(value)) throw new Error('Invalid contact attempt evidence');
  return value.map((entry: unknown) => {
    const { attemptId, channel: label, contactOrder, updates } = record(entry);
    if (typeof attemptId !== 'string' || !channel(label) || (contactOrder !== 1 && contactOrder !== 2)) {
      throw new Error('Invalid contact attempt outcome');
    }
    return { attemptId, channel: label, contactOrder, ...parseUpdate(entry),
      updates: Array.isArray(updates) ? updates.map(parseUpdate) : undefined };
  });
}

function parseUpdate(value: unknown): ContactUpdate {
  const { state, updatedAt } = record(value);
  if (typeof state !== 'string' || !Object.hasOwn(stateLabels, state)
    || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) {
    throw new Error('Invalid contact attempt outcome');
  }
  return { state: state as ContactUpdate['state'], updatedAt };
}

export function outcomeLabel(update: ContactUpdate) {
  return stateLabels[update.state];
}

export function channelOutcome(attempt: ContactAttempt) {
  return channelLabels[attempt.channel] + ' · ' + stateLabels[attempt.state];
}

export function attemptLabel(attempt: ContactAttempt) {
  return 'Contact ' + attempt.contactOrder + ' · ' + channelOutcome(attempt);
}

export function attemptTime(updatedAt: string) {
  return new Date(updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

export function deliveryPollDelay(interval: number, error?: unknown) {
  const retryAfter = error instanceof GateProblem ? error.retryAt - Date.now() : 0;
  return Math.min(2_147_483_647, Math.max(retryAfter, Math.min(15_000, interval * (1 + Math.random() * 0.1))));
}

function nextTarget(value: unknown) {
  const { contactId, destinationVersion, channel: name, contactOrder } = record(value);
  if (typeof contactId === 'string' && typeof destinationVersion === 'string' && channel(name)
    && (contactOrder === 1 || contactOrder === 2)) {
    return { contactId, destinationVersion, channel: name, contactOrder };
  }
}

type ContactTarget = NonNullable<ReturnType<typeof nextTarget>>;
type PreciseLocation = { capturedAt: string; latitude: number; longitude: number };
type Countdown = {
  id: string;
  path: string;
  proof: { monitoringTabId: string };
  scope: AbortController;
  readyAt: number;
  pollInterval: number;
  startedAt?: string;
  checking: boolean;
  sending: boolean;
  canSend: boolean;
  read: boolean;
  unacknowledged?: ContactTarget;
  onObservation?: () => void;
  location?: { permission: PermissionStatus; sample: PreciseLocation };
};

export class EmergencyDispatch {
  private readonly base: string;
  private countdown?: Countdown;
  private lastSequence?: Countdown;
  private lastObservation?: { capturedAt: number; observedAt: string };
  private readonly reads = new AbortController();
  private readonly pendingStops = new Map<Countdown, StopReason>();
  private flushingStops?: Promise<void>;
  private checkTimer?: number;
  private displayed?: DispatchStatus;

  private readonly visibilityChanged = () => {
    if (document.hidden) window.clearTimeout(this.checkTimer);
    else if (this.lastSequence?.read) void this.refresh(this.lastSequence);
  };

  constructor(sessionId: string, private readonly request: GateRequest,
    private readonly show: (status: DispatchStatus) => void,
    private readonly extendCancellation: (deadlineMs: number) => void,
    private readonly confirmationTimeout = confirmationTimeoutMs(false),
    private readonly attemptTimeout = attemptTimeoutMs(false)) {
    this.base = '/sessions/' + encodeURIComponent(sessionId) + '/emergency';
    document.addEventListener('visibilitychange', this.visibilityChanged);
  }

  start(incidentId: string) {
    if (!navigator.onLine || document.hidden || this.countdown) return;
    const id = crypto.randomUUID();
    const path = this.base + '/sequences/' + id;
    const proof = { monitoringTabId: monitoringTabId() };
    const scope = new AbortController();
    const countdown: Countdown = {
      id, path, proof, scope, readyAt: Infinity, pollInterval: initialDeliveryPollMs,
      checking: false, sending: false, canSend: true, read: false,
    };
    this.countdown = countdown;
    this.lastSequence = countdown;
    window.clearTimeout(this.checkTimer);
    this.display({ message: 'Checking contact eligibility…', attempts: [] });
    void this.flushStops().then(() => {
      const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(this.confirmationTimeout)]);
      return this.request(path, signal, 'PUT', { ...proof, incidentId }, { timeoutMs: this.confirmationTimeout });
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
      if (value.emailLocationEnabled === true) void this.captureLocation(countdown);
    }).catch(() => {
      if (!scope.signal.aborted) this.display({ message: 'The contact alert could not be authorized.', attempts: [] });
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
    if (!countdown.startedAt || countdown.read || now < countdown.readyAt) return;
    if (!this.usableObservation(countdown)) return;
    void this.refresh(countdown);
  }

  stop(reason: StopReason) {
    this.lastObservation = undefined;
    const countdown = this.countdown;
    this.countdown = undefined;
    if (!countdown) return;
    countdown.location = undefined;
    countdown.scope.abort();
    countdown.canSend = false;
    // Even if countdown creation is in flight, persist the stop using its original ID.
    this.pendingStops.set(countdown, reason);
    void this.flushStops();
    if (countdown.read) void this.refresh(countdown);
    else if (!this.reads.signal.aborted) this.display({ attempts: [] });
  }

  reconnect() {
    void this.flushStops();
    if (this.lastSequence?.read) void this.refresh(this.lastSequence);
  }

  close() {
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.reads.abort();
    window.clearTimeout(this.checkTimer);
    this.stop('revoked');
  }

  private flushStops() {
    if (this.flushingStops) return this.flushingStops;
    if (!navigator.onLine || this.pendingStops.size === 0) return Promise.resolve();
    this.flushingStops = (async () => {
      for (const [countdown, reason] of this.pendingStops) {
        try {
          await this.request(countdown.path + '/invalidation', AbortSignal.timeout(this.confirmationTimeout), 'PUT',
            { ...countdown.proof, reason }, { timeoutMs: this.confirmationTimeout });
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

  private async captureLocation(countdown: Countdown) {
    try {
      const permission = await navigator.permissions.query({ name: 'geolocation' });
      if (permission.state !== 'granted' || countdown.scope.signal.aborted) return;
      const signal = AbortSignal.any([countdown.scope.signal, AbortSignal.timeout(this.confirmationTimeout)]);
      const settings = await this.request('/emergency/settings', signal, 'GET', undefined,
        { timeoutMs: this.confirmationTimeout });
      if (settings.sharePreciseLocation !== true || permission.state !== 'granted' || signal.aborted) return;
      // Use a browser grant made earlier. The passive monitoring view never asks for one.
      navigator.geolocation.getCurrentPosition(({ coords, timestamp }) => {
        if (!countdown.scope.signal.aborted && permission.state === 'granted' && Number.isFinite(timestamp)) {
          countdown.location = { permission, sample: {
            capturedAt: new Date(timestamp).toISOString(), latitude: coords.latitude, longitude: coords.longitude,
          } };
        }
      }, () => undefined, { timeout: 5_000, maximumAge: 0 });
    } catch {
      // Location is optional; delivery can proceed without it.
    }
  }

  private async send(countdown: Countdown, choice: ContactTarget) {
    const { scope, proof } = countdown;
    const { contactId, destinationVersion, channel } = choice;
    const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(this.confirmationTimeout)]);
    const target = { ...proof, contactId, destinationVersion, channel,
      sequenceId: countdown.id, countdownStartedAt: countdown.startedAt };
    const challenge = await this.request(this.base + '/confirmation', signal, 'POST', target,
      { timeoutMs: this.confirmationTimeout });
    if (typeof challenge.challenge !== 'string') throw new Error('Invalid contact challenge');
    const observation = await this.observeAfterChallenge(countdown);
    if (!observation) throw new Error('Contact observation expired');
    const location = challenge.locationPermitted === true ? countdown.location : undefined;
    const age = location ? Date.now() - Date.parse(location.sample.capturedAt) : Infinity;
    countdown.unacknowledged = choice;
    await this.request(this.base + '/attempts',
      AbortSignal.any([scope.signal, AbortSignal.timeout(this.attemptTimeout)]), 'POST', {
        target, challenge: challenge.challenge, observedAt: observation.observedAt,
        usableCamera: true, qualifyingDrowsiness: true, supervisorAuthorized: true, uncanceled: true,
        location: channel === 'email' && location?.permission.state === 'granted' && age >= 0 && age < maxLocationAgeMs
          ? location.sample : null,
      }, { timeoutMs: this.attemptTimeout });
    countdown.unacknowledged = undefined;
  }

  private display(status: DispatchStatus) {
    if (JSON.stringify(this.displayed) === JSON.stringify(status)) return false;
    this.displayed = status;
    this.show(status);
    return true;
  }

  private async dispatchCandidate(countdown: Countdown, candidate: ContactTarget) {
    countdown.sending = true;
    try {
      await this.send(countdown, candidate);
    } catch {
      // After an uncertain submission, require evidence of its durable claim before another send.
      if (!countdown.unacknowledged) countdown.canSend = false;
    } finally {
      countdown.sending = false;
      void this.refresh(countdown);
    }
  }

  private async refresh(countdown: Countdown) {
    if (this.reads.signal.aborted || !navigator.onLine || document.hidden
      || this.lastSequence !== countdown || countdown.checking) return;
    window.clearTimeout(this.checkTimer);
    countdown.read = true;
    countdown.checking = true;
    let nextDelay: number | undefined;
    try {
      const signal = AbortSignal.any([this.reads.signal, AbortSignal.timeout(this.confirmationTimeout)]);
      const status = await this.request(countdown.path, signal, 'GET', undefined,
        { timeoutMs: this.confirmationTimeout });
      if (this.reads.signal.aborted || this.lastSequence !== countdown) return;
      const attempts = parseAttempts(status.attempts);
      const unacknowledged = countdown.unacknowledged;
      if (!countdown.sending && unacknowledged && attempts.some((attempt) => attempt.contactOrder === unacknowledged.contactOrder
        && attempt.channel === unacknowledged.channel)) countdown.unacknowledged = undefined;
      const active = status.state === 'active';
      const candidate = active ? nextTarget(status.nextTarget) : undefined;
      const remaining = typeof status.deadline === 'string' && typeof status.checkedAt === 'string'
        ? Math.max(50, Date.parse(status.deadline) - Date.parse(status.checkedAt)) : NaN;
      if (!Number.isFinite(remaining)) throw new Error('Invalid contact deadline');
      if (!active) {
        countdown.canSend = false;
        countdown.location = undefined;
      }
      const changed = this.display({ attempts, message: attempts.length ? undefined : candidate
        ? 'Checking contact eligibility…' : status.state === 'closed'
          ? 'No contact channel is eligible.' : 'No contact attempt was recorded.' });
      if (active) {
        if (changed) countdown.pollInterval = initialDeliveryPollMs;
        nextDelay = Math.min(deliveryPollDelay(countdown.pollInterval), remaining);
        countdown.pollInterval = Math.min(15_000, countdown.pollInterval * 2);
      } else if (attempts.some((attempt) => attempt.state === 'pending' || attempt.state === 'accepted')) {
        // An early close stops dispatch. Unresolved evidence still needs its deadline read.
        nextDelay = remaining;
      }
      if (candidate && countdown.canSend && !countdown.sending && !countdown.unacknowledged
        && this.usableObservation(countdown)) {
        void this.dispatchCandidate(countdown, candidate);
      }
    } catch (error) {
      if (this.reads.signal.aborted || this.lastSequence !== countdown) return;
      const status = error instanceof GateProblem ? error.status : undefined;
      const missing = status === 404;
      const rejected = status === 401 || status === 403 || missing;
      if (rejected) countdown.canSend = false;
      this.display({ message: missing ? 'No contact attempt was recorded.' : 'The saved contact outcome is unavailable.',
        attempts: rejected ? [] : this.displayed?.attempts ?? [] });
      if (canRetryRead(error)) {
        nextDelay = deliveryPollDelay(countdown.pollInterval, error);
        countdown.pollInterval = Math.min(15_000, countdown.pollInterval * 2);
      }
    } finally {
      countdown.checking = false;
      if (nextDelay !== undefined && navigator.onLine && !document.hidden
        && !this.reads.signal.aborted && this.lastSequence === countdown) {
        this.checkTimer = window.setTimeout(() => { void this.refresh(countdown); }, nextDelay);
      }
    }
  }
}
