'use client';

import { fitsLocalQuota, type ClipDescriptor } from './incident-clips';
import type { KeyHandle, KeyRegistration } from './private-store';
import { pendingRecordingWithdrawal } from './recording-consent';

export type ClipQueueState = 'queued' | 'uploading' | 'published' | 'unavailable' | 'truncated' | 'retryable' | 'checkingExpiry';
export type QueuedClip = {
  clipId: string;
  ownerId: string;
  sessionId: string;
  incidentId: string;
  incidentStartMs?: number;
  consentRevision: string;
  deviceId: string;
  keyRegistration?: KeyRegistration;
  behaviors?: string[];
  capturedAt: string;
  durationMs: number;
  byteLength: number;
  truncated: boolean;
  ciphertext: string;
  iv: string;
  state: ClipQueueState;
  unavailableReason: string | null;
  retryAt?: number;
};

const encoder = new TextEncoder();
const DB = 'rafiq-clip-store';
const queuedLifetimeMs = 24 * 60 * 60 * 1000;
const publishedLifetimeMs = 7 * queuedLifetimeMs;

function base64Url(bytes: Uint8Array | ArrayBuffer) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string) {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function requestDone<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Clip storage failed'));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      const store = database.createObjectStore('clips', { keyPath: 'clipId' });
      store.createIndex('ownerSession', ['ownerId', 'sessionId']);
      store.createIndex('ownerId', 'ownerId');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Clip storage unavailable'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Clip storage transaction failed'));
  });
}

export function clipNeedsTransfer(clip: QueuedClip) {
  return (clip.state !== 'published' && clip.state !== 'unavailable' && Boolean(clip.ciphertext))
    || clip.state === 'checkingExpiry';
}

export function clipQueueExpired(clip: QueuedClip) {
  return clipQueueRemaining(clip) <= 0;
}

export function clipQueueRemaining(clip: QueuedClip) {
  return Date.parse(clip.capturedAt) + queuedLifetimeMs - Date.now();
}

export async function clearLocalClips(ownerId: string, sessionId?: string, clipId?: string) {
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const committed = transactionDone(transaction);
    const store = transaction.objectStore('clips');
    const rows = sessionId ? await requestDone(store.index('ownerSession').getAll([ownerId, sessionId]))
      : await requestDone(store.index('ownerId').getAll(ownerId));
    for (const row of rows as QueuedClip[]) {
      if (!clipId || row.clipId === clipId) store.delete(row.clipId);
    }
    await committed;
  } finally {
    database.close();
  }
}

function terminalClip(clip: QueuedClip, state: 'published' | 'unavailable', reason: string | null) {
  return { ...clip, state, unavailableReason: reason, ciphertext: '', iv: '', keyRegistration: undefined };
}

function expireClips(clips: QueuedClip[], store: IDBObjectStore): QueuedClip[] {
  const now = Date.now();
  return clips.map((clip) => {
    const age = now - Date.parse(clip.capturedAt);
    if (clip.state === 'published' && age >= publishedLifetimeMs) {
      const expired = terminalClip(clip, 'unavailable', 'expired');
      store.put(expired);
      return expired;
    }
    if (clip.ciphertext && clipNeedsTransfer(clip) && clipQueueExpired(clip)) {
      const checking: QueuedClip = { ...terminalClip(clip, 'unavailable', 'expired'), state: 'checkingExpiry' };
      store.put(checking);
      return checking;
    }
    return clip;
  });
}

export async function discardUnsentClips(ownerId: string) {
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const committed = transactionDone(transaction);
    const store = transaction.objectStore('clips');
    const clips = await requestDone(store.index('ownerId').getAll(ownerId)) as QueuedClip[];
    for (const clip of clips.filter(clipNeedsTransfer)) store.put(terminalClip(clip, 'unavailable', 'withdrawn'));
    await committed;
  } finally {
    database.close();
  }
}

