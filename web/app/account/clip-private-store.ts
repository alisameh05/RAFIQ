'use client';

import { fitsLocalQuota } from './incident-clips';

export type ClipQueueState = 'queued' | 'uploading' | 'published' | 'unavailable' | 'truncated' | 'retryable';
export type QueuedClip = {
  clipId: string;
  ownerId: string;
  sessionId: string;
  incidentId: string;
  consentRevision: string;
  deviceId: string;
  capturedAt: string;
  durationMs: number;
  byteLength: number;
  truncated: boolean;
  ciphertext: string;
  iv: string;
  state: ClipQueueState;
  unavailableReason: string | null;
};

const encoder = new TextEncoder();
const DB = 'rafiq-clip-store';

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

export async function clearClipStore(ownerId?: string) {
  if (typeof indexedDB === 'undefined') return;
  const database = await openDatabase();
  try {
    const transaction = database.transaction('clips', 'readwrite');
    const store = transaction.objectStore('clips');
    if (!ownerId) {
      await requestDone(store.clear());
    } else {
      await new Promise<void>((resolve, reject) => {
        const cursor = store.index('ownerId').openCursor(IDBKeyRange.only(ownerId));
        cursor.onsuccess = () => {
          const value = cursor.result;
          if (!value) return resolve();
          value.delete();
          value.continue();
        };
        cursor.onerror = () => reject(cursor.error ?? new Error('Clip storage clear failed'));
      });
    }
  } finally {
    database.close();
  }
}

export async function enqueueEncryptedClip(key: CryptoKey, ownerId: string, deviceId: string,
  sessionId: string, incidentId: string, consentRevision: string, blob: Blob,
  descriptor: { clipId: string; capturedAt: string; durationMs: number; byteLength: number; truncated: boolean }) {
  if (blob.type !== 'video/webm') throw new Error('Only video-only WebM footage can be queued');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(JSON.stringify({ ownerId, deviceId, sessionId, clipId: descriptor.clipId }));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, bytes);
  const database = await openDatabase();
  let existing: QueuedClip[] = [];
  try {
    const value = await requestDone(database.transaction('clips', 'readonly').objectStore('clips')
      .index('ownerId').getAll(ownerId)) as QueuedClip[];
    existing = value.filter((clip) => clip.ownerId === ownerId);
  } finally {
    database.close();
  }
  const queued = existing.filter((clip) => clip.state !== 'unavailable' && clip.state !== 'published');
  const queuedBytes = queued.reduce((total, clip) => total + clip.byteLength, 0);
  if (!fitsLocalQuota(queued.length, queuedBytes, descriptor.byteLength)) {
    throw new Error('The local 20-clip or 100 MB quota is unavailable');
  }
  const clip: QueuedClip = {
    clipId: descriptor.clipId, ownerId, sessionId, incidentId, consentRevision, deviceId,
    capturedAt: descriptor.capturedAt, durationMs: descriptor.durationMs, byteLength: descriptor.byteLength,
    truncated: descriptor.truncated, ciphertext: base64Url(ciphertext), iv: base64Url(iv),
    state: descriptor.truncated ? 'truncated' : 'queued', unavailableReason: null,
  };
  const writeDatabase = await openDatabase();
  try {
    await requestDone(writeDatabase.transaction('clips', 'readwrite').objectStore('clips').put(clip));
  } finally {
    writeDatabase.close();
  }
  return clip;
}

export async function queuedClips(ownerId: string, sessionId: string): Promise<QueuedClip[]> {
  const database = await openDatabase();
  try {
    const value = await requestDone(database.transaction('clips', 'readonly').objectStore('clips')
      .index('ownerSession').getAll([ownerId, sessionId])) as QueuedClip[];
    return value.filter((clip) => clip.ownerId === ownerId && clip.sessionId === sessionId);
  } finally {
    database.close();
  }
}

export async function updateQueuedClip(clip: QueuedClip) {
  const database = await openDatabase();
  try {
    await requestDone(database.transaction('clips', 'readwrite').objectStore('clips').put(clip));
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
