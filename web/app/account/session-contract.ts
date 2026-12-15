import { privatePath } from '../account-entry/return';

export type GateRequestOptions = {
  idempotencyKey?: string;
  onRetryAfter?: (value: string | null) => void;
  onDispatched?: () => void;
  timeoutMs?: number;
};

/** Stop with the caller's signal, or at the request's own limit when it needs longer than the default. */
export function requestDeadline(signal: AbortSignal, options?: GateRequestOptions, defaultMs = 10_000) {
  return AbortSignal.any([signal, AbortSignal.timeout(options?.timeoutMs ?? defaultMs)]);
}

export type GateRequest = (
  path: string, signal: AbortSignal, method?: string, body?: unknown, options?: GateRequestOptions,
) => Promise<Record<string, unknown>>;

export type GateDownload = (path: string, signal: AbortSignal) => Promise<Blob>;

export class GateProblem extends Error {
  constructor(
    readonly code: string,
    readonly supportContact?: string,
    readonly status?: number,
    readonly retryAt = 0,
    readonly fields: string[] = [],
  ) {
    super(code);
  }
}

export function retryAfterTime(header: string | null, now = Date.now()) {
  const value = header?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Math.min(now + Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  // HTTP dates start with a weekday (including the two legacy HTTP date formats).
  if (!/^[A-Za-z]{3}/.test(value)) return 0;
  const date = Date.parse(value);
  return Number.isFinite(date) && date > now ? date : 0;
}

export function canRetryRead(error: unknown) {
  if (!(error instanceof GateProblem)) return true;
  const status = error.status;
  return status !== undefined && (status === 408 || status === 429 || status >= 500);
}

export type Versions = { catalog: string; model: string; policy: string };
export type RecordingDecision = 'granted' | 'declined';
export type OperatingMode = 'stationary' | 'supervised';

export type StartSessionPayload = {
  deviceId: string;
  startedAt: string;
  versions: Versions;
  readiness: {
    cameraReady: boolean;
    assetsReady: boolean;
    stationary: boolean;
    recordingDecision: RecordingDecision;
    operatingMode: OperatingMode;
    supervisorDelegated: boolean;
  };
  consentRevision: string;
  monitoringTabId: string;
};

export type FinalizationPayload = {
  kind: 'normal';
  endedAt: string;
  elapsedMs: number;
  requiredItemIds: string[];
};

export type SessionRecord = {
  sessionId: string;
  startedAt: string;
  endedAt: string | null;
  state: 'active' | 'syncing' | 'ended';
  analyticsState: 'pending' | 'ready' | 'unavailable';
  lastDurableObservationMs: number | null;
  versions: Versions;
  finalizationKind: 'normal' | 'interrupted' | null;
};

export type SessionPage = {
  items: SessionRecord[];
  nextCursor: string | null;
};

export type SyncReceipt = {
  itemId: string;
  status: 'committed' | 'duplicate' | 'retryable' | 'invalid' | 'conflict' | 'permanentlyIneligible';
  detail: string | null;
  durableAt: string;
};

export type SyncState = {
  sessionId: string;
  receipts: SyncReceipt[];
  durableItemIds: string[];
};

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

function isVersions(value: unknown): value is Versions {
  if (!value || typeof value !== 'object') return false;
  const versions = value as Record<string, unknown>;
  return Object.keys(versions).length === 3 && isVersion(versions.catalog)
    && isVersion(versions.model) && isVersion(versions.policy);
}

export function parseSession(value: unknown): SessionRecord {
  if (!value || typeof value !== 'object') throw new Error('Invalid session');
  const session = value as Record<string, unknown>;
  const {
    sessionId, startedAt, endedAt, state, analyticsState, lastDurableObservationMs, versions,
  } = session;
  // Older fixtures omit finalizationKind; the strict union still rejects unknown end kinds.
  const finalizationKind = session.finalizationKind === undefined ? null : session.finalizationKind;
  if ((Object.keys(session).length !== 7 && Object.keys(session).length !== 8)
      || !isVersion(sessionId) || !isVersion(startedAt)
      || (endedAt !== null && !isVersion(endedAt))
      || !['active', 'syncing', 'ended'].includes(state as string)
      || !['pending', 'ready', 'unavailable'].includes(analyticsState as string)
      || (finalizationKind !== null && finalizationKind !== 'normal' && finalizationKind !== 'interrupted')
      || (lastDurableObservationMs !== null &&
          !(typeof lastDurableObservationMs === 'number' && Number.isSafeInteger(lastDurableObservationMs)
            && lastDurableObservationMs >= 0))
      || !isVersions(versions)) throw new Error('Invalid session');
  return {
    sessionId, startedAt,
    endedAt: endedAt as string | null,
    state: state as SessionRecord['state'],
    analyticsState: analyticsState as SessionRecord['analyticsState'],
    lastDurableObservationMs: lastDurableObservationMs as number | null,
    versions: versions as Versions,
    finalizationKind: finalizationKind as SessionRecord['finalizationKind'],
  };
}

/** Newest-first owner page; the cursor is opaque and bounded. */
export function parseSessionList(value: unknown): SessionPage {
  if (!value || typeof value !== 'object') throw new Error('Invalid session list');
  const page = value as Record<string, unknown>;
  const { items, nextCursor } = page;
  if (Object.keys(page).length !== 2 || !Array.isArray(items) || items.length > 50
      || (nextCursor !== null && !(typeof nextCursor === 'string'
        && /^[A-Za-z0-9_-]{1,512}$/.test(nextCursor)))) throw new Error('Invalid session list');
  return { items: items.map(parseSession), nextCursor: nextCursor as string | null };
}

export function parseSyncState(value: unknown): SyncState {
  if (!value || typeof value !== 'object') throw new Error('Invalid sync state');
  const state = value as Record<string, unknown>;
  const statuses = ['committed', 'duplicate', 'retryable', 'invalid', 'conflict', 'permanentlyIneligible'];
  if (!isVersion(state.sessionId) || !Array.isArray(state.receipts) || !Array.isArray(state.durableItemIds)
      || !state.receipts.every((receipt) => receipt && typeof receipt === 'object'
        && isVersion((receipt as Record<string, unknown>).itemId)
        && statuses.includes((receipt as Record<string, unknown>).status as string)
        && ((receipt as Record<string, unknown>).detail === null
          || typeof (receipt as Record<string, unknown>).detail === 'string')
        && isVersion((receipt as Record<string, unknown>).durableAt))
      || !state.durableItemIds.every(isVersion)) throw new Error('Invalid sync state');
  return state as unknown as SyncState;
}

function storedId(key: string, value: () => string) {
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const created = value();
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    return value();
  }
}

/** The synthetic device ID remains available to the tab's recovery route. */
export function stableDeviceId(cameraDeviceId: string | null) {
  return storedId('rafiq-session-device-' + (cameraDeviceId ?? 'automatic'), () => crypto.randomUUID());
}

let documentMonitoringTabId: string | undefined;

export function monitoringTabId() {
  // Reloads and same-origin tabs that inherit sessionStorage get a different identity.
  return documentMonitoringTabId ??= crypto.randomUUID();
}

/** The admission payload stores the exact device binding for this session. */
export function sessionDeviceId(sessionId: string) {
  try {
    const bound = sessionStorage.getItem('rafiq-session-device-' + sessionId);
    if (bound) return bound;
    const camera = sessionStorage.getItem('rafiq-session-camera-' + sessionId);
    return stableDeviceId(camera || null);
  } catch {
    return stableDeviceId(null);
  }
}

export function sessionHref(destination: 'session' | 'summary' | 'detail', sessionId: string) {
  return privatePath(destination) + '?session=' + encodeURIComponent(sessionId);
}

export function sessionIdFromLocation() {
  const value = new URL(window.location.href).searchParams.get('session');
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value : null;
}
