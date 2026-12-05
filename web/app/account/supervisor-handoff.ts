// A supervised admission can enter monitoring only in the same document.
let pending: { accountId: string; sessionId: string; clerkSessionId: string; expiresAt: number } | undefined;

export function offerSupervisorHandoff(accountId: string, sessionId: string, clerkSessionId: string) {
  pending = { accountId, sessionId, clerkSessionId, expiresAt: performance.now() + 30_000 };
}

export function takeSupervisorHandoff(accountId: string, sessionId: string, clerkSessionId: string) {
  if (pending?.accountId !== accountId || pending.sessionId !== sessionId || pending.clerkSessionId !== clerkSessionId) {
    return false;
  }
  const valid = performance.now() < pending.expiresAt;
  pending = undefined;
  return valid;
}
