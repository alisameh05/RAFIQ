import { endMsOf, LOCAL_ITEM_SCHEMA, parseLocalItem, type LocalItem } from './local-records';
import {
  GateProblem, parseSyncState, type GateRequest, type SyncReceipt, type SyncState, type Versions,
} from './session-contract';

export type { SyncReceipt, SyncState } from './session-contract';

export const KEY_VERSION = 'wrap-1';
export const KEY_ALGORITHM = 'aes-kw-fixture' as const;

/** Synthetic fixture wrap key shared with the backend seam; not a production custody design. */
const FIXTURE_WRAP_SECRET = 'rafiq-fixture-wrap-key-000000001';

export type KeyRegistration = {
  keyId: string;
  deviceId: string;
  keyVersion: string;
  algorithm: typeof KEY_ALGORITHM;
  wrappedKey: string;
};

export type KeyHandle = KeyRegistration & { key: CryptoKey };

export type QueueStatus =
  | 'pending' | 'retryable' | 'committed' | 'duplicate'
  | 'invalid' | 'conflict' | 'permanentlyIneligible';

export type QueuedItem = {
  itemId: string;
  ownerId: string;
  sessionId: string;
  deviceId: string;
  keyId: string;
  keyVersion: string;
  kind: LocalItem['kind'];
  schemaVersion: string;
  versions: Versions;
  payload: string;
  endMs: number | null;
  createdAt: string;
  status: QueueStatus;
  attempts: number;
  lastError: string | null;
};

export type QueueCounts = {
  pending: number;
  retryable: number;
  committed: number;
  duplicate: number;
  blocked: number;
};

export type SessionEvidenceRead = {
  items: LocalItem[];
  state: 'available' | 'partial' | 'unavailable';
  unavailableRecords: number;
  reason: 'no-local-records' | 'key-unavailable' | 'corrupt-record' | 'mixed' | 'storage-unavailable' | null;
};

export class PrivateEvidenceReadError extends Error {
  constructor() {
    super('Private session evidence storage is unavailable');
  }
}

export type StoreCallbacks = {
  registerKey: (registration: KeyRegistration) => Promise<KeyRegistration>;
  unwrapKey: (registration: KeyRegistration) => Promise<{ dataKey: string }>;
  syncItems: (batch: { keyId: string; ending?: boolean; items: Array<{
    itemId: string;
    kind: LocalItem['kind'];
    schemaVersion: string;
    versions: Versions;
    payload: string;
    endMs: number | null;
  }> }) => Promise<{ sessionId: string; receipts: SyncReceipt[] }>;
  syncState: () => Promise<SyncState>;
};

type StoreAdapter = {
  loadKey(ownerId: string, deviceId: string): Promise<KeyRegistration | null>;
  saveKey(ownerId: string, registration: KeyRegistration): Promise<void>;
  putItem(item: QueuedItem): Promise<void>;
  listItems(ownerId: string, sessionId: string): Promise<QueuedItem[]>;
  updateItem(item: QueuedItem): Promise<void>;
  updateItems(items: QueuedItem[]): Promise<void>;
  clearOwner(ownerId: string): Promise<void>;
};

const encoder = new TextEncoder();
const memoryKeys = new Map<string, CryptoKey>();

function memoryKey(ownerId: string, keyId: string) {
  return ownerId + '|' + keyId;
}

/** Called on sign-out, identity change and restriction so no usable key survives. */
export function clearPrivateMemory(ownerId?: string) {
  if (ownerId === undefined) memoryKeys.clear();
  else for (const id of memoryKeys.keys()) {
    if (id.startsWith(ownerId + '|')) memoryKeys.delete(id);
  }
}

function base64Url(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): ArrayBuffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid key encoding');
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer as ArrayBuffer;
}

async function wrapKey(key: CryptoKey): Promise<string> {
  const kek = await crypto.subtle.importKey('raw', encoder.encode(FIXTURE_WRAP_SECRET),
    'AES-KW', false, ['wrapKey']);
  return base64Url(await crypto.subtle.wrapKey('raw', key, kek, 'AES-KW'));
}

