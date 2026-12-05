const qualificationMs = 10_000;
export const cancellationMs = 15_000;
const maxContinuousSampleGapMs = 250;

type StopReason = 'cleared' | 'recovered' | 'observationLost' | 'paused' | 'ended';

export type FixtureEmergency = {
  state: 'waiting' | 'countdown' | 'canceled' | 'completed' | 'revoked' | StopReason;
  deadlineMs: number | null;
};

export function hasSupervisorAuthorization(state: FixtureEmergency['state']) {
  return state !== 'revoked' && state !== 'ended';
}

export function createEmergencyFixture() {
  let current: FixtureEmergency = { state: 'waiting', deadlineMs: null };
  let qualifyingSince: number | null = null;
  let lastQualification: number | null = null;

  function snapshot(now: number) {
    if (current.deadlineMs !== null && now >= current.deadlineMs) {
      current = { state: 'completed', deadlineMs: null };
    }
    return current;
  }

  function clear(reason: StopReason = 'cleared') {
    qualifyingSince = null;
    lastQualification = null;
    if (reason === 'ended' || current.state === 'countdown' || current.state === 'completed') {
      current = { state: reason, deadlineMs: null };
    }
    return current;
  }

  function observe(capturedAtMs: number, qualifying: boolean, now = capturedAtMs) {
    if (!hasSupervisorAuthorization(current.state)) return current;
    if (lastQualification !== null && capturedAtMs - lastQualification > maxContinuousSampleGapMs) clear();
    if (!qualifying) return clear('recovered');
    if (qualifyingSince === null) {
      qualifyingSince = capturedAtMs;
      if (current.state !== 'waiting') current = { state: 'waiting', deadlineMs: null };
    }
    lastQualification = capturedAtMs;
    if (current.state === 'waiting' && capturedAtMs - qualifyingSince >= qualificationMs) {
      current = { state: 'countdown', deadlineMs: now + cancellationMs };
    }
    return snapshot(now);
  }

  return {
    observe, snapshot, clear,
    extendCancellationWindow(deadlineMs: number) {
      if (current.state === 'countdown' && current.deadlineMs !== null && deadlineMs > current.deadlineMs) {
        current = { state: 'countdown', deadlineMs };
      }
    },
    isAuthorized: () => hasSupervisorAuthorization(current.state),
    authorize() {
      if (current.state === 'revoked') current = { state: 'waiting', deadlineMs: null };
      return current;
    },
    cancel(now: number) {
      snapshot(now);
      if (current.state === 'countdown') current = { state: 'canceled', deadlineMs: null };
      return current;
    },
    revoke() {
      if (current.state === 'ended') return current;
      current = { state: 'revoked', deadlineMs: null };
      return clear();
    },
  };
}
