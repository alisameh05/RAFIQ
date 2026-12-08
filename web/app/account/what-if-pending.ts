import { isReplaySessionId, parseExactScore, type ReplaySource } from './what-if-contract';
import type { ReplayThresholdValue } from './what-if-run-contract';

const storageKey = 'rafiq-pending-what-if';

type ReplayDraft = {
  sessionId: string;
  sourceRevision: string;
  thresholds: ReplayThresholdValue[];
};

type Pending = { authority: string; key: string; draft: ReplayDraft };

function pendingReplay() {
  try {
    const entry = sessionStorage.getItem(storageKey);
    return entry && entry.length <= 4096 ? JSON.parse(entry) as Pending | null : null;
  } catch {
    return null;
  }
}

export function forgetPendingReplay() {
  try { sessionStorage.removeItem(storageKey); } catch { /* Optional tab storage. */ }
}

export function reconcilePendingReplay(authority: string | null) {
  if (!authority || pendingReplay()?.authority !== authority) forgetPendingReplay();
}

export function restorePendingReplay(source: ReplaySource, authority: string) {
  const pending = pendingReplay();
  if (!pending || pending.authority !== authority || !isReplaySessionId(pending.key)
    || pending.draft?.sessionId !== source.sessionId || pending.draft.sourceRevision !== source.sourceRevision) return null;
  const thresholds = pending.draft.thresholds;
  if (!Array.isArray(thresholds) || !thresholds.length || thresholds.length > source.thresholds.length) return null;
  const seen = new Set();
  for (const threshold of thresholds) {
    const bounds = source.thresholds.find(({ behavior }) => behavior === threshold?.behavior);
    if (!bounds || seen.has(bounds.behavior) || typeof threshold.score !== 'number'
      || parseExactScore(String(threshold.score), bounds) === null) return null;
    seen.add(bounds.behavior);
  }
  return pending;
}

export function rememberPendingReplay(authority: string, key: string, draft: ReplayDraft) {
  try { sessionStorage.setItem(storageKey, JSON.stringify({ authority, key, draft })); } catch { /* Optional tab storage. */ }
}