function isRegistration(value: unknown): value is KeyRegistration {
  return Boolean(value) && typeof value === 'object'
    && typeof (value as KeyRegistration).keyId === 'string'
    && typeof (value as KeyRegistration).deviceId === 'string'
    && typeof (value as KeyRegistration).keyVersion === 'string'
    && (value as KeyRegistration).algorithm === KEY_ALGORITHM
    && typeof (value as KeyRegistration).wrappedKey === 'string';
}

function isReceipt(value: unknown): value is SyncReceipt {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Record<string, unknown>;
  return typeof receipt.itemId === 'string'
    && ['committed', 'duplicate', 'retryable', 'invalid', 'conflict', 'permanentlyIneligible']
      .includes(receipt.status as string)
    && (receipt.detail === null || typeof receipt.detail === 'string')
    && typeof receipt.durableAt === 'string';
}

function isSyncState(value: unknown): value is SyncState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return typeof state.sessionId === 'string' && Array.isArray(state.receipts)
    && Array.isArray(state.durableItemIds) && state.receipts.every(isReceipt)
    && state.durableItemIds.every((item) => typeof item === 'string');
}

function isVersions(value: unknown): value is Versions {
  if (!value || typeof value !== 'object') return false;
  const versions = value as Record<string, unknown>;
  return typeof versions.catalog === 'string' && typeof versions.model === 'string'
    && typeof versions.policy === 'string';
}

function isQueuedItem(value: unknown): value is QueuedItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return ['itemId', 'ownerId', 'sessionId', 'deviceId', 'keyId', 'keyVersion', 'kind',
    'schemaVersion', 'payload', 'createdAt', 'status'].every((field) => typeof item[field] === 'string')
    && isVersions(item.versions) && typeof item.attempts === 'number'
    && (item.endMs === null || typeof item.endMs === 'number')
    && (item.lastError === null || typeof item.lastError === 'string');
}

function createAdapterMemory(): StoreAdapter {
  const keys = new Map<string, { ownerId: string; registration: KeyRegistration }>();
  const items = new Map<string, QueuedItem>();
  return {
    async loadKey(ownerId, deviceId) {
      for (const entry of keys.values()) {
        if (entry.ownerId === ownerId && entry.registration.deviceId === deviceId) {
          return entry.registration;
        }
      }
      return null;
    },
    async saveKey(ownerId, registration) {
      keys.set(registration.keyId, { ownerId, registration });
    },
    async putItem(item) {
      items.set(item.itemId, item);
    },
    async listItems(ownerId, sessionId) {
      return [...items.values()].filter((item) => item.ownerId === ownerId && item.sessionId === sessionId);
    },
    async updateItem(item) {
      items.set(item.itemId, item);
    },
    async updateItems(list) {
      for (const item of list) items.set(item.itemId, item);
    },
    async clearOwner(ownerId) {
      for (const [id, entry] of keys) {
        if (entry.ownerId === ownerId) keys.delete(id);
      }
      for (const [id, item] of items) {
        if (item.ownerId === ownerId) items.delete(id);
      }
    },
  };
}

function requestDone<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Private storage failed'));
  });
}

function deleteOwnerRows(store: IDBObjectStore, ownerId: string, sessionId?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = sessionId ? store.index('ownerSession').openCursor(IDBKeyRange.only([ownerId, sessionId]))
      : store.index('ownerId').openCursor(IDBKeyRange.only(ownerId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      const deletion = cursor.delete();
      deletion.onsuccess = () => cursor.continue();
      deletion.onerror = () => reject(deletion.error ?? new Error('Private storage delete failed'));
    };
    request.onerror = () => reject(request.error ?? new Error('Private storage cursor failed'));
  });
}

export async function clearPrivateSession(ownerId: string, sessionId: string) {
  const database = await openPrivateDatabase();
  try {
    const transaction = database.transaction('items', 'readwrite');
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    await Promise.all([deleteOwnerRows(transaction.objectStore('items'), ownerId, sessionId), committed]);
  } finally {
    database.close();
  }
}

function openPrivateDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('rafiq-private-store', 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('keys')) {
        const store = database.createObjectStore('keys', { keyPath: 'keyId' });
        store.createIndex('ownerDevice', ['ownerId', 'deviceId']);
        store.createIndex('ownerId', 'ownerId');
      }
      if (!database.objectStoreNames.contains('items')) {
        const store = database.createObjectStore('items', { keyPath: 'itemId' });
        store.createIndex('ownerSession', ['ownerId', 'sessionId']);
        store.createIndex('ownerId', 'ownerId');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Private storage unavailable'));
  });
}

function deleteAllRows(store: IDBObjectStore): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      const deletion = cursor.delete();
      deletion.onsuccess = () => cursor.continue();
      deletion.onerror = () => reject(deletion.error ?? new Error('Private storage delete failed'));
    };
    request.onerror = () => reject(request.error ?? new Error('Private storage cursor failed'));
  });
}

async function clearIndexedDbRows(ownerId?: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const database = await openPrivateDatabase();
  try {
    const transaction = database.transaction(['keys', 'items'], 'readwrite');
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    const deletions = ['keys', 'items'].map((storeName) => {
      const store = transaction.objectStore(storeName);
      return ownerId ? deleteOwnerRows(store, ownerId) : deleteAllRows(store);
    });
    await Promise.all([...deletions, committed]);
  } finally {
    database.close();
  }
}

function createAdapterIndexedDb(): StoreAdapter {
  const open = openPrivateDatabase;

  async function read<T>(storeName: string, mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await open();
    try {
      return await requestDone(action(database.transaction(storeName, mode).objectStore(storeName)));
    } finally {
      database.close();
    }
  }

  return {
    async loadKey(ownerId, deviceId) {
      const value = await read('keys', 'readonly', (store) =>
        store.index('ownerDevice').get([ownerId, deviceId]));
      if (!isRegistration(value)) return null;
      return {
        keyId: value.keyId,
        deviceId: value.deviceId,
        keyVersion: value.keyVersion,
        algorithm: value.algorithm,
        wrappedKey: value.wrappedKey,
      };
    },
    async saveKey(ownerId, registration) {
      await read('keys', 'readwrite', (store) => store.put({ ...registration, ownerId }));
    },
    async putItem(item) {
      await read('items', 'readwrite', (store) => store.put(item));
    },
    async listItems(ownerId, sessionId) {
      const value = await read('items', 'readonly', (store) =>
        store.index('ownerSession').getAll([ownerId, sessionId]));
      return value.filter(isQueuedItem);
    },
    async updateItem(item) {
      await read('items', 'readwrite', (store) => store.put(item));
    },
    async updateItems(items) {
      if (items.length === 0) return;
      const database = await open();
      try {
        const transaction = database.transaction('items', 'readwrite');
        const store = transaction.objectStore('items');
        await new Promise<void>((resolve, reject) => {
          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error ?? new Error('Private storage failed'));
          transaction.onerror = () => reject(transaction.error ?? new Error('Private storage failed'));
          for (const item of items) store.put(item);
        });
      } finally {
        database.close();
      }
    },
    async clearOwner(ownerId) {
      const database = await open();
      try {
        const transaction = database.transaction(['keys', 'items'], 'readwrite');
        for (const storeName of ['keys', 'items']) {
          await deleteOwnerRows(transaction.objectStore(storeName), ownerId);
        }
      } finally {
        database.close();
      }
    },
  };
}

