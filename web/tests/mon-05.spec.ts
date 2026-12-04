import { createHash, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { expect, test, type Page, type Route } from '@playwright/test';

const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const accountApi = 'https://accounts.example.test/api/v1/account';
const sessionsApi = 'https://accounts.example.test/api/v1/sessions';
const api = 'https://accounts.example.test/api/v1';
const accountPath = '/api/v1/account';
const sessionsPath = '/api/v1/sessions';
const deviceKeysPath = '/api/v1/device-keys';
const qualificationPath = api + '/qualification/reaching';
const cameraId = 'synthetic-integrated-camera';
const syntheticAccount = 'synthetic-account';

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

const corsHeaders = {
  'access-control-allow-origin': origin ?? '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
};

function respondToPreflight(route: Route) {
  return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
}

async function signInFixture(page: Page, driver: string) {
  const userId = 'user_' + driver;
  const sessionId = 'sess_' + driver;
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = encode({ alg: 'RS256', typ: 'JWT', kid: 'synthetic', cat: 'cl_B7d4PD111AAA' }) + '.' + encode({
    sub: userId, sid: sessionId, iss: 'https://clerk.example.test', azp: origin,
    iat: now, nbf: now - 10, exp: now + 300, sts: 'active',
  });
  const token = data + '.' + sign('RSA-SHA256', Buffer.from(data), process.env.RAFIQ_LOCAL_CLERK_KEY!).toString('base64url');
  await page.context().addCookies([
    { url: origin!, name: '__session', value: token },
    { url: origin!, name: '__client_uat', value: String(now) },
  ]);
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.route('https://accounts.example.test/api/v1/recording-consent', (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: {
    revision: 'consent-0',
    settings: { enabled: false, behaviors: [], preSeconds: 3, postSeconds: 3 },
    catalog: {
      version: 'phase-1-fixture-1',
      behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking' },
    },
  } }));
  await page.addInitScript(({ userId, sessionId, token }) => {
    const authority = (userId: string, sessionId: string, token: string) => {
      const session = {
        id: sessionId, status: 'active', getToken: async () => token,
        lastActiveToken: { jwt: { claims: { sub: userId, sid: sessionId, sts: 'active' } } },
      };
      return {
        client: { sessions: [session] }, session, organization: null,
        user: {
          id: userId, deleteSelfEnabled: false,
          primaryEmailAddress: { id: 'idn_synthetic', emailAddress: 'verification@example.test' },
        },
      };
    };
    let resources = authority(userId, sessionId, token);
    const listeners = new Set<(resources: object) => void>();
    const clerk = {
      loaded: true, ...resources,
      __internal_lastEmittedResources: resources,
      on(event: string, listener: (status: string) => void) {
        if (event === 'status') queueMicrotask(() => listener('ready'));
      },
      off() {},
      addListener(listener: (resources: object) => void) {
        listeners.add(listener);
        queueMicrotask(() => listener(resources));
        return () => listeners.delete(listener);
      },
      mountUserProfile(node: HTMLElement) { node.textContent = 'Synthetic Clerk identity settings'; },
      unmountUserProfile(node: HTMLElement) { node.textContent = ''; },
      async signOut({ redirectUrl }: { redirectUrl: string }) {
        document.cookie = '__session=; path=/; max-age=0';
        document.cookie = '__client_uat=; path=/; max-age=0';
        window.location.assign(redirectUrl);
      },
    };
    Object.defineProperty(window, 'Clerk', { value: clerk });
    window.addEventListener('rafiq-fixture-switch', (event) => {
      const detail = (event as CustomEvent<{ userId: string; sessionId: string; token: string }>).detail;
      resources = authority(detail.userId, detail.sessionId, detail.token);
      Object.assign(clerk, resources, { __internal_lastEmittedResources: resources });
      for (const listener of listeners) listener(resources);
    });
  }, { userId, sessionId, token });
  return { userId, sessionId };
}