export async function enqueueEncryptedClip(handle: KeyHandle, ownerId: string, sessionId: string,
  descriptor: ClipDescriptor, behaviors: string[], blob: Blob, signal: AbortSignal) {
  const { key, ...keyRegistration } = handle;
  const { deviceId } = keyRegistration;
  const { clipId } = descriptor;
  const validMedia = blob.type === 'video/webm' && blob.size > 0 && blob.size === descriptor.byteLength;
  const aad = encoder.encode(JSON.stringify({ ownerId, deviceId, sessionId, clipId }));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = validMedia
    ? await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, await blob.arrayBuffer())
    : null;
  signal.throwIfAborted();
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const committed = transactionDone(transaction);
    const store = transaction.objectStore('clips');
    const entries = await requestDone(store.index('ownerId').getAll(ownerId)) as QueuedClip[];
    const existing = expireClips(entries, store);
    const prior = existing.find((clip) => clip.sessionId === sessionId && clip.incidentId === descriptor.incidentId);
    if (prior || signal.aborted || pendingRecordingWithdrawal(ownerId)) {
      await committed;
      return;
    }
    const queued = existing.filter((clip) => clipNeedsTransfer(clip) && clip.ciphertext);
    const queuedBytes = queued.reduce((total, clip) => total + clip.byteLength, 0);
    const clip: QueuedClip = {
      ...descriptor, ownerId, sessionId, deviceId, keyRegistration, behaviors,
      ciphertext: '', iv: '', state: 'queued', unavailableReason: null,
    };
    if (!ciphertext) store.add(terminalClip(clip, 'unavailable', 'unsupported'));
    else if (!fitsLocalQuota(queued.length, queuedBytes, descriptor.byteLength)) {
      store.add(terminalClip(clip, 'unavailable', 'storageLimit'));
    } else {
      store.add({ ...clip, ciphertext: base64Url(ciphertext), iv: base64Url(iv) });
    }
    await committed;
  } finally {
    database.close();
  }
}

export async function queuedClips(ownerId: string, sessionId: string): Promise<QueuedClip[]> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const committed = transactionDone(transaction);
    const store = transaction.objectStore('clips');
    const rows = await requestDone(store.index('ownerSession').getAll([ownerId, sessionId])) as QueuedClip[];
    const clips = expireClips(rows, store);
    await committed;
    return clips;
  } finally {
    database.close();
  }
}

/** D10 reads this device's eligible transfers without decrypting or sending footage. */
export async function ownerQueuedClips(ownerId: string): Promise<QueuedClip[]> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const committed = transactionDone(transaction);
    const store = transaction.objectStore('clips');
    const rows = await requestDone(store.index('ownerId').getAll(ownerId)) as QueuedClip[];
    const clips = expireClips(rows, store);
    await committed;
    return clips.filter((clip) => clipNeedsTransfer(clip) && clip.ciphertext);
  } finally {
    database.close();
  }
}

export async function updateClipTransfer(clipId: string, state: 'published' | 'unavailable' | 'retryable',
  reason: string | null, retryAt?: number) {
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const committed = transactionDone(transaction);
    const store = transaction.objectStore('clips');
    const current = await requestDone(store.get(clipId)) as QueuedClip | undefined;
    if (current && clipNeedsTransfer(current)) {
      store.put(state === 'retryable'
        ? { ...current, state: current.state === 'checkingExpiry' ? 'checkingExpiry' : state,
          unavailableReason: reason, retryAt }
        : terminalClip(current, state, reason));
    }
    await committed;
  } finally {
    database.close();
  }
}

export async function decryptQueuedClip(key: CryptoKey, clip: QueuedClip): Promise<Blob> {
  const aad = encoder.encode(JSON.stringify({
    ownerId: clip.ownerId, deviceId: clip.deviceId, sessionId: clip.sessionId, clipId: clip.clipId,
  }));
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(clip.iv),
    additionalData: aad }, key, fromBase64Url(clip.ciphertext));
  return new Blob([plaintext], { type: 'video/webm' });
}
