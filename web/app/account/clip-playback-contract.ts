import { privatePath } from '../account-entry/return';
import { MAX_CLIP_BYTES, MAX_CLIP_DURATION_MS } from './incident-clips';
import { GateProblem, sessionHref } from './session-contract';

export const clipBehaviors = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use',
  eating: 'Eating', drinking: 'Drinking', reaching: 'Reaching',
} as const;

export type Clip = {
  clipId: string;
  sessionId: string;
  incidentId: string;
  capturedAt: string;
  expiresAt: string;
  sessionStartedAt: string;
  incidentStartedAt: string | null;
  incidentEndedAt: string | null;
  durationMs: number;
  byteLength: number;
  truncated: boolean;
  state: 'pending' | 'available' | 'unavailable';
  unavailableReason: string | null;
};

export type ClipEvidence = Clip & { behaviors: (keyof typeof clipBehaviors)[] };

const clipDeletionNotice = 'rafiq-clip-deleted';

export function rememberClipDeleted(ownerId: string, incidentId = '') {
  try { sessionStorage.setItem(clipDeletionNotice, ownerId + '|' + incidentId); } catch { /* optional storage */ }
}

export function consumeClipDeleted(ownerId: string, incidentId = '') {
  try {
    const matches = sessionStorage.getItem(clipDeletionNotice) === ownerId + '|' + incidentId;
    if (matches) sessionStorage.removeItem(clipDeletionNotice);
    return matches;
  } catch { return false; }
}
export type ClipPage = { items: ClipEvidence[]; nextCursor: string | null; hasClipHistory: boolean };
export type ClipFilters = { behavior: string; sessionId: string; from: string; through: string };
export const noClipFilters: ClipFilters = { behavior: '', sessionId: '', from: '', through: '' };

export function clipUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function instant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function integer(value: unknown, bound: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= bound;
}

export function parseClip(value: unknown): ClipEvidence {
  if (!value || typeof value !== 'object') throw new Error('Invalid clip');
  const data = value as Record<string, unknown>;
  if (!clipUuid(data.clipId) || !clipUuid(data.sessionId) || !clipUuid(data.incidentId)
    || !instant(data.capturedAt) || !instant(data.expiresAt) || !instant(data.sessionStartedAt)
    || (data.incidentStartedAt !== null && !instant(data.incidentStartedAt))
    || (data.incidentEndedAt !== null && !instant(data.incidentEndedAt))
    || !integer(data.durationMs, MAX_CLIP_DURATION_MS) || !integer(data.byteLength, MAX_CLIP_BYTES)
    || typeof data.truncated !== 'boolean' || !['pending', 'available', 'unavailable'].includes(String(data.state))
    || (data.unavailableReason !== null && typeof data.unavailableReason !== 'string')
    || !Array.isArray(data.behaviors) || data.behaviors.length > 30
    || !data.behaviors.every((behavior) => typeof behavior === 'string' && Object.hasOwn(clipBehaviors, behavior))) {
    throw new Error('Invalid clip');
  }
  return data as unknown as ClipEvidence;
}

export function parseClipPage(data: Record<string, unknown>): ClipPage {
  if (!Array.isArray(data.items) || data.items.length > 50 || typeof data.hasClipHistory !== 'boolean'
    || !validCursor(data.nextCursor)) throw new Error('Invalid clip page');
  return { items: data.items.map(parseClip), hasClipHistory: data.hasClipHistory, nextCursor: data.nextCursor };
}

function validCursor(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value));
}

function dateBoundary(value: string, nextDay = false) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error('Enter a valid capture date.');
  const [, yyyy, mm, dd] = match;
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(Number(yyyy), Number(mm) - 1, Number(dd));
  if (date.getFullYear() !== Number(yyyy) || date.getMonth() !== Number(mm) - 1
    || date.getDate() !== Number(dd)) throw new Error('Enter a valid capture date.');
  if (nextDay) date.setDate(date.getDate() + 1);
  date.setHours(0, 0, 0, 0);
  return date.toISOString();
}

export function clipListPath(filters: ClipFilters, cursor: string | null) {
  if (filters.from && filters.through && filters.from > filters.through) {
    throw new Error('The last capture date must be on or after the first.');
  }
  const query = new URLSearchParams();
  if (filters.behavior) query.set('behavior', filters.behavior);
  if (filters.sessionId) query.set('sessionId', filters.sessionId);
  if (filters.from) query.set('from', dateBoundary(filters.from));
  if (filters.through) query.set('before', dateBoundary(filters.through, true));
  if (cursor) query.set('cursor', cursor);
  return '/clips' + (query.size ? '?' + query : '');
}