async function installCamera(page: Page) {
  await page.addInitScript(({ cameraId }) => {
    const state = { mode: 'granted', stopped: 0 };
    Object.assign(window, { syntheticCamera: state });
    const originalContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (args[0] === '2d' && this.width === 160 && this.height === 120) {
        return {
          drawImage() {},
          getImageData() {
            const data = new Uint8ClampedArray(160 * 120 * 4);
            for (let index = 0; index < data.length; index += 4) {
              const shade = (index / 4) % 2 === 0 ? 200 : 40;
              data[index] = shade; data[index + 1] = shade; data[index + 2] = shade; data[index + 3] = 255;
            }
            return { data, width: 160, height: 120 };
          },
        };
      }
      return (originalContext as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext;
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'videoinput', deviceId: cameraId, label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints?.audio !== false) throw new Error('Recording must request camera only');
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      const stream = canvas.captureStream(12);
      if (context) window.setInterval(() => {
        context.fillStyle = context.fillStyle === '#808080' ? '#888888' : '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }, 100);
      (window as unknown as { syntheticCamera: { stream?: MediaStream } }).syntheticCamera.stream = stream;
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => {
          state.stopped += 1;
          sessionStorage.setItem('syntheticCameraStopped', String(state.stopped));
          stop();
        };
      }
      return stream;
    };
  }, { cameraId });
}

function sessionRecord(sessionId: string, payload: Record<string, unknown>, endedAt: string | null = null) {
  return {
    sessionId, startedAt: payload.startedAt, endedAt,
    state: endedAt ? 'ended' : 'active', analyticsState: 'pending',
    lastDurableObservationMs: null, versions: payload.versions,
  };
}

async function routeApi(page: Page, accountId = syntheticAccount) {
  const starts: Record<string, unknown>[] = [];
  const ends: Record<string, unknown>[] = [];
  const registrations: Record<string, unknown>[] = [];
  const unwraps: Record<string, unknown>[] = [];
  const syncBatches: Record<string, unknown>[] = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const sessionDevices = new Map<string, string>();
  const syncs = new Map<string, { sessionId: string; receipts: Record<string, unknown>[]; durableItemIds: string[] }>();

  await page.route(accountApi + '**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(route.request().url()).pathname;
    if (path === accountPath) return route.fulfill({ json: { accountId, status: 'active', verified: true } });
    if (path === accountPath + '/workspace') {
      return route.fulfill({ json: { destination: 'dashboard', accountId, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === accountPath + '/privacy') {
      return route.fulfill({ json: { destination: 'privacy', accountId, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === accountPath + '/readiness') {
      return route.fulfill({ json: { destination: 'readiness', accountId, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === accountPath + '/session-context') {
      const url = new URL(route.request().url());
      return route.fulfill({ json: {
        destination: url.searchParams.get('destination'), accountId,
        acceptedVersion: 'controlled-use-1',
        sessionId: url.searchParams.get('sessionId'),
        deviceId: sessionDevices.get(url.searchParams.get('sessionId') ?? ''),
        state: sessions.get(url.searchParams.get('sessionId') ?? '')?.state ?? 'active',
      } });
    }
    if (path === accountPath + '/preferences') {
      return route.fulfill({ json: { cameraDeviceId: cameraId, warningAudio: false, warningVisibility: 'default' } });
    }
    throw new Error('Unexpected account API request: ' + path);
  });
  await page.route(api + '/device-keys**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'PUT' && path === deviceKeysPath) {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      registrations.push(body);
      return route.fulfill({ json: body });
    }
    if (route.request().method() === 'POST' && path === deviceKeysPath + '/unwrap') {
      const body = route.request().postDataJSON() as { wrappedKey: string };
      unwraps.push(body);
      return route.fulfill({ json: { dataKey: createHash('sha256').update(body.wrappedKey).digest('base64url') } });
    }
    throw new Error('Unexpected device key API request: ' + route.request().method() + ' ' + path);
  });
  await page.route(qualificationPath, (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: {
    state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1',
    summary: 'Reaching is Pending until approved evidence passes every gate.',
    gates: [
      ['reachingLabel', 'Standalone reaching label approved before scoring'],
      ['requiredCues', 'Passenger-seat and footwell cues with routine adjustments as contrasts'],
      ['timingCriteria', 'Reaching timing and pass criteria approved before scoring'],
      ['heldOutEvidence', 'Held-out exact-pipeline evidence with matching counts'],
      ['independentReview', 'Independent reviewer verification of evidence'],
      ['ownerApproval', 'Ali Sameh approval of the reaching result'],
    ].map(([id, label]) => ({ id, label, status: 'pending', evidenceRef: null, approvedBy: null, approvedAt: null })),
  } }));
  await page.route(sessionsApi + '**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const request = route.request();
    const suffix = new URL(request.url()).pathname.slice(sessionsPath.length);
    if (request.method() === 'GET' && suffix === '') {
      return route.fulfill({ json: {
        items: [...sessions.values()].reverse(), nextCursor: null,
      } });
    }
    if (/^\/[^/]+\/incidents\/[^/]+$/.test(suffix) && request.method() === 'PUT') {
      return route.fulfill({ json: { state: 'registered' } });
    }
    const match = /^\/([0-9a-f-]+)(\/(?:finalization|sync|analytics))?$/i.exec(suffix);
    if (!match) throw new Error('Unexpected session API request: ' + suffix);
    const sessionId = match[1];
    if (request.method() === 'PUT' && !match[2]) {
      const body = request.postDataJSON() as Record<string, unknown>;
      starts.push(body);
      const record = sessionRecord(sessionId, body);
      sessions.set(sessionId, record);
      sessionDevices.set(sessionId, String(body.deviceId ?? ''));
      return route.fulfill({ status: 201, json: record });
    }
    if (request.method() === 'PUT' && match[2] === '/sync') {
      const body = request.postDataJSON() as { items?: Array<{ itemId: string }> };
      syncBatches.push(body);
      const current = syncs.get(sessionId) ?? { sessionId, receipts: [] as Record<string, unknown>[], durableItemIds: [] as string[] };
      const receipts = (body.items ?? []).map((item) => ({
        itemId: item.itemId, status: 'committed', detail: null, durableAt: new Date().toISOString(),
      }));
      current.receipts.push(...receipts);
      current.durableItemIds.push(...receipts.map((receipt) => String(receipt.itemId)));
      syncs.set(sessionId, current);
      return route.fulfill({ json: { sessionId, receipts } });
    }
    if (request.method() === 'PUT' && match[2] === '/finalization') {
      const body = request.postDataJSON() as Record<string, unknown>;
      ends.push(body);
      const interrupted = body.kind === 'interrupted';
      const record = {
        ...sessionRecord(sessionId, sessions.get(sessionId) ?? {},
          interrupted ? new Date().toISOString() : body.endedAt as string),
        finalizationKind: interrupted ? 'interrupted' : 'normal',
      };
      sessions.set(sessionId, record);
      return route.fulfill({ json: record });
    }
    if (request.method() === 'GET' && match[2] === '/sync') {
      return route.fulfill({ json: syncs.get(sessionId) ?? { sessionId, receipts: [], durableItemIds: [] } });
    }
    if (request.method() === 'GET' && match[2] === '/analytics') {
      const ended = sessions.get(sessionId)?.state === 'ended';
      return route.fulfill({ json: {
        state: ended ? 'unavailable' : 'pending',
        reason: ended ? 'No validated R output is available for this session.' : 'The session is still open.',
        result: null,
      } });
    }
    const record = sessions.get(sessionId);
    if (!record) return route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
    return route.fulfill({ json: record });
  });
  return { starts, ends, registrations, unwraps, syncBatches, syncs };
}

async function privateStoreSnapshot(page: Page) {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rafiq-private-store');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Private store unavailable'));
    });
    try {
      const read = (name: string) => new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const request = database.transaction(name, 'readonly').objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result as Record<string, unknown>[]);
        request.onerror = () => reject(request.error ?? new Error('Private read failed'));
      });
      return { keys: await read('keys'), items: await read('items') };
    } finally {
      database.close();
    }
  });
}