function createStore(callbacks: StoreCallbacks, adapter: StoreAdapter) {
  function cached(ownerId: string, registration: KeyRegistration): KeyHandle | null {
    const key = memoryKeys.get(memoryKey(ownerId, registration.keyId));
    return key ? { ...registration, key } : null;
  }

  async function restoreKey(ownerId: string, registration: KeyRegistration, useCache = true): Promise<KeyHandle> {
    const existing = useCache ? cached(ownerId, registration) : null;
    if (existing) return existing;
    const response = await callbacks.unwrapKey(registration);
    if (!response || typeof response.dataKey !== 'string') throw new Error('The private key could not be unlocked');
    const key = await crypto.subtle.importKey('raw', fromBase64Url(response.dataKey),
      'AES-GCM', false, ['encrypt', 'decrypt']);
    if (useCache) memoryKeys.set(memoryKey(ownerId, registration.keyId), key);
    return { ...registration, key };
  }

  async function ensureKey(ownerId: string, deviceId: string): Promise<KeyHandle> {
    const existing = await adapter.loadKey(ownerId, deviceId);
    if (existing && isRegistration(existing)) {
      await callbacks.registerKey(existing);
      return restoreKey(ownerId, existing);
    }
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 },
      true, ['encrypt', 'decrypt']) as CryptoKey;
    const wrappedKey = await wrapKey(key);
    const registration: KeyRegistration = {
      keyId: crypto.randomUUID(), deviceId, keyVersion: KEY_VERSION,
      algorithm: KEY_ALGORITHM, wrappedKey,
    };
    const confirmed = await callbacks.registerKey(registration);
    if (confirmed.keyId !== registration.keyId || confirmed.wrappedKey !== registration.wrappedKey) {
      throw new Error('The private key registration did not match');
    }
    await adapter.saveKey(ownerId, confirmed);
    memoryKeys.set(memoryKey(ownerId, registration.keyId), key);
    return { ...confirmed, key };
  }

  async function enqueue(ownerId: string, sessionId: string, handle: KeyHandle, item: LocalItem) {
    const validated = parseLocalItem(item);
    const aad = encoder.encode(JSON.stringify({
      ownerId, sessionId, deviceId: handle.deviceId, keyId: handle.keyId, itemId: validated.itemId,
    }));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad },
      handle.key, encoder.encode(JSON.stringify(validated)));
    const payload = base64Url(encoder.encode(JSON.stringify({
      iv: base64Url(iv), ciphertext: base64Url(new Uint8Array(ciphertext)),
    })));
    await adapter.putItem({
      itemId: validated.itemId, ownerId, sessionId, deviceId: handle.deviceId,
      keyId: handle.keyId, keyVersion: handle.keyVersion, kind: validated.kind,
      schemaVersion: LOCAL_ITEM_SCHEMA, versions: validated.versions, payload,
      endMs: endMsOf(validated),
      createdAt: new Date().toISOString(), status: 'pending', attempts: 0, lastError: null,
    });
  }

  async function pendingItems(ownerId: string, sessionId: string) {
    const items = await adapter.listItems(ownerId, sessionId);
    return items.filter((item) => item.status === 'pending' || item.status === 'retryable');
  }

  async function flush(ownerId: string, sessionId: string, deviceId: string, ending = false) {
    let queued = await pendingItems(ownerId, sessionId);
    if (queued.length === 0) return { sent: 0, committed: 0, remaining: 0 };
    const registration = await adapter.loadKey(ownerId, deviceId);
    if (!registration || !isRegistration(registration)) {
      throw new Error('The private key for this device is unavailable');
    }
    const handle = await restoreKey(ownerId, registration);
    let committed = 0;
    let sent = 0;
    for (let offset = 0; offset < queued.length; offset += 100) {
      const chunk = queued.slice(offset, offset + 100);
      let response: { receipts: SyncReceipt[] };
      try {
        response = await callbacks.syncItems({
          keyId: handle.keyId,
          ...(ending && { ending }),
          items: chunk.map((item) => ({
            itemId: item.itemId, kind: item.kind, schemaVersion: item.schemaVersion,
            versions: item.versions, payload: item.payload, endMs: item.endMs,
          })),
        });
      } catch (caught) {
        const detail = caught instanceof Error ? caught.message : 'Sync failed';
        await adapter.updateItems(chunk.map((item) => ({
          ...item, status: 'retryable', attempts: item.attempts + 1, lastError: detail,
        })));
        throw caught;
      }
      sent += chunk.length;
      const receipts = new Map(response.receipts.filter(isReceipt).map((receipt) => [receipt.itemId, receipt]));
      const updates: QueuedItem[] = [];
      for (const item of chunk) {
        const receipt = receipts.get(item.itemId);
        if (!receipt) {
          updates.push({ ...item, status: 'retryable', attempts: item.attempts + 1,
            lastError: 'No durable receipt was returned' });
          continue;
        }
        if (receipt.status === 'committed' || receipt.status === 'duplicate') {
          committed += 1;
          updates.push({ ...item, status: receipt.status, attempts: 0, lastError: receipt.detail });
        } else if (receipt.status === 'retryable') {
          updates.push({ ...item, status: 'retryable', attempts: item.attempts + 1,
            lastError: receipt.detail });
        } else {
          updates.push({ ...item, status: receipt.status, attempts: 0, lastError: receipt.detail });
        }
      }
      await adapter.updateItems(updates);
    }
    queued = await pendingItems(ownerId, sessionId);
    return { sent, committed, remaining: queued.length };
  }

  async function committedIds(ownerId: string, sessionId: string): Promise<string[]> {
    const local = (await adapter.listItems(ownerId, sessionId))
      .filter((item) => item.status === 'committed' || item.status === 'duplicate')
      .map((item) => item.itemId);
    try {
      const state = await callbacks.syncState();
      if (!isSyncState(state) || state.sessionId !== sessionId) return [...new Set(local)];
      return [...new Set([...local, ...state.durableItemIds])];
    } catch {
      return [...new Set(local)];
    }
  }

  async function counts(ownerId: string, sessionId: string): Promise<QueueCounts> {
    const items = await adapter.listItems(ownerId, sessionId);
    return {
      pending: items.filter((item) => item.status === 'pending').length,
      retryable: items.filter((item) => item.status === 'retryable').length,
      committed: items.filter((item) => item.status === 'committed').length,
      duplicate: items.filter((item) => item.status === 'duplicate').length,
      blocked: items.filter((item) => ['invalid', 'conflict', 'permanentlyIneligible'].includes(item.status)).length,
    };
  }

  async function readSessionEvidence(ownerId: string, sessionId: string): Promise<SessionEvidenceRead> {
    let queued: QueuedItem[];
    try {
      queued = await adapter.listItems(ownerId, sessionId);
    } catch {
      throw new PrivateEvidenceReadError();
    }
    if (!queued.length) {
      return { items: [], state: 'unavailable', unavailableRecords: 0, reason: 'no-local-records' };
    }

    const devices = [...new Set(queued.map((item) => item.deviceId))];
    const handles = new Map<string, KeyHandle>();
    const unavailableDevices = new Set<string>();
    for (const deviceId of devices) {
      let registration: KeyRegistration | null;
      try {
        registration = await adapter.loadKey(ownerId, deviceId);
      } catch {
        throw new PrivateEvidenceReadError();
      }
      if (!registration || !isRegistration(registration)) {
        unavailableDevices.add(deviceId);
        continue;
      }
      try {
        handles.set(deviceId, await restoreKey(ownerId, registration));
      } catch (error) {
        if (error instanceof GateProblem && [
          'authentication_required', 'verification_required', 'account_restricted', 'controlled_use_required',
        ].includes(error.code)) throw error;
        unavailableDevices.add(deviceId);
      }
    }

    const items: LocalItem[] = [];
    let unavailableRecords = 0;
    let corruptRecords = 0;
    for (const item of queued) {
      if (item.ownerId !== ownerId || item.sessionId !== sessionId) continue;
      const handle = handles.get(item.deviceId);
      if (!handle || unavailableDevices.has(item.deviceId) || item.keyId !== handle.keyId) {
        unavailableRecords += 1;
        continue;
      }
      try {
        const envelope = JSON.parse(new TextDecoder().decode(fromBase64Url(item.payload))) as {
          iv?: unknown; ciphertext?: unknown;
        };
        if (typeof envelope.iv !== 'string' || typeof envelope.ciphertext !== 'string') {
          throw new Error('Invalid encrypted record envelope');
        }
        const iv = fromBase64Url(envelope.iv);
        if (iv.byteLength !== 12) throw new Error('Invalid encrypted record nonce');
        const aad = encoder.encode(JSON.stringify({
          ownerId, sessionId, deviceId: handle.deviceId, keyId: handle.keyId, itemId: item.itemId,
        }));
        const plaintext = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: aad },
          handle.key, fromBase64Url(envelope.ciphertext));
        const parsed = parseLocalItem(JSON.parse(new TextDecoder().decode(plaintext)));
        if (parsed.itemId !== item.itemId || parsed.sessionId !== sessionId
          || parsed.kind !== item.kind || endMsOf(parsed) !== item.endMs
          || parsed.versions.catalog !== item.versions.catalog
          || parsed.versions.model !== item.versions.model
          || parsed.versions.policy !== item.versions.policy) {
          throw new Error('Encrypted record metadata did not match');
        }
        items.push(parsed);
      } catch {
        unavailableRecords += 1;
        corruptRecords += 1;
      }
    }
    const reason = unavailableRecords === 0 ? null
      : corruptRecords > 0 && corruptRecords < unavailableRecords ? 'mixed'
        : corruptRecords > 0 ? 'corrupt-record' : 'key-unavailable';
    return {
      items,
      state: items.length === 0 ? 'unavailable' : unavailableRecords > 0 ? 'partial' : 'available',
      unavailableRecords,
      reason,
    };
  }

  return {
    ensureKey, restoreKey, enqueue, pendingItems, flush, committedIds, counts,
    readSessionEvidence,
    async items(ownerId: string, sessionId: string) {
      return adapter.listItems(ownerId, sessionId);
    },
    async clear(ownerId: string) {
      clearPrivateMemory(ownerId);
      await adapter.clearOwner(ownerId);
    },
  };
}