export function clipDate(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

/** Date and time read separately so evidence can lead with either one. */
export function clipMoment(value: string) {
  const at = new Date(value);
  return {
    date: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(at),
    time: new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' }).format(at),
  };
}

/** The offset belongs to the recorded instant, which can differ from today's across a clock change. */
export function clipZone(value?: string) {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const offset = new Intl.DateTimeFormat('en', { timeZoneName: 'longOffset' })
    .formatToParts(value ? new Date(value) : new Date()).find((part) => part.type === 'timeZoneName')?.value;
  return timeZone + (offset && offset !== 'GMT' ? ' (' + offset.replace('GMT', 'UTC') + ')' : '');
}

export function clipBehaviorLabel(behaviors: (keyof typeof clipBehaviors)[], join: ' + ' | ' and ') {
  const names = behaviors.map((behavior) => clipBehaviors[behavior]);
  return (join === ' and ' ? names.map((name, index) => index ? name.toLowerCase() : name) : names).join(join)
    || 'Recorded clip';
}

export function clipLength(milliseconds: number) {
  const elapsed = Math.floor(milliseconds / 1000);
  return Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0');
}

export function incidentHref(sessionId: string, incidentId: string) {
  return sessionHref('detail', sessionId) + '&incident=' + encodeURIComponent(incidentId);
}

export function clipHref(clipId: string) {
  return privatePath('replay') + '?clip=' + encodeURIComponent(clipId);
}

const originKey = 'rafiq-private-clip-origin';
type ClipOrigin = { owner: string; authority: string; clipId: string } & (
  { kind: 'library'; filters: ClipFilters; cursors: (string | null)[]; index: number; offset: number }
  | { kind: 'incident'; sessionId: string; incidentId: string; offset: number; range: { start: number; end: number } | null }
);

export function rememberClipOrigin(value: ClipOrigin) {
  try { sessionStorage.setItem(originKey, JSON.stringify(value)); } catch { /* Return to the default library. */ }
}

export function clearClipOrigin() {
  try { sessionStorage.removeItem(originKey); } catch { /* Storage is optional for navigation. */ }
}

export function readClipOrigin(owner: string, authority: string): ClipOrigin | null {
  try {
    const data = JSON.parse(sessionStorage.getItem(originKey) ?? 'null') as ClipOrigin | null;
    if (!data || data.owner !== owner || data.authority !== authority || !clipUuid(data.clipId)
      || !Number.isFinite(data.offset)) return null;
    if (data.kind === 'incident' && clipUuid(data.sessionId) && clipUuid(data.incidentId)
      && (data.range === null || (data.range && Number.isFinite(data.range.start) && Number.isFinite(data.range.end)
        && data.range.start >= 0 && data.range.end > data.range.start))) return data;
    if (data.kind === 'library' && Number.isInteger(data.index) && data.index >= 0 && Array.isArray(data.cursors)
      && data.cursors.length && data.cursors[0] === null && data.cursors.every(validCursor)
      && data.filters && !(data.filters.behavior && !Object.hasOwn(clipBehaviors, data.filters.behavior))
      && (data.filters.sessionId === '' || clipUuid(data.filters.sessionId))) {
      clipListPath(data.filters, null);
      return data;
    }
  } catch { /* Ignore malformed or obsolete navigation state. */ }
  return null;
}

export async function boundedClipBlob(response: Response, signal: AbortSignal) {
  const length = Number(response.headers.get('Content-Length'));
  const reader = response.body?.getReader();
  if (!reader || response.status !== 200 || response.headers.get('Content-Type') !== 'video/webm'
    || !integer(length, MAX_CLIP_BYTES)) {
    await reader?.cancel().catch(() => undefined);
    throw new GateProblem('invalid_playback_media', undefined, 422);
  }

  const data = new Uint8Array(length);
  let used = 0;
  try {
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      if (next.value.length > length - used) throw new GateProblem('invalid_playback_media', undefined, 422);
      data.set(next.value, used);
      used += next.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (used !== length) throw new Error('Incomplete clip download');
  return new Blob([data], { type: 'video/webm' });
}