test('MON-05 encrypts the local queue, syncs receipts and finalizes with committed IDs', async ({ page }) => {
  await signInFixture(page, 'mon05sync');
  await installCamera(page);
  const apiState = await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false');
  await expect(main.getByText(/wrapped with synthetic AES-KW/)).toBeVisible();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });

  const stored = await privateStoreSnapshot(page);
  expect(stored.keys.length).toBeGreaterThan(0);
  expect(stored.items.length).toBeGreaterThan(0);
  expect(stored.keys.every((key) => !('dataKey' in key) && typeof key.wrappedKey === 'string')).toBe(true);
  expect(stored.items.every((item) => /^[A-Za-z0-9_-]+$/.test(String(item.payload)))).toBe(true);
  expect(JSON.stringify(stored.items)).not.toContain('drowsiness');

  expect(apiState.registrations.length).toBeGreaterThan(0);
  expect(apiState.unwraps.length).toBeGreaterThan(0);
  expect((apiState.registrations[0] as { algorithm: string }).algorithm).toBe('aes-kw-fixture');
  expect(apiState.syncBatches.length).toBeGreaterThan(0);
  const receipts = apiState.syncBatches.flatMap((batch) => (batch as { items?: unknown[] }).items ?? []);
  expect(receipts.length).toBeGreaterThan(0);

  await main.getByRole('button', { name: 'End session' }).click();
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(page).toHaveURL(/\/account\/summary\?session=/);
  expect(apiState.ends).toHaveLength(1);
  expect((apiState.ends[0].requiredItemIds as unknown[]).length).toBeGreaterThan(0);
  await expect(main.getByText(/required record.* committed with durable receipts/)).toBeVisible();
  await expect(main.getByText(/Unavailable — no validated result/)).toBeVisible();
  await expect(main.getByText(/Pending — Reaching is Pending until approved evidence passes every gate/)).toBeVisible();
});