export type PrivateStore = ReturnType<typeof createStore>;

export function createIndexedDbPrivateStore(callbacks: StoreCallbacks): PrivateStore {
  return createStore(callbacks, createAdapterIndexedDb());
}

export function createMemoryPrivateStore(callbacks: StoreCallbacks): PrivateStore {
  return createStore(callbacks, createAdapterMemory());
}

/** Remove usable memory keys and private ciphertext/wrapped keys for one driver. */
export async function clearPrivateStoreForOwner(ownerId: string) {
  clearPrivateMemory(ownerId);
  if (!ownerId) return;
  await clearIndexedDbRows(ownerId);
}

/** Fallback for identity changes that occur before the new gate knows the previous owner. */
export async function clearPrivateStores() {
  clearPrivateMemory();
  await clearIndexedDbRows();
}

/** Wire the browser store to the authorized gate request without exposing keys to React state. */
export function privateStoreCallbacks(request: GateRequest, sessionId: string, signal?: AbortSignal): StoreCallbacks {
  const call = (path: string, method?: string, body?: object) => {
    return request(path, signal ?? new AbortController().signal, method, body);
  };
  return {
    async registerKey(registration) {
      const result = await call('/device-keys', 'PUT', registration);
      if (!isRegistration(result)) throw new Error('The private key registration was rejected');
      return result;
    },
    async unwrapKey(registration) {
      const result = await call('/device-keys/unwrap', 'POST', registration);
      if (!result || typeof (result as { dataKey?: unknown }).dataKey !== 'string') {
        throw new Error('The private key could not be unlocked');
      }
      return { dataKey: (result as { dataKey: string }).dataKey };
    },
    async syncItems(batch) {
      const result = await call('/sessions/' + sessionId + '/sync', 'PUT', batch);
      if (!result || typeof result !== 'object' || !Array.isArray((result as { receipts?: unknown }).receipts)) {
        throw new Error('The sync response was invalid');
      }
      return result as { sessionId: string; receipts: SyncReceipt[] };
    },
    async syncState() {
      return parseSyncState(await call('/sessions/' + sessionId + '/sync'));
    },
  };
}
