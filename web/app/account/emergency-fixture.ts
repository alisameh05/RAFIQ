const qualificationMs = 10_000;
const cancellationMs = 15_000;
const maxContinuousSampleGapMs = 250;

export type FixtureEmergency = {
  state: 'waiting' | 'countdown' | 'canceled' | 'cleared' | 'completed' | 'revoked';
  deadlineMs: number | null;
};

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

  function clear() {
    qualifyingSince = null;
    lastQualification = null;
    if (current.state === 'countdown' || current.state === 'completed') {
      current = { state: 'cleared', deadlineMs: null };
    }
    return current;
  }

  function observe(now: number, qualifying: boolean) {
    if (current.state === 'revoked') return current;
    if (!qualifying || (lastQualification !== null && now - lastQualification > maxContinuousSampleGapMs)) clear();
    if (!qualifying) return current;
    if (qualifyingSince === null) {
      qualifyingSince = now;
      if (current.state !== 'waiting') current = { state: 'waiting', deadlineMs: null };
    }
    lastQualification = now;
    if (current.state === 'waiting' && now - qualifyingSince >= qualificationMs) {
      current = { state: 'countdown', deadlineMs: now + cancellationMs };
    }
    return snapshot(now);
  }

  return {
    observe, snapshot, clear,
    cancel(now: number) {
      snapshot(now);
      if (current.state === 'countdown') current = { state: 'canceled', deadlineMs: null };
      return current;
    },
    revoke() {
      current = { state: 'revoked', deadlineMs: null };
      return clear();
    },
  };
}