test('MON-05 clears wrapped keys and ciphertext when the driver identity changes', async ({ page }) => {
  const identity = await signInFixture(page, 'mon05owner');
  await installCamera(page);
  const apiState = await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });
  expect((await privateStoreSnapshot(page)).keys.length).toBeGreaterThan(0);

  await page.evaluate(({ sessionId }) => window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', {
    detail: { userId: 'user_mon05other', sessionId: 'sess_mon05other', token: 'synthetic-driver-other', previousSessionId: sessionId },
  })), { sessionId: identity.sessionId });

  await expect.poll(async () => (await privateStoreSnapshot(page)).keys.length).toBe(0);
  await expect.poll(async () => (await privateStoreSnapshot(page)).items.length).toBe(0);
  expect(apiState.registrations.length).toBeGreaterThan(0);
});

test('MON-05 restores the server-bound device after a session restart', async ({ page }) => {
  await signInFixture(page, 'mon05device');
  await installCamera(page);
  const apiState = await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });

  const sessionId = new URL(page.url()).searchParams.get('session')!;
  const boundDeviceId = (apiState.registrations[0] as { deviceId: string }).deviceId;
  await page.evaluate((id) => sessionStorage.removeItem('rafiq-session-device-' + id), sessionId);
  await page.reload();
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });
  expect(await page.evaluate((id) => sessionStorage.getItem('rafiq-session-device-' + id), sessionId)).toBe(boundDeviceId);
});

test('MON-05 a restriction clears only the named driver store', async ({ page, context }) => {
  await signInFixture(page, 'mon05ownerA');
  await installCamera(page);
  await routeApi(page, 'account-a');
  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });
  const sessionA = new URL(page.url()).searchParams.get('session');
  const keysFor = async (target: Page, ownerId: string) =>
    (await privateStoreSnapshot(target)).keys.filter((key) => key.ownerId === ownerId).length;
  expect(await keysFor(page, 'account-a')).toBeGreaterThan(0);

  const other = await context.newPage();
  await signInFixture(other, 'mon05ownerB');
  await installCamera(other);
  await routeApi(other, 'account-b');
  const otherMain = other.getByRole('main');
  await other.goto(origin + '/account/readiness');
  await otherMain.getByRole('button', { name: 'Enable camera' }).click();
  await otherMain.getByRole('button', { name: 'Start session' }).click();
  await expect(other).toHaveURL(/\/account\/session\?session=/);
  await otherMain.getByRole('button', { name: 'Enable camera' }).click();
  await expect(otherMain.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });
  const otherKeys = await keysFor(other, 'account-b');
  expect(otherKeys).toBeGreaterThan(0);

  await other.evaluate((detail) => {
    const channel = new BroadcastChannel('rafiq-private-access');
    channel.postMessage(detail);
    channel.close();
  }, { type: 'restricted', userId: 'user_mon05ownerA', sessionId: sessionA, supportContact: 'support@example.test' });

  await expect.poll(async () => keysFor(page, 'account-a')).toBe(0);
  await expect.poll(async () => keysFor(other, 'account-b')).toBe(otherKeys);
});

test('MON-05 real camera loss pauses observation until the view is rechecked and resumed', async ({ page }) => {
  await signInFixture(page, 'mon05camera');
  await installCamera(page);
  await routeApi(page);
  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });

  await page.evaluate(() => {
    const stream = (window as unknown as { syntheticCamera: { stream?: MediaStream } }).syntheticCamera.stream;
    stream?.getVideoTracks()[0].dispatchEvent(new Event('ended'));
  });
  await expect(main.getByText(/Observation-loss pause/)).toBeVisible();
  await expect(main.getByRole('button', { name: 'Resume monitoring' })).toBeDisabled();
  await main.getByRole('button', { name: 'Recheck view' }).click();
  await expect(main.getByRole('button', { name: 'Resume monitoring' })).toBeEnabled();
  await main.getByRole('button', { name: 'Resume monitoring' }).click();
  await expect(main.getByText(/Monitoring resumed/)).toBeVisible();
});

test('DAT-01 recovers an encrypted clip after reload and converges after a lost upload response', async ({ page, context }) => {
  test.setTimeout(60_000);
  await signInFixture(page, 'dat01owner');
  await installCamera(page);
  const apiState = await routeApi(page);
  await page.route(api + '/recording-consent', (route) => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ json: {
      revision: 'consent-1',
      settings: { enabled: true, behaviors: ['drowsiness', 'distraction'], preSeconds: 0, postSeconds: 0 },
      catalog: { version: 'phase-1-fixture-1', behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction' } },
    } }));
  const registered = new Set<string>();
  const uploaded: Buffer[] = [];
  await page.route(api + '/clips/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const [, clipId, suffix] = /\/clips\/([^/]+)(\/content)?$/.exec(route.request().url())!;
    if (!suffix) {
      registered.add(clipId);
      return route.fulfill({ json: { state: 'pending' } });
    }
    expect(registered.has(clipId)).toBe(true);
    expect(route.request().headers()['content-type']).toBe('video/webm');
    uploaded.push(route.request().postDataBuffer()!);
    if (uploaded.length === 1) return route.abort('failed');
    return route.fulfill({ json: { state: 'available' } });
  });

  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: /Save incident clips/ }).check();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible();
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  const resume = main.getByRole('button', { name: 'Resume monitoring' });
  await expect(resume).toBeEnabled();
  await resume.click();
  await context.setOffline(true);
  await main.getByRole('button', { name: 'Synthetic drowsiness', exact: true }).click();
  await expect(main.getByText(/Warning: Drowsiness\./).first()).toBeVisible({ timeout: 10_000 });
  await main.getByRole('button', { name: 'Quiet view', exact: true }).click();
  await expect.poll(() => page.evaluate(async () => {
    const databases = await indexedDB.databases();
    if (!databases.some((database) => database.name === 'rafiq-clip-store')) return false;
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('rafiq-clip-store');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const read = database.transaction('clips').objectStore('clips').getAll();
        read.onsuccess = () => resolve(read.result.some((clip) => clip.state === 'queued'
          && typeof clip.ciphertext === 'string' && clip.ciphertext.length > 0));
        read.onerror = () => reject(read.error);
      });
    } finally {
      database.close();
    }
  }), { timeout: 15_000 }).toBe(true);
  expect(uploaded).toHaveLength(0);

  await page.goto('about:blank');
  await context.setOffline(false);
  const ownerCookies = await context.cookies(origin!);
  const other = await context.newPage();
  await signInFixture(other, 'dat01other');
  const otherApi = await routeApi(other, 'other-account');
  const summary = origin + '/account/summary?session=' + sessionId;
  await other.goto(summary);
  await expect(other.getByRole('heading', { name: /unavailable/i })).toBeVisible();
  expect(otherApi.unwraps).toHaveLength(0);
  expect(uploaded).toHaveLength(0);
  await other.close();
  await context.addCookies(ownerCookies);
  await page.goto(summary);
  await main.getByRole('button', { name: 'Recover session' }).click();
  await expect(main.getByRole('heading', { name: 'Session interrupted' })).toBeVisible();
  await expect(main.getByText(/required record.* committed with durable receipts/)).toBeVisible();
  await expect(main.getByText('1 available', { exact: true })).toBeVisible({ timeout: 15_000 });
  expect(apiState.ends).toHaveLength(1);
  expect(apiState.ends[0].kind).toBe('interrupted');
  expect(registered.size).toBe(1);
  expect(uploaded).toHaveLength(2);
  expect(uploaded[0].subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  expect(uploaded[1]).toEqual(uploaded[0]);
  const playback = await page.evaluate(async (bytes) => {
    const video = document.createElement('video');
    video.muted = true;
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'video/webm' }));
    video.src = url;
    try {
      await video.play();
      return { duration: video.duration, width: video.videoWidth, height: video.videoHeight };
    } finally {
      video.pause();
      URL.revokeObjectURL(url);
    }
  }, [...uploaded[0]]);
  expect(playback.duration).toBeGreaterThan(0);
  expect(playback.duration).toBeLessThanOrEqual(30);
  expect(playback.width).toBe(640);
  expect(playback.height).toBe(360);
  const evidence = test.info().outputPath('synthetic-incident.webm');
  await writeFile(evidence, uploaded[0]);
  await test.info().attach('synthetic-incident.webm', { path: evidence, contentType: 'video/webm' });
});
