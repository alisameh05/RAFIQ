import { reviewViewports, verifyReviewLayout } from './review-viewports';
import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Page, type Route } from '@playwright/test';
import { webmFrame, webmHeader } from '../app/account/clip-webm';
import { corsHeaders, fixtureIdentity, respondToPreflight, signInFixture } from './analysis-fixture';

const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const accountApi = 'https://accounts.example.test/api/v1/account';
const sessionsApi = 'https://accounts.example.test/api/v1/sessions';
const accountPath = '/api/v1/account';
const sessionsPath = '/api/v1/sessions';
const api = 'https://accounts.example.test/api/v1';
const deviceKeysPath = '/api/v1/device-keys';
const qualificationPath = api + '/qualification/reaching';
const durableReviewApi = process.env.RAFIQ_DAT04_BROWSER_API;
const cameraId = 'synthetic-integrated-camera';
const syntheticAccount = 'synthetic-account';
const canonicalUuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

test('EME-01 manages private emergency settings with keyboard and lost responses', async ({ page, browser, request }) => {
  test.skip(!durableReviewApi, 'Requires the authenticated PostgreSQL browser fixture.');
  const emergency = '/api/v1/emergency';
  const main = page.getByRole('main');
  const order = page.getByRole('list', { name: 'Contact order' });
  const sharing = page.getByRole('checkbox', { name: 'Share precise location with emergency contacts' });
  const add = page.getByRole('button', { name: 'Add contact' });
  const name = page.getByRole('textbox', { name: 'Contact name' });
  const email = page.getByRole('textbox', { name: 'Email address' });
  const submit = page.getByRole('button', { name: 'Save contact', exact: true });
  const driverA = { 'x-rafiq-fixture-driver': 'emergency-a' };
  const driverB = { 'x-rafiq-fixture-driver': 'emergency-b' };
  const initial = await request.get(durableReviewApi + emergency + '/settings', { headers: driverA });
  expect(initial.ok()).toBe(true);
  for (const { contactId } of (await initial.json()).contacts) {
    const cleanup = await request.delete(durableReviewApi + emergency + '/contacts/' + contactId, { headers: driverA });
    expect(cleanup.status()).toBe(204);
  }
  const resetConsent = await request.put(durableReviewApi + emergency + '/location-consent', {
    headers: driverA, data: { sharePreciseLocation: false },
  });
  expect(resetConsent.ok()).toBe(true);
  const driverAToken = await signInFixture(page, 'eme01-driver-a');
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.addEventListener('rafiq-fixture-visibility', (event) => {
      hidden = (event as CustomEvent<boolean>).detail;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
  const setHidden = (value: boolean) => page.evaluate((detail) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-visibility', { detail })), value);
  let loadFailure = true;
  let contactSaves = 0;
  let contactCommitted = false;
  const contactResponse = Promise.withResolvers<void>();
  let droppedConsent = false;
  let droppedRemoval = false;
  const proxy = async (route: Route, owner: Record<string, string>, token: string) => {
    const call = route.request();
    const target = new URL(call.url());
    if (call.method() === 'OPTIONS') return respondToPreflight(route);
    if (call.headers().authorization !== 'Bearer ' + token) {
      return route.fulfill({ status: 401, headers: corsHeaders, json: { code: 'authentication_required' } });
    }
    const isA = owner === driverA;
    if (isA && loadFailure && target.pathname === emergency + '/settings') {
      loadFailure = false;
      return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'account_unavailable' } });
    }
    const isFirstContactSave = isA && call.method() === 'PUT' && target.pathname.startsWith(emergency + '/contacts/')
      && call.postDataJSON().name === 'Casey Example';
    if (isFirstContactSave && ++contactSaves === 1) {
      return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'account_unavailable' } });
    }
    const response = await route.fetch({ url: durableReviewApi + target.pathname + target.search,
      headers: { ...owner, 'content-type': 'application/json' } });
    if (isFirstContactSave && contactSaves === 2 && response.status() === 201) {
      contactCommitted = true;
      await contactResponse.promise;
      return route.abort('failed').catch(() => {});
    }
    if (isA && !droppedConsent && target.pathname === emergency + '/location-consent' && response.ok()) {
      droppedConsent = true;
      return route.abort('failed');
    }
    if (isA && !droppedRemoval && call.method() === 'DELETE' && response.status() === 204) {
      droppedRemoval = true;
      return route.abort('failed');
    }
    return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
  };
  await page.route(api + '/**', (route) => proxy(route, driverA, driverAToken));
  await page.goto(origin + '/account/readiness');
  await page.getByRole('link', { name: 'Emergency contacts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Emergency contacts' })).toBeFocused();
  await expect(main.getByRole('alert')).toContainText('couldn’t be loaded');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('No emergency contacts saved.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Return to stationary readiness' })).toHaveAttribute('href', '/account/readiness');

  await add.focus();
  await add.press('Enter');
  await expect(name).toBeFocused();
  await name.fill('Casey Example');
  await submit.press('Enter');
  await expect(email).toBeFocused();
  await expect(page.getByText('Enter a valid email address.')).toBeVisible();
  await email.fill('casey@example.net');
  await submit.press('Enter');
  await expect(main.getByRole('alert')).toContainText('Your draft is ready to retry');
  await expect(name).toHaveValue('Casey Example');
  await expect(email).toHaveValue('casey@example.net');
  await submit.press('Enter');
  try {
    await expect.poll(() => contactCommitted).toBe(true);
    await setHidden(true);
    await expect(name).toHaveCount(0);
  } finally {
    contactResponse.resolve();
    await setHidden(false);
  }
  await expect(page.getByRole('button', { name: 'Edit Casey Example' })).toBeFocused();
  await expect(name).toHaveCount(0);
  await expect(order.getByText('Channel not qualified')).toHaveCount(1);
  await expect.poll(() => contactSaves).toBe(2);

  await add.press('Enter');
  await name.fill('Morgan Example');
  await email.fill('long-contact-address-'.repeat(3) + '@fixture.example.net');
  await submit.press('Enter');
  await expect(page.getByText('2 of 2 saved')).toBeVisible();
  await expect(add).toHaveCount(0);
  const rows = order.getByRole('heading');
  await expect(rows).toHaveText([/First contact.*Casey Example/, /Second contact.*Morgan Example/]);
  await page.getByRole('button', { name: 'Move down Casey Example' }).press('Enter');
  await expect(rows).toHaveText([/First contact.*Morgan Example/, /Second contact.*Casey Example/]);
  await expect(order).toMatchAriaSnapshot(`
    - list "Contact order":
      - listitem:
        - heading "First contact · Morgan Example" [level=3]
      - listitem:
        - heading "Second contact · Casey Example" [level=3]
  `);
  await expect(page.getByRole('button', { name: 'Move up Casey Example' })).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: 'Casey Example is now second contact.' })).toHaveCount(1);

  await page.getByRole('button', { name: 'Edit Casey Example' }).press('Enter');
  await expect(name).toBeFocused();
  await email.fill('casey-updated@example.net');
  await page.getByRole('button', { name: 'Save changes' }).press('Enter');
  await expect(order.getByText(/casey-updated@example\.net/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit Casey Example' })).toBeFocused();

  const before = await request.get(durableReviewApi + emergency + '/settings', { headers: driverA });
  const [morgan, casey] = (await before.json()).contacts;
  const bWrite = await request.put(durableReviewApi + emergency + '/contacts/' + casey.contactId, {
    headers: driverB, data: { name: 'Unauthorized replacement', email: 'other@example.net' },
  });
  expect(bWrite.status()).toBe(404);
  expect((await request.delete(durableReviewApi + emergency + '/contacts/' + casey.contactId, { headers: driverB })).status()).toBe(404);

  await sharing.press('Space');
  await expect(sharing).toBeChecked();
  await expect(page.getByRole('status').filter({ hasText: 'Location sharing saved on.' })).toBeVisible();
  expect(droppedConsent).toBe(true);
  const preview = page.getByRole('region', { name: 'Alert message preview' });
  await expect(preview.getByText('RAFIQ observed sustained signs of drowsiness for Jordan Lee at 10:30 AM. Please call Jordan Lee to check on them.')).toHaveCount(2);
  await expect(preview.getByText('Location unavailable.')).toBeVisible();
  await expect(preview.getByText('Example map location · 51.50°, −0.12°')).toBeVisible();
  await expect(page.getByText(/24 hours after capture.*Recipients control copies/)).toBeVisible();

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 640, height: 900 });
  await page.evaluate(() => { document.body.style.zoom = '2'; });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.evaluate(() => { document.body.style.zoom = ''; });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: test.info().outputPath('eme-01-settings.png'), animations: 'disabled' });

  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    const otherToken = await signInFixture(other, 'eme01-driver-b');
    await other.route(api + '/**', (route) => proxy(route, driverB, otherToken));
    await other.goto(origin + '/account/emergency-contacts');
    await expect(other.getByText('No emergency contacts saved.')).toBeVisible();
    await expect(other.getByRole('checkbox', { name: 'Share precise location with emergency contacts' })).not.toBeChecked();
    await expect(other.getByText(/Casey Example|Morgan Example/)).toHaveCount(0);
    await expect(sharing).toBeChecked();
  } finally {
    await otherContext.close();
  }

  const removedElsewhere = await request.delete(durableReviewApi + emergency + '/contacts/' + morgan.contactId, { headers: driverA });
  expect(removedElsewhere.status()).toBe(204);
  await page.getByRole('button', { name: 'Move up Casey Example' }).press('Enter');
  await expect(main.getByRole('alert')).toContainText('The contact list changed elsewhere.');
  await expect(rows).toHaveText([/First contact.*Casey Example/]);

  const opener = page.getByRole('button', { name: 'Remove Casey Example' });
  await opener.press('Enter');
  const dialog = page.getByRole('alertdialog', { name: 'Remove Casey Example?' });
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeFocused();
  await cancel.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.press('Enter');
  await expect(cancel).toBeFocused();
  await cancel.press('Tab');
  const remove = dialog.getByRole('button', { name: 'Remove contact' });
  await expect(remove).toBeFocused();
  await remove.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
  expect(droppedRemoval).toBe(true);
  await expect(page.getByText('No emergency contacts saved.')).toBeVisible();
  await expect(sharing).toBeChecked();
  await sharing.press('Space');
  await expect(sharing).not.toBeChecked();
  await page.getByRole('link', { name: 'Return to stationary readiness' }).click();
  await expect(page.getByRole('heading', { name: 'Stationary readiness' })).toBeVisible();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('EME-01 exposes saved destinations and all eligibility reasons to assistive technology', async ({ page }) => {
  await signInFixture(page, 'eme01-eligibility');
  await page.route(accountApi, (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route)
    : route.fulfill({ headers: corsHeaders, json: { accountId: syntheticAccount, verified: true, status: 'active' } }));
  const availableChannels = [{ channel: 'email', status: 'notQualified' }];
  const first = { contactId: randomUUID(), name: 'First Example', destinationVersion: randomUUID(),
    email: 'first@example.net' };
  const second = { contactId: randomUUID(), name: 'Second Example', destinationVersion: randomUUID(),
    email: 'second@example.net' };
  let eligible = false;
  await page.route(api + '/emergency/settings', (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route)
    : route.fulfill({ headers: corsHeaders, json: {
      messageTemplate: 'RAFIQ observed sustained signs of drowsiness for [driver name] at [time]. Please call [driver name] to check on them.',
      availableChannels, sharePreciseLocation: false,
      contacts: [
        { ...first, channels: [{ channel: 'email', status: eligible ? 'eligible' : 'notQualified' }] },
        { ...second, channels: [{ channel: 'email', status: 'unavailable' }] },
      ],
    } }));
  await page.goto(origin + '/account/emergency-contacts');
  const order = page.getByRole('list', { name: 'Contact order' });
  await expect(order).toBeVisible();
  const tree = await order.ariaSnapshot();
  for (const status of ['Channel not qualified', 'Unavailable']) {
    expect(tree).toContain('Saved ' + status);
  }
  eligible = true;
  await page.reload();
  await expect.poll(async () => order.ariaSnapshot()).toContain('Saved Eligible');
});

async function installCamera(page: Page, initial: 'granted' | 'denied', dark = false) {
  await page.addInitScript(({ cameraId, initial, dark }) => {
    const storedStops = Number(sessionStorage.getItem('syntheticCameraStopped') ?? 0);
    const state = { mode: initial, dark, stopped: Number.isFinite(storedStops) ? storedStops : 0 };
    Object.assign(window, { syntheticCamera: state });
    const originalContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (args[0] === '2d' && this.width === 160 && this.height === 120) {
        return {
          drawImage() {},
          getImageData() {
            const data = new Uint8ClampedArray(160 * 120 * 4);
            for (let index = 0; index < data.length; index += 4) {
              const shade = state.dark ? 5 : (index / 4) % 2 === 0 ? 200 : 40;
              data[index] = shade;
              data[index + 1] = shade;
              data[index + 2] = shade;
              data[index + 3] = 255;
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
    navigator.mediaDevices.getUserMedia = async () => {
      if (state.mode === 'denied') throw new DOMException('Fixture denied', 'NotAllowedError');
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      const stream = canvas.captureStream();
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => {
          state.stopped += 1;
          try { sessionStorage.setItem('syntheticCameraStopped', String(state.stopped)); } catch { /* storage may be unavailable */ }
          stop();
        };
      }
      return stream;
    };
  }, { cameraId, initial, dark });
}

async function setCameraMode(page: Page, mode: 'granted' | 'denied') {
  await page.evaluate((next) => {
    (window as unknown as { syntheticCamera: { mode: string } }).syntheticCamera.mode = next;
  }, mode);
}

async function cameraStopped(page: Page) {
  return page.evaluate(() => Number(sessionStorage.getItem('syntheticCameraStopped') ?? 0));
}

function sessionRecord(sessionId: string, payload: Record<string, unknown>, endedAt: string | null = null) {
  return {
    sessionId,
    startedAt: payload.startedAt,
    endedAt,
    state: endedAt ? 'ended' : 'active',
    analyticsState: 'pending',
    lastDurableObservationMs: null,
    versions: payload.versions,
  };
}

async function routeApi(page: Page, options: {
  failAdmission?: boolean; admissionResponses?: Array<'lost' | 'malformed'>; loseFirstEndResponse?: boolean;
} = {}) {
  let failAdmission = options.failAdmission ?? false;
  let acceptedVersion = 'controlled-use-1';
  const starts: Record<string, unknown>[] = [];
  const incidents: Array<{ sessionId: string; incidentId: string; behaviors: string[] }> = [];
  const startRequests: Array<{ id: string; body: string | null }> = [];
  const admissionResponses = [...(options.admissionResponses ?? [])];
  const ends: Record<string, unknown>[] = [];
  const endRequests: Array<string | null> = [];
  const sessions = new Map<string, Record<string, unknown>>();
  const syncs = new Map<string, { sessionId: string; receipts: Record<string, unknown>[]; durableItemIds: string[] }>();
  await page.route(accountApi + '**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(route.request().url()).pathname;
    const account = { accountId: syntheticAccount, status: 'active', verified: true };
    if (path === accountPath) return route.fulfill({ json: account });
    if (path === accountPath + '/workspace') {
      return route.fulfill({ json: { destination: 'dashboard', accountId: syntheticAccount, acceptedVersion } });
    }
    if (path === accountPath + '/readiness') {
      expect(route.request().method()).toBe('POST');
      return route.fulfill({ json: { destination: 'readiness', accountId: syntheticAccount, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === accountPath + '/session-context') {
      const url = new URL(route.request().url());
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const admission = startRequests.find((entry) => entry.id === sessionId);
      return route.fulfill({ json: {
        destination: url.searchParams.get('destination'),
        accountId: syntheticAccount,
        acceptedVersion: 'controlled-use-1',
        sessionId,
        state: sessions.get(sessionId)?.state,
        operatingMode: admission?.body ? JSON.parse(admission.body).readiness.operatingMode : 'stationary',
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
      return route.fulfill({ json: route.request().postDataJSON() });
    }
    if (route.request().method() === 'POST' && path === deviceKeysPath + '/unwrap') {
      const body = route.request().postDataJSON() as { wrappedKey: string };
      return route.fulfill({ json: { dataKey: createHash('sha256').update(body.wrappedKey).digest('base64url') } });
    }
    throw new Error('Unexpected device key API request: ' + path);
  });
  await page.route(qualificationPath, (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: {
    state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1',
    summary: 'Reaching is Pending until approved evidence passes every gate.', gates: [],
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
    const incidentMatch = new RegExp(
      '^/(' + canonicalUuid + ')/incidents/(' + canonicalUuid + ')$', 'i',
    ).exec(suffix);
    if (request.method() === 'PUT' && incidentMatch) {
      const sessionId = incidentMatch[1];
      const incidentId = incidentMatch[2];
      if (!sessions.has(sessionId)) return route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
      const behaviors = new URL(request.url()).searchParams.get('behaviors')?.split(',').filter(Boolean) ?? [];
      incidents.push({ sessionId, incidentId, behaviors });
      return route.fulfill({ json: { sessionId, incidentId, state: 'registered' } });
    }
    if (request.method() === 'GET' && suffix.endsWith('/clip')) {
      return route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
    }
    const match = /^\/([0-9a-f-]+)(\/(?:finalization|sync|analytics))?$/i.exec(suffix);
    if (!match) throw new Error('Unexpected session API request: ' + suffix);
    const sessionId = match[1];
    if (request.method() === 'PUT' && !match[2]) {
      const body = request.postDataJSON() as Record<string, unknown>;
      starts.push(body);
      startRequests.push({ id: sessionId, body: request.postData() });
      if (failAdmission) return route.fulfill({ status: 503, json: { code: 'account_unavailable' } });
      const existing = sessions.get(sessionId);
      const record = existing ?? sessionRecord(sessionId, body);
      sessions.set(sessionId, record);
      const outcome = admissionResponses.shift();
      if (outcome === 'lost') return route.abort('failed');
      if (outcome === 'malformed') return route.fulfill({ status: existing ? 200 : 201, body: '{' });
      return route.fulfill({ status: existing ? 200 : 201, json: record });
    }
    if (request.method() === 'PUT' && match[2] === '/sync') {
      const body = request.postDataJSON() as { items?: Array<{ itemId: string }> };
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
      endRequests.push(request.postData());
      const record = sessionRecord(sessionId, sessions.get(sessionId) ?? { startedAt: new Date().toISOString(), versions: {} }, body.endedAt as string);
      sessions.set(sessionId, record);
      if (options.loseFirstEndResponse && ends.length === 1) return route.abort('failed');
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
  return {
    starts, startRequests, ends, endRequests, syncs, sessions, incidents,
    allowAdmission() { failAdmission = false; },
    setAcceptedVersion(value: string) { acceptedVersion = value; },
  };
}

async function captureEmergencyRequests(page: Page) {
  const requests: string[] = [];
  await page.route((url) => /^\/api\/v1\/(?:sessions\/[^/]+\/)?emergency(?:\/|$)/.test(url.pathname), (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  return requests;
}

test('MON-01 takes a synthetic session from camera readiness to an owner-scoped summary', async ({ page }) => {
  await signInFixture(page, 'mon01');
  await installCamera(page, 'granted');
  const { starts, ends } = await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/dashboard');
  await expect(main.getByRole('link', { name: 'Start session' })).toBeVisible();
  await main.getByRole('link', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/readiness$/);
  await expect(main.getByRole('heading', { name: 'Stationary readiness' })).toBeFocused();

  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'true');
  await expect(main.getByText('Synthetic fixture only. No vision model is initialized and no observation is produced.')).toBeVisible();
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.click();

  await expect(page).toHaveURL(/\/account\/session\?session=/);
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeFocused();
  await expect(main.getByText('Synthetic cue fixture only. Camera frames are not analyzed by a model in this build.')).toBeVisible();
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15000 });

  const end = main.getByRole('button', { name: 'End session' });
  await end.click();
  const stay = main.getByRole('button', { name: 'Stay in session' });
  const confirm = main.getByRole('dialog').getByRole('button', { name: 'End session' });
  await expect(stay).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(confirm).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(stay).toBeFocused();
  await stay.click();
  await expect(end).toBeFocused();
  await expect(page).toHaveURL(new RegExp('/account/session\\?session=' + sessionId));
  await end.click();
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).click();

  await expect(page).toHaveURL(new RegExp('/account/summary\\?session=' + sessionId));
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeFocused();
  await expect(main.getByText(/required record.* committed with durable receipts/)).toBeVisible();
  await expect(main.getByText(/Unavailable — no validated result/)).toBeVisible();
  await expect(main.getByText(/Pending — Reaching is Pending until approved evidence passes every gate/)).toBeVisible();
  await expect(main.getByText('Recording off for this session')).toBeVisible();
  await expect(main.getByText('Stopped before finalization.')).toBeVisible();

  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({
    readiness: {
      cameraReady: true, assetsReady: true, stationary: true,
      recordingDecision: 'declined', operatingMode: 'stationary', supervisorDelegated: false,
    },
    consentRevision: 'consent-0',
  });
  expect(ends).toHaveLength(1);
  expect(ends[0]).toMatchObject({ kind: 'normal' });
  expect(Array.isArray(ends[0].requiredItemIds)).toBe(true);
  expect((ends[0].requiredItemIds as unknown[]).length).toBeGreaterThan(0);
  expect(await cameraStopped(page)).toBeGreaterThanOrEqual(1);
});

test('MON-01 replays a lost End response without restarting the camera or changing the manifest', async ({ page }) => {
  await signInFixture(page, 'end-replay');
  await installCamera(page, 'granted');
  const { endRequests } = await routeApi(page, { loseFirstEndResponse: true });
  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.click();
  await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15_000 });

  await main.getByRole('button', { name: 'End session' }).click();
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(main.getByRole('alert')).toHaveText(/The camera is off/);
  await expect(main.getByRole('button', { name: 'Enable camera' })).toHaveCount(0);
  const stopped = await cameraStopped(page);
  expect(stopped).toBeGreaterThan(0);
  await main.getByRole('button', { name: 'End session' }).click();
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeVisible();
  expect(endRequests).toHaveLength(2);
  expect(endRequests[1]).toBe(endRequests[0]);
});

test('EME-02 admits a delegated supervisor and restarts the countdown after manual stationary resume', async ({ page }) => {
  await signInFixture(page, 'eme02-countdown');
  await installCamera(page, 'granted');
  const { starts } = await routeApi(page);
  const deliveries = await captureEmergencyRequests(page);
  const simulateMotion = (moving: boolean) => page.evaluate((detail) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-motion', { detail })), moving);
  const cue = (scenario: string) => page.evaluate((name) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-cue', { detail: { scenario: name } })), scenario);
  await page.clock.install();
  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  const start = main.getByRole('button', { name: 'Start session' });
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  await expect(start).toHaveAttribute('aria-disabled', 'true');
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  await main.getByRole('button', { name: 'Revoke supervisor access' }).click();
  await expect(start).toHaveAttribute('aria-disabled', 'true');
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.click();
  await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({
    readiness: { stationary: true, operatingMode: 'supervised', supervisorDelegated: true },
  });
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  const resume = main.getByRole('button', { name: 'Resume monitoring' });
  if (await resume.isEnabled()) await resume.press('Enter');
  const stoppedBeforeMotion = await cameraStopped(page);

  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  await simulateMotion(true);
  await expect(main.getByText(/Passive supervised presentation/)).toBeVisible();
  await expect(main.getByRole('button', { name: 'Enable camera' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'End session' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Revoke supervisor access' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Sync records now' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'RAFIQ home' })).toHaveCount(0);
  const cancellation = main.getByRole('button', { name: 'Cancel contact alert' });
  await cue('drowsiness');
  await page.clock.runFor(10_000);
  await expect(cancellation).toHaveCount(0);
  await page.clock.runFor(100);
  await expect(cancellation).toBeVisible();
  await expect(main.getByRole('timer')).toHaveText('15 seconds left to cancel');
  await expect(main.getByRole('alert').filter({ hasText: 'Contact alert countdown started.' })).toHaveCount(1);
  await main.getByRole('button', { name: 'Acknowledge warning' }).press('Enter');
  await expect(cancellation).toBeVisible();
  await cancellation.focus();
  await cue('loss');
  await page.clock.runFor(100);
  await expect(cancellation).toHaveCount(0);
  await expect(main.getByText('Contact alert stopped. Observation was lost.')).toBeFocused();
  await cue('quiet');
  await page.clock.runFor(100);
  await expect(resume).toHaveCount(0);
  await simulateMotion(false);
  expect(await cameraStopped(page)).toBe(stoppedBeforeMotion);
  await expect(page.getByRole('link', { name: 'RAFIQ home' })).toBeVisible();
  await expect(resume).toBeEnabled();
  await resume.press('Enter');
  await cue('drowsiness');
  await page.clock.runFor(10_000);
  await expect(cancellation).toHaveCount(0);
  await page.clock.runFor(100);
  await expect(main.getByRole('timer')).toHaveText('15 seconds left to cancel');
  await page.clock.runFor(14_900);
  await expect(main.getByRole('timer')).toHaveText('1 second left to cancel');
  await cancellation.focus();
  await page.clock.runFor(100);
  await expect(cancellation).toHaveCount(0);
  await expect(main.getByText('Cancellation window elapsed. No contact alert was sent.')).toBeFocused();
  expect(deliveries).toEqual([]);
});

test('EME-02 withholds controls after revocation and stops countdowns through Cancel, recovery, pause and End', async ({ page }) => {
  test.setTimeout(60_000);
  await signInFixture(page, 'eme02-stops');
  await installCamera(page, 'granted');
  const { ends } = await routeApi(page);
  const deliveries = await captureEmergencyRequests(page);
  await page.clock.install();
  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  const authorize = main.getByRole('button', { name: 'Authorize supervisor' });
  await authorize.click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  await expect(main.getByText(/committed with durable receipts/)).toBeVisible();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  const cue = (scenario: string) => page.evaluate((name) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-cue', { detail: { scenario: name } })), scenario);
  const simulateMotion = (moving: boolean) => page.evaluate((detail) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-motion', { detail })), moving);
  const cancellation = main.getByRole('button', { name: 'Cancel contact alert' });
  const pause = main.getByRole('button', { name: 'Pause monitoring' });
  const resume = main.getByRole('button', { name: 'Resume monitoring' });
  const end = main.getByRole('button', { name: 'End session' });
  const revoke = main.getByRole('button', { name: 'Revoke supervisor access' });
  const startCountdown = async () => {
    await cue('quiet');
    await page.clock.runFor(100);
    await cue('drowsiness');
    await page.clock.runFor(10_100);
    await expect(cancellation).toBeVisible();
  };

  for (const scenario of ['ordinaryBlink', 'isolatedYawn', 'distraction', 'phoneUse', 'eating', 'drinking']) {
    await cue(scenario);
    await page.clock.runFor(10_100);
    await expect(cancellation).toHaveCount(0);
  }

  await end.press('Enter');
  await expect(main.getByRole('dialog')).toBeVisible();
  await startCountdown();
  await expect(main.getByRole('dialog')).toHaveCount(0);
  const countdownHeading = main.getByRole('heading', { name: 'Contact alert countdown' });
  await expect(countdownHeading).toBeFocused();
  await page.clock.runFor(100);
  await expect(countdownHeading).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cancellation).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(main.getByText('Contact alert canceled.')).toBeVisible();
  await page.clock.runFor(15_100);
  await expect(cancellation).toHaveCount(0);

  await startCountdown();
  await cue('quiet');
  await page.clock.runFor(100);
  await expect(main.getByText('Contact alert stopped. Drowsiness was no longer observed.')).toBeVisible();
  await expect(cancellation).toHaveCount(0);

  await startCountdown();
  await revoke.press('Enter');
  await expect(main.getByText('Contact alerts withheld. Supervisor access revoked.')).toBeVisible();
  await simulateMotion(true);
  await expect(main.getByText(/Interactive controls are withheld until stationary/)).toBeVisible();
  await expect(main.getByRole('button')).toHaveCount(0);
  await expect(main.getByRole('link')).toHaveCount(0);
  await page.clock.runFor(15_100);
  await expect(cancellation).toHaveCount(0);
  await simulateMotion(false);
  await authorize.press('Enter');

  await startCountdown();
  await simulateMotion(true);
  await pause.press('Enter');
  await expect(main.getByText('Contact alert stopped. Monitoring was paused.')).toBeVisible();
  await expect(resume).toHaveCount(0);
  await simulateMotion(false);
  await expect(resume).toBeEnabled();
  await resume.press('Enter');

  await startCountdown();
  await end.press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: 'End session' }).press('Enter');
  await expect(cancellation).toHaveCount(0);
  await page.clock.resume();
  await expect.poll(() => ends.length, { timeout: 15_000 }).toBe(1);
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeVisible();
  expect(ends).toHaveLength(1);
  expect(deliveries).toEqual([]);
});

test('EME-02 supervisor authorization does not survive a reload or transfer to another tab', async ({ browser, page }) => {
  await signInFixture(page, 'eme02-interrupted');
  await installCamera(page, 'granted');
  const { startRequests, sessions } = await routeApi(page);
  let failedRead = false;
  await page.route(sessionsApi + '/*', (route) => {
    if (route.request().method() !== 'GET' || failedRead) return route.fallback();
    failedRead = true;
    return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'account_unavailable' } });
  });
  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  const retry = main.getByRole('button', { name: 'Retry' });
  await expect(retry).toBeVisible();
  const simulateMotion = (moving: boolean) => page.evaluate((detail) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-motion', { detail })), moving);
  await simulateMotion(true);
  await expect(retry).toHaveCount(0);
  await simulateMotion(false);
  await retry.click();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  const other = await browser.newPage();
  try {
    await signInFixture(other, 'eme02-interrupted');
    const replica = await routeApi(other);
    replica.startRequests.push(...startRequests);
    for (const [id, record] of sessions) replica.sessions.set(id, record);
    await other.goto(page.url());
    await expect(other.getByRole('heading', { name: 'Supervised session interrupted' })).toBeVisible();
    await expect(other.getByRole('button', { name: 'Pause monitoring' })).toHaveCount(0);
  } finally {
    await other.close();
  }
  await page.reload();
  await expect(main.getByRole('heading', { name: 'Supervised session interrupted' })).toBeVisible();
  await expect(main.getByRole('link', { name: 'Open session recovery' })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Authorize supervisor' })).toHaveCount(0);
});

test('EME-02 keeps finalization active when destination recheck overlaps supervised session end', async ({ page }) => {
  await signInFixture(page, 'eme02-end-race');
  await installCamera(page, 'granted');
  await page.clock.install();
  const { ends } = await routeApi(page);
  let holdRecheck = false;
  let markRecheckInFlight!: () => void;
  const recheckInFlight = new Promise<void>((resolve) => { markRecheckInFlight = resolve; });
  let releaseRecheck!: () => void;
  await page.route(accountApi + '/session-context**', async (route) => {
    const request = route.request();
    if (request.method() === 'GET' && holdRecheck) {
      holdRecheck = false;
      const url = new URL(request.url());
      await new Promise<void>((done) => { releaseRecheck = done; markRecheckInFlight(); });
      return route.fulfill({
        headers: corsHeaders,
        json: {
          destination: 'session',
          accountId: syntheticAccount,
          acceptedVersion: 'controlled-use-1',
          sessionId: url.searchParams.get('sessionId'),
          state: 'ended',
          operatingMode: 'supervised',
        },
      });
    }
    return route.fallback();
  });

  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();

  holdRecheck = true;
  await page.clock.runFor(10_500);
  await recheckInFlight;

  let rechecksDuringEnd = 0;
  let markFinalizationPending!: () => void;
  const finalizationPending = new Promise<void>((resolve) => { markFinalizationPending = resolve; });
  let releaseFinalization!: () => void;
  await page.route(sessionsApi + '/**', async (route) => {
    const request = route.request();
    if (request.method() === 'PUT' && request.url().endsWith('/finalization')) {
      await new Promise<void>((done) => { releaseFinalization = done; markFinalizationPending(); });
    }
    return route.fallback();
  });
  await page.route(accountApi + '/session-context**', (route) => {
    if (route.request().method() === 'GET' && new URL(route.request().url()).searchParams.get('destination') === 'session') {
      rechecksDuringEnd += 1;
    }
    return route.fallback();
  });

  await main.getByRole('button', { name: 'End session' }).press('Enter');
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).press('Enter');
  await page.clock.runFor(2_000);
  await finalizationPending;

  releaseRecheck();
  await page.clock.runFor(8_500);
  await expect(main.getByRole('heading', { name: 'Supervised session interrupted' })).toHaveCount(0);
  expect(rechecksDuringEnd).toBe(0);

  releaseFinalization();
  await page.clock.resume();
  await expect.poll(() => ends.length, { timeout: 15_000 }).toBe(1);
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeVisible();
});

test('EME-02 authenticates supervised admission and recovery through PostgreSQL', async ({ page, request }) => {
  test.skip(!durableReviewApi, 'Requires the authenticated PostgreSQL browser fixture.');
  const token = await signInFixture(page, 'eme02-durable');
  await installCamera(page, 'granted');
  await page.clock.install();
  const driver = { 'x-rafiq-fixture-driver': 'supervision-a' };
  await page.route(api + '/**', async (route) => {
    const call = route.request();
    if (call.method() === 'OPTIONS') return respondToPreflight(route);
    const { pathname, search } = new URL(call.url());
    if (call.headers().authorization !== 'Bearer ' + token) {
      return route.fulfill({ status: 401, headers: corsHeaders, json: { code: 'authentication_required' } });
    }
    const response = await route.fetch({ url: durableReviewApi + pathname + search,
      headers: { ...driver, 'content-type': 'application/json' } });
    return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
  });
  const deliveryRequests = await captureEmergencyRequests(page);

  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.click();
  await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  const sessionId = new URL(page.url()).searchParams.get('session');
  const context = durableReviewApi + accountPath + '/session-context?' + new URLSearchParams({
    sessionId: sessionId!, destination: 'session',
  });
  const owned = await request.get(context, { headers: driver });
  expect(owned.status()).toBe(200);
  expect(await owned.json()).toMatchObject({ sessionId, state: 'active', operatingMode: 'supervised' });
  expect((await request.get(context, { headers: { 'x-rafiq-fixture-driver': 'supervision-b' } })).status()).toBe(404);

  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-cue', { detail: { scenario: 'drowsiness' } })));
  await page.clock.runFor(10_200);
  await expect(main.getByRole('timer')).toBeVisible();
  await main.getByRole('button', { name: 'Cancel contact alert' }).press('Enter');
  await expect(main.getByText('Contact alert canceled.')).toBeVisible();
  await page.reload();
  await expect(main.getByRole('heading', { name: 'Supervised session interrupted' })).toBeVisible();
  await expect(main.getByRole('timer')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(deliveryRequests).toEqual([]);
});

test('EME-03 and EME-04 deliver the Resend alert and reconcile owner-only evidence', async ({ page, browser, request }) => {
  test.skip(!durableReviewApi, 'Requires the authenticated PostgreSQL browser fixture.');
  test.setTimeout(75_000);
  expect((await request.put(durableReviewApi + '/fixture/enable-synthetic-email')).status()).toBe(204);
  const token = await signInFixture(page, 'eme03-durable');
  await installCamera(page, 'granted');
  const driver = { 'x-rafiq-fixture-driver': 'dispatch-a' };
  expect((await request.put(durableReviewApi + '/api/v1/emergency/location-consent', {
    headers: driver, data: { sharePreciseLocation: true },
  })).status()).toBe(200);
  await page.context().grantPermissions(['geolocation'], { origin });
  await page.context().setGeolocation({ latitude: 0.125, longitude: -0.25 });
  const evidence = durableReviewApi + '/fixture/emergency-deliveries';
  const before = (await (await request.get(evidence)).json()).length;
  let attempts = 0;
  let incidentId = '';
  let sequencePath = '';
  let observedAt = '';
  const reconciliations: string[] = [];
  await page.route(api + '/**', async (route) => {
    const call = route.request();
    if (call.method() === 'OPTIONS') return respondToPreflight(route);
    const { pathname, search } = new URL(call.url());
    if (call.headers().authorization !== 'Bearer ' + token) {
      return route.fulfill({ status: 401, headers: corsHeaders, json: { code: 'authentication_required' } });
    }
    if (call.method() === 'PUT' && pathname.includes('/emergency/sequences/') && !pathname.endsWith('/invalidation')) {
      incidentId = call.postDataJSON().incidentId;
      sequencePath = pathname;
    }
    if (call.method() === 'GET' && pathname === sequencePath) reconciliations.push(pathname);
    const response = await route.fetch({ url: durableReviewApi + pathname + search,
      headers: { ...driver, 'content-type': 'application/json' } });
    if (call.method() === 'POST' && pathname.endsWith('/emergency/attempts')) {
      attempts += 1;
      observedAt = call.postDataJSON().observedAt;
      expect(response.status()).toBe(202);
      expect((await response.json()).state).toBe('accepted');
      await page.context().setOffline(true);
      return route.abort('connectionreset');
    }
    return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
  });

  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  await expect(page).toHaveURL(/\/account\/session\?session=/);

  await main.getByRole('button', { name: 'Synthetic drowsiness' }).click();
  await expect(main.getByRole('timer')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => sequencePath).not.toBe('');
  const stoppedSequence = sequencePath;
  await main.getByRole('button', { name: 'Synthetic feed loss' }).click();
  await expect(main.getByText('Contact alert stopped. Observation was lost.')).toBeVisible();
  await expect.poll(async () => {
    const response = await request.get(durableReviewApi + stoppedSequence, { headers: driver });
    return response.ok() ? (await response.json()).state : undefined;
  }).toBe('canceled');
  await main.getByRole('button', { name: 'Synthetic drowsiness' }).click();
  await main.getByRole('button', { name: 'Resume monitoring' }).click();
  await expect(main.getByRole('timer')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => page.evaluate(() => navigator.onLine), { timeout: 23_000 }).toBe(false);
  await page.context().setOffline(false);
  await expect(main.getByText('Contact 1 · Email · Accepted')).toBeVisible();
  expect((await request.post(durableReviewApi + '/fixture/emergency-receipt', {
    data: { index: before, state: 'accepted' },
  })).status()).toBe(204);

  const messageResult = await request.get(durableReviewApi + '/fixture/resend-message/' + before);
  expect(messageResult.status()).toBe(200);
  const message = await messageResult.json();
  const name = 'Synthetic ' + 'A'.repeat(80);
  const timestamp = new Date(observedAt).toISOString().slice(0, 19) + '+00:00';
  const paragraph = `RAFIQ observed sustained signs of drowsiness for ${name} at ${timestamp}. Please call ${name} to check on them.`;
  const map = 'https://www.google.com/maps/search/?api=1&query=0.125%2C-0.25';
  expect(message.to).toEqual(['eme03-browser@example.net']);
  expect(message.text).toBe(paragraph + '\n\nOpen location in maps\n' + map);

  const inbox = await browser.newPage({ viewport: { width: 320, height: 600 } });
  try {
    await inbox.setContent(message.html);
    const paragraphs = inbox.locator('main p');
    const link = inbox.getByRole('link', { name: 'Open location in maps' });
    await expect(paragraphs).toHaveText([paragraph, 'Open location in maps']);
    await expect(link).toHaveAttribute('href', map);
    for (const zoom of [1, 2]) {
      await inbox.evaluate((value) => { document.documentElement.style.zoom = String(value); }, zoom);
      expect(await inbox.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await expect(link).toBeVisible();
    }
    await inbox.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await inbox.screenshot({ path: test.info().outputPath('eme-04-recipient.png'), fullPage: true });
    // The synthetic map endpoint observes an unauthenticated navigation without using the network.
    await inbox.route('https://www.google.com/maps/search/**', (route) => {
      expect(route.request().headers().authorization).toBeUndefined();
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'Synthetic map' });
    });
    await inbox.keyboard.press('Enter');
    await expect(inbox).toHaveURL(map);
    await expect(inbox.getByText('Synthetic map')).toBeVisible();
  } finally {
    await inbox.close();
  }

  const delivered = await request.get(evidence);
  expect((await delivered.json()).slice(before)).toEqual([{ channel: 'email', recipient: 'primary', fixedMessage: true }]);
  expect(attempts).toBe(1);
  expect(reconciliations).toContain(sequencePath);
  const other = { 'x-rafiq-fixture-driver': 'dispatch-b' };
  expect((await request.get(durableReviewApi + sequencePath, { headers: other })).status()).toBe(404);

  await main.getByRole('button', { name: 'End session' }).click();
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeVisible();
  const sessionId = sequencePath.split('/')[4];
  await page.goto(origin + '/account/detail?' + new URLSearchParams({ session: sessionId, incident: incidentId }));
  const panel = main.getByRole('region', { name: 'Contact attempts' });
  await expect(panel.getByText('Contact 1 · Email · Accepted')).toBeVisible();
  const clock = durableReviewApi + '/fixture/emergency-clock/';
  try {
    expect((await request.put(clock + 'expired')).status()).toBe(204);
    await expect(panel.getByText('Contact 1 · Email · Unconfirmed')).toBeVisible();
    expect((await request.post(durableReviewApi + '/fixture/emergency-receipt', {
      data: { index: before, state: 'delivered' },
    })).status()).toBe(204);
  } finally {
    expect((await request.put(clock + 'current')).status()).toBe(204);
  }
  await expect(panel.getByText('Contact 1 · Email · Delivered')).toBeVisible();
  await panel.screenshot({ path: test.info().outputPath('eme-03-attempt.png') });
  expect(attempts).toBe(1);
});

test('EME-03 shows ordered fallback and signed channel evidence through incident review', async ({ page, request }) => {
  test.skip(!durableReviewApi, 'Requires the authenticated PostgreSQL browser fixture.');
  test.setTimeout(75_000);
  expect((await request.put(durableReviewApi + '/fixture/enable-synthetic-outcomes')).status()).toBe(204);
  const token = await signInFixture(page, 'eme03-outcomes');
  await installCamera(page, 'granted');
  const evidence = durableReviewApi + '/fixture/emergency-deliveries';
  const baseline = (await (await request.get(evidence)).json()).length;
  const driver = { 'x-rafiq-fixture-driver': 'outcomes-a', 'content-type': 'application/json' };
  const challenges: string[] = [];
  let sequencePath = '';
  let incidentId = '';
  const calls = async () => (await (await request.get(evidence)).json()).slice(baseline);
  const record = async (offset: number, state: 'failed' | 'delivered') => {
    const response = await request.post(durableReviewApi + '/fixture/emergency-receipt', {
      data: { index: baseline + offset, state },
    });
    expect(response.status()).toBe(204);
  };
  await page.route(api + '/**', async (route) => {
    const call = route.request();
    if (call.method() === 'OPTIONS') return respondToPreflight(route);
    if (call.headers().authorization !== 'Bearer ' + token) {
      return route.fulfill({ status: 401, headers: corsHeaders, json: { code: 'authentication_required' } });
    }
    const { pathname, search } = new URL(call.url());
    if (call.method() === 'PUT' && pathname.includes('/emergency/sequences/') && !pathname.endsWith('/invalidation')) {
      sequencePath = pathname;
      incidentId = call.postDataJSON().incidentId;
    }
    if (call.method() === 'POST' && pathname.endsWith('/emergency/attempts')) {
      challenges.push(call.postDataJSON().challenge);
    }
    const response = await route.fetch({ url: durableReviewApi + pathname + search, headers: driver });
    return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
  });

  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await main.getByRole('radio', { name: 'Supervised simulator' }).check();
  await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(main.getByText('Supervisor authorized for this session.')).toBeVisible();
  await main.getByRole('button', { name: 'Synthetic drowsiness' }).click();
  await expect(main.getByText('Contact 1 · Email · Pending')).toBeVisible({ timeout: 35_000 });
  await record(0, 'failed');
  await expect(main.getByText('Contact 1 · Email · Failed')).toBeVisible();
  await expect(main.getByText('Contact 2 · Email · Accepted')).toBeVisible();
  await record(1, 'delivered');
  await expect(main.getByText('Contact 2 · Email · Delivered')).toBeVisible();
  expect(await calls()).toEqual([
    { channel: 'email', recipient: 'primary', fixedMessage: true },
    { channel: 'email', recipient: 'fallback', fixedMessage: true },
  ]);
  expect(challenges).toHaveLength(2);
  expect(new Set(challenges).size).toBe(2);

  await main.getByRole('button', { name: 'End session' }).click();
  await main.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeVisible();
  const sessionId = sequencePath.split('/')[4];
  await page.goto(origin + '/account/detail?' + new URLSearchParams({ session: sessionId, incident: incidentId }));
  const panel = main.getByRole('region', { name: 'Contact attempts' });
  await expect(panel.getByText('Contact 2 · Email · Delivered')).toBeVisible();
  await record(1, 'failed');
  await expect(panel.getByText('Contact 2 · Email · Failed')).toBeVisible({ timeout: 6_000 });
  const fallback = panel.getByRole('listitem').filter({ hasText: 'Contact 2 · Email · Failed' });
  await fallback.getByText('Delivery updates').click();
  await expect(fallback.getByText(/^Delivered ·/)).toBeVisible();
  await panel.screenshot({ path: test.info().outputPath('eme-03-outcomes.png') });
  expect(await calls()).toHaveLength(2);
});

test('MON-01 blocks a denied camera and retries failed admission without losing readiness', async ({ page }) => {
  await signInFixture(page, 'mon02');
  await installCamera(page, 'denied');
  const { starts, allowAdmission } = await routeApi(page, { failAdmission: true });
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await expect(main.getByRole('heading', { name: 'Stationary readiness' })).toBeFocused();
  const start = main.getByRole('button', { name: 'Start session' });
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera permission was denied' })).toBeVisible();
  await expect(start).toHaveAttribute('aria-disabled', 'true');

  await setCameraMode(page, 'granted');
  await main.getByRole('button', { name: 'Recheck view' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  await expect(start).toHaveAttribute('aria-disabled', 'false');

  await start.click();
  await expect(main.getByRole('alert')).toContainText('The session start could not be confirmed');
  await expect(page).toHaveURL(/\/account\/readiness$/);
  expect(starts).toHaveLength(1);

  allowAdmission();
  await start.click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  expect(starts).toHaveLength(2);
});

test('MON-01 replays the exact admission after a lost or malformed response', async ({ page }) => {
  await signInFixture(page, 'mon-replay');
  await installCamera(page, 'granted');
  const { startRequests, sessions } = await routeApi(page, { admissionResponses: ['lost', 'malformed'] });
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });

  await expect(main.getByRole('alert')).toContainText('The session start could not be confirmed');
  await expect(page).toHaveURL(/\/account\/readiness$/);
  expect(startRequests).toHaveLength(1);
  expect(sessions.size).toBe(1);

  await start.click();
  await expect(main.getByRole('alert')).toContainText('The session start could not be confirmed');
  await expect(page).toHaveURL(/\/account\/readiness$/);
  expect(startRequests).toHaveLength(2);
  expect(startRequests[1]).toEqual(startRequests[0]);

  await start.click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  expect(new URL(page.url()).searchParams.get('session')).toBe(startRequests[0].id);
  expect(startRequests).toHaveLength(3);
  expect(startRequests[2]).toEqual(startRequests[0]);
  expect(sessions.size).toBe(1);
});

test('MON-01 explains a dark preview and rechecks without dropping the live camera', async ({ page }) => {
  await signInFixture(page, 'mon-dark');
  await installCamera(page, 'granted', true);
  await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'The image is too dark. Move into better light' })).toBeVisible();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'true');

  await page.evaluate(() => {
    (window as unknown as { syntheticCamera: { dark: boolean } }).syntheticCamera.dark = false;
  });
  await main.getByRole('button', { name: 'Recheck view' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  expect(await cameraStopped(page)).toBe(0);
});

test('MON-01 hands a restriction during admission to the account gate and stops the camera', async ({ page }) => {
  await signInFixture(page, 'mon-restricted');
  await installCamera(page, 'granted');
  const { sessions } = await routeApi(page);
  await page.route(sessionsApi + '**', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() !== 'PUT') return route.fallback();
    return route.fulfill({ status: 403, json: { code: 'account_restricted' } });
  });
  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.click();

  await expect(main.getByRole('heading', { name: 'Account restricted' })).toBeFocused();
  await expect(main.getByLabel('Live camera preview')).toHaveCount(0);
  expect(await cameraStopped(page)).toBe(1);
  expect(sessions.size).toBe(0);
});

test('MON-01 cancel stops the camera and restores dashboard focus', async ({ page }) => {
  await signInFixture(page, 'mon03');
  await installCamera(page, 'granted');
  await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/dashboard');
  const startLink = main.getByRole('link', { name: 'Start session' });
  await startLink.click();
  await expect(page).toHaveURL(/\/account\/readiness$/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  await main.getByRole('button', { name: 'Cancel' }).click();

  await expect(page).toHaveURL(/\/account\/dashboard$/);
  await expect(startLink).toBeFocused();
  expect(await cameraStopped(page)).toBeGreaterThanOrEqual(1);
});

test('MON-01 offline setup blocks a new admission with a specific reason', async ({ page }) => {
  await signInFixture(page, 'mon04');
  await installCamera(page, 'granted');
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  });
  await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  await expect(main.getByText('Offline. A new session needs an online admission.')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'true');
});

test('MON-01 rechecks consent and conditions before admitting', async ({ page }) => {
  await signInFixture(page, 'mon05');
  await installCamera(page, 'granted');
  let revision = 'consent-0';
  await page.route('https://accounts.example.test/api/v1/recording-consent', (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: {
    revision,
    settings: { enabled: false, behaviors: [], preSeconds: 3, postSeconds: 3 },
    catalog: {
      version: 'phase-1-fixture-1',
      behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking' },
    },
  } }));
  const { setAcceptedVersion } = await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Camera view is usable' })).toBeVisible();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'false');

  revision = 'consent-1';
  await start.click();
  await expect(main.getByRole('alert')).toContainText('clip choice changed');
  revision = 'consent-0';
  setAcceptedVersion('controlled-use-2');
  await start.click();
  await expect(main.getByRole('alert')).toContainText('conditions changed');
  await expect(page).toHaveURL(/\/account\/readiness$/);
});

test('MON-04 injects synthetic cues, pauses on loss and resumes manually', async ({ page }) => {
  await signInFixture(page, 'mon04browse');
  await installCamera(page, 'granted');
  await routeApi(page);
  const main = page.getByRole('main');

  await page.goto(origin + '/account/dashboard');
  await main.getByRole('link', { name: 'Start session' }).click();
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false');
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);

  const status = main.locator('.live-status');
  await main.getByRole('button', { name: 'Synthetic drowsiness' }).click();
  await expect(status).toContainText(/Warning: Drowsiness/, { timeout: 6000 });
  await main.getByRole('button', { name: 'Synthetic feed loss' }).click();
  await expect(status).toContainText('Observation-loss pause');
  await expect(status).not.toContainText(/Warning: Drowsiness/);

  await main.getByRole('button', { name: 'Quiet view' }).click();
  await expect(status).toContainText('View restored. Monitoring remains paused');
  await main.getByRole('button', { name: 'Resume monitoring' }).click();
  await expect(status).toContainText('Quiet. No qualifying behavior in observable classes.');

  await main.getByRole('button', { name: 'Pause monitoring' }).click();
  await expect(status).toContainText('Deliberate pause');
  await expect(main.getByRole('button', { name: 'End session' })).toBeVisible();
});

function endedRecord(sessionId = randomUUID(), minute = 0) {
  const startedAt = new Date(Date.UTC(2026, 10, 29, 10, minute)).toISOString();
  const endedAt = new Date(Date.UTC(2026, 10, 29, 10, minute, 30)).toISOString();
  return sessionRecord(sessionId, {
    startedAt, versions: { catalog: 'fixture-1', model: 'fixture-1', policy: 'fixture-1' },
  }, endedAt);
}

async function summaryFixture(page: Page, record: ReturnType<typeof endedRecord>) {
  await routeApi(page);
  await page.route(sessionsApi + '/' + record.sessionId, (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: record }));
}

function readyAnalytics(record: ReturnType<typeof endedRecord>, metrics: Array<{
  code: string; value: number; unit: string; denominator: number | null;
}>) {
  return {
    state: 'ready', reason: null, result: {
      sessionId: record.sessionId,
      versions: record.versions,
      provenance: {
        inputRevision: 'fixture-input-1', methodVersion: 'fixture-method-1',
        analysisVersion: 'fixture-analysis-1', observationUnit: 'session', seed: null,
        validation: {
          independentRerun: true, matchingCounts: true, maxAbsoluteError: 0,
          reviewer: 'fixture-reviewer', reviewedAt: record.endedAt,
          publicationRevision: 'fixture-publication-1',
        },
      },
      behaviors: ['drowsiness'],
      metrics,
      limitations: [],
    },
  };
}

type EvidenceStorage = {
  ownerId: string;
  keyId: string;
  deviceId: string;
  keyVersion: string;
  wrappedKey: string;
  dataKey: string;
};

async function seedLocalEvidence(page: Page, sessionId: string, items: Record<string, unknown>[],
  storage?: EvidenceStorage) {
  const wrappedKey = 'fixture-session-detail-key';
  const inputs = storage ?? { ownerId: syntheticAccount, keyId: randomUUID(), deviceId: randomUUID(),
    keyVersion: 'fixture-wrap-1', wrappedKey, dataKey: createHash('sha256').update(wrappedKey).digest('base64url') };
  await page.evaluate(async ({ ownerId, sessionId, keyId, deviceId, keyVersion, wrappedKey, dataKey, items }) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rafiq-private-store', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        const keys = db.createObjectStore('keys', { keyPath: 'keyId' });
        keys.createIndex('ownerDevice', ['ownerId', 'deviceId'], { unique: false });
        keys.createIndex('ownerId', 'ownerId', { unique: false });
        const records = db.createObjectStore('items', { keyPath: 'itemId' });
        records.createIndex('ownerSession', ['ownerId', 'sessionId'], { unique: false });
        records.createIndex('ownerId', 'ownerId', { unique: false });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const decode = (value: string) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')
      + '='.repeat((4 - value.length % 4) % 4)), (char) => char.charCodeAt(0));
    const encode = (value: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(value)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    const key = await crypto.subtle.importKey('raw', decode(dataKey), { name: 'AES-GCM' }, false, ['encrypt']);
    const encryptedItems = await Promise.all(items.map(async (item) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const additionalData = new TextEncoder().encode(JSON.stringify({
        ownerId, sessionId, deviceId, keyId, itemId: item.itemId,
      }));
      const ciphertext = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv, additionalData, tagLength: 128,
      }, key, new TextEncoder().encode(JSON.stringify(item)));
      const payload = btoa(JSON.stringify({ iv: encode(iv.buffer), ciphertext: encode(ciphertext) }))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      return {
        itemId: item.itemId, ownerId, sessionId, deviceId, keyId, keyVersion,
        kind: item.kind, schemaVersion: item.schemaVersion, versions: item.versions,
        captureTime: item.captureTime, endMs: item.endMs ?? item.atMs ?? null,
        createdAt: item.captureTime, payload,
        status: 'committed', attempts: 0, lastError: null,
      };
    }));
    const transaction = database.transaction(['keys', 'items'], 'readwrite');
    transaction.objectStore('keys').put({
      keyId, ownerId, deviceId, keyVersion,
      algorithm: 'aes-kw-fixture', wrappedKey,
    });
    const store = transaction.objectStore('items');
    for (const item of encryptedItems) store.put(item);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    database.close();
  }, {
    ...inputs, sessionId, items,
  });
  return items.map((item) => String(item.itemId));
}

async function corruptStoredItem(page: Page, itemId: string) {
  await page.evaluate(async (id) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rafiq-private-store', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction('items', 'readwrite');
    const store = transaction.objectStore('items');
    const request = store.get(id);
    request.onsuccess = () => {
      if (!request.result) {
        transaction.abort();
        return;
      }
      request.result.payload = 'not-an-encrypted-envelope';
      store.put(request.result);
    };
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Evidence mutation aborted'));
    });
    database.close();
  }, itemId);
}

async function clearStoredKeys(page: Page) {
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('rafiq-private-store', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction('keys', 'readwrite');
    transaction.objectStore('keys').clear();
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('Evidence mutation aborted'));
    });
    database.close();
  });
}

const pendingAnalytics = { state: 'pending', reason: null, result: null };
const terminalAnalytics = { state: 'unavailable', reason: 'No validated result is available.', result: null };

test('D05 honors both Retry-After formats beyond the local backoff cap', async ({ page }) => {
  test.setTimeout(70_000);
  await signInFixture(page, 'd05-retry-after');
  const record = endedRecord();
  await summaryFixture(page, record);
  const requests: number[] = [];
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const calls = requests.push(Date.now());
    if (calls === 2 || calls === 3) {
      const retryAfter = calls === 2 ? '18' : new Date(requests[2] + 19_000).toUTCString();
      return route.fulfill({
        status: calls === 2 ? 429 : 503,
        headers: { ...corsHeaders, 'access-control-expose-headers': 'Retry-After', 'retry-after': retryAfter },
        body: '',
      });
    }
    return route.fulfill({ json: calls === 1 ? pendingAnalytics : terminalAnalytics });
  });

  await page.goto(origin + '/account/summary?session=' + record.sessionId);
  await expect(page.getByText('Pending — calculation has not completed.')).toBeVisible();
  expect(requests).toHaveLength(1);
  const checkAgain = page.getByRole('button', { name: 'Check again' });
  await expect(checkAgain).toHaveAttribute('aria-disabled', 'true');
  await expect.poll(() => requests.length, { timeout: 22_000 }).toBe(3);
  expect(requests[2] - requests[1]).toBeGreaterThanOrEqual(18_000);
  await expect(checkAgain).toHaveAttribute('aria-disabled', 'true');
  await expect.poll(() => requests.length, { timeout: 22_000 }).toBe(4);
  expect(requests[3] - requests[2]).toBeGreaterThanOrEqual(18_000);
  await expect(page.getByText(/Unavailable — no validated result/)).toBeVisible();
  await expect(checkAgain).toHaveCount(0);
});

test('D05 fences a hidden status read and keeps focus when a retry resolves', async ({ page }) => {
  await signInFixture(page, 'd05-visibility');
  const record = endedRecord();
  await summaryFixture(page, record);
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.addEventListener('rafiq-fixture-visibility', (event) => {
      hidden = (event as CustomEvent<boolean>).detail;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
  await page.clock.install();
  let calls = 0;
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    calls += 1;
    if (calls === 2) {
      await held;
      return route.fulfill({ json: terminalAnalytics }).catch(() => {});
    }
    if (calls === 3) {
      return route.fulfill({ status: 503, json: { code: 'status_unavailable' } });
    }
    return route.fulfill({ json: calls === 1 ? pendingAnalytics : terminalAnalytics });
  });
  const hidden = (value: boolean) => page.evaluate((detail) =>
    window.dispatchEvent(new CustomEvent('rafiq-fixture-visibility', { detail })), value);
  try {
    await page.goto(origin + '/account/summary?session=' + record.sessionId);
    await expect(page.getByText('Pending — calculation has not completed.')).toBeVisible();
    await page.clock.fastForward(2_100);
    await expect.poll(() => calls).toBe(2);
    await hidden(true);
    release?.();
    await page.clock.fastForward(16_000);
    expect(calls).toBe(2);
    await hidden(false);
    const retry = page.getByRole('button', { name: 'Check again' });
    await expect(retry).toBeVisible();
    expect(calls).toBe(3);
    await retry.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Analytics' })).toBeFocused();
    await expect(page.getByText(/Unavailable — no validated result/)).toBeVisible();
    await page.clock.fastForward(16_000);
    expect(calls).toBe(4);
  } finally {
    release?.();
  }
});

test('D01 shows first use and opens the latest owned session from Dashboard', async ({ page }) => {
  await signInFixture(page, 'd01-recent');
  const newest = endedRecord(randomUUID(), 45);
  const older = endedRecord(randomUUID(), 20);
  await summaryFixture(page, newest);
  let items: unknown[] = [];
  await page.route(api + '/dashboard', (route) => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ json: items.length
      ? { state: 'pending', latestReady: null, newestPending: newest }
      : { state: 'empty', latestReady: null, newestPending: null } }));
  await page.route((url) => url.origin + url.pathname === sessionsApi, (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    expect(new URL(route.request().url()).searchParams.get('limit')).toBe('5');
    return route.fulfill({ json: { items, nextCursor: null } });
  });

  const main = page.getByRole('main');
  await page.goto(origin + '/account/dashboard');
  await expect(main.getByText('No sessions yet.')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Start session' })).toBeVisible();

  items = [newest, older];
  await page.reload();
  await expect(main.getByRole('heading', { name: 'Recent sessions' })).toBeVisible();
  await expect(main.getByRole('link', { name: 'View all sessions' })).toHaveAttribute('href', '/account/sessions');
  const summaries = main.getByRole('link', { name: 'Check processing' });
  await expect(summaries).toHaveCount(2);
  await expect(summaries.first()).toHaveAttribute('href', '/account/summary?session=' + newest.sessionId);
  await summaries.first().focus();
  await page.keyboard.press('Enter');
  await expect(main.getByRole('heading', { name: 'Session ended' })).toBeVisible();
});

test('D01 reports a malformed history response and keeps Start session accessible', async ({ page }) => {
  await signInFixture(page, 'd01-malformed-history');
  await routeApi(page);
  await page.route((url) => url.origin + url.pathname === sessionsApi, (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({ json: { items: null, nextCursor: null } });
  });

  await page.goto(origin + '/account/dashboard');
  const main = page.getByRole('main');
  await expect(main.getByRole('alert')).toHaveText('Recent sessions are unavailable. Open Sessions to retry.');
  await expect(main.getByRole('link', { name: 'Start session' })).toBeVisible();
});

test('ANA-02 keeps the validated Dashboard session and focus until the driver opens a newer result', async ({ page }) => {
  await signInFixture(page, 'd01-analytics');
  await routeApi(page);
  await page.clock.install();
  const other = fixtureIdentity('d01-other-driver');
  const older = { ...endedRecord(randomUUID(), 20), analyticsState: 'ready' };
  const newer = { ...endedRecord(randomUUID(), 45), analyticsState: 'ready' };
  const pending = { ...newer, analyticsState: 'pending', state: 'syncing', endedAt: null };
  let phase: 'syncing' | 'processing' | 'ready' = 'syncing';
  let expired = false;
  let newerExpired = false;
  let dashboardUnavailable = false;
  let dashboardReadsWhileUnavailable = 0;
  let holdNext = false;
  let intercepted = false;
  const release = Promise.withResolvers<void>();
  await page.addInitScript(() => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.addEventListener('rafiq-dashboard-fixture-visibility', (event) => {
      hidden = (event as CustomEvent<boolean>).detail;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
  const setHidden = (hidden: boolean) => page.evaluate((detail) =>
    window.dispatchEvent(new CustomEvent('rafiq-dashboard-fixture-visibility', { detail })), hidden);

  await page.route(api + '/dashboard', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().headers().authorization === 'Bearer ' + other.token) {
      return route.fulfill({ json: { state: 'empty', latestReady: null, newestPending: null } });
    }
    if (dashboardUnavailable) {
      dashboardReadsWhileUnavailable++;
      return route.fulfill({ status: 503, headers: { 'retry-after': '60', 'access-control-expose-headers': 'retry-after' },
        json: { code: 'request_failed' } });
    }
    if (newerExpired) {
      return route.fulfill({ json: { state: 'ready', latestReady: older, newestPending: null } });
    }
    if (holdNext) {
      holdNext = false;
      intercepted = true;
      await release.promise;
      await route.fulfill({ json: { state: 'ready', latestReady: older, newestPending: pending } }).catch(() => {});
      return;
    }
    return route.fulfill({ json: { state: 'ready', latestReady: phase === 'ready' ? newer : older,
      newestPending: phase === 'ready' ? null : phase === 'syncing'
        ? pending : { ...newer, analyticsState: 'pending' } } });
  });
  const metrics = (rows: Array<[string, number, string, number?]>) =>
    rows.map(([code, value, unit, denominator]) => ({ code, value, unit, denominator: denominator ?? null }));
  await page.route(sessionsApi + '/' + older.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : expired
      ? route.fulfill({ status: 404, json: { code: 'resource_unavailable' } })
      : route.fulfill({ json: readyAnalytics(older, metrics([
        ['monitoredMs', 100000, 'ms'], ['usableMs', 80000, 'ms'], ['incidents', 0, 'count'],
        ['incidentsPerHour', 0, 'incidents/hour'], ['behaviorDurationMs', 40000, 'ms'],
        ['behaviorTimeShare', 0.4, 'ratio', 100000], ['coverage', 0.8, 'ratio', 100000],
        ['warnings', 1, 'count'],
      ])) }));
  await page.route(sessionsApi + '/' + newer.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : newerExpired ? route.fulfill({ status: 503, json: { code: 'request_failed' } })
        : route.fulfill({ json: readyAnalytics(newer, metrics([['monitoredMs', 0, 'ms'], ['usableMs', 0, 'ms']])) }));

  await page.goto(origin + '/account/dashboard');
  const cards = page.getByRole('region', { name: 'Full-session metrics' });
  await expect(cards.getByRole('heading')).toHaveCount(5);
  for (const value of ['100,000 ms', '0 count', '0 incidents/hour', '40,000 ms', '40% (0.4 ratio)',
    '80% (0.8 ratio)', '80,000 usable ms / 100,000 monitored ms · Low coverage', '1 count']) {
    await expect(cards.getByText(value, { exact: true })).toBeVisible();
  }
  const detail = page.getByRole('link', { name: 'Open session detail' });
  await expect(detail).toHaveAttribute('href', '/account/detail?session=' + older.sessionId);
  const status = page.getByRole('link', { name: 'View session status' });
  await expect(page.getByText('Syncing session records')).toBeVisible();
  await status.focus();
  phase = 'processing';
  await page.clock.fastForward(5_001);
  await expect(page.getByText('Processing analytics')).toBeVisible();
  await setHidden(true);
  await expect(cards).toBeHidden();
  phase = 'ready';
  await setHidden(false);
  const open = page.getByRole('button', { name: 'Open newer session' });
  await expect(open).toBeVisible();
  await expect(status).toBeFocused();
  await expect(cards.getByText('40,000 ms', { exact: true })).toBeVisible();

  holdNext = true;
  try {
    await page.clock.fastForward(5_001);
    await expect.poll(() => intercepted).toBe(true);
    await open.focus();
    await page.keyboard.press('Enter');
    await expect(detail).toHaveAttribute('href', '/account/detail?session=' + newer.sessionId);
    await expect(page.getByRole('heading', { name: 'Ready session review' })).toBeFocused();
    release.resolve();
    await expect(cards.getByText('No monitored exposure', { exact: true }).first()).toBeVisible();
    await expect(cards.getByText('Missing data', { exact: true })).toBeVisible();
    await expect(page.getByText('Syncing session records')).toHaveCount(0);
    newerExpired = true;
    await page.clock.fastForward(5_001);
    await expect(detail).toHaveAttribute('href', '/account/detail?session=' + older.sessionId);
    await expect(cards.getByText('40,000 ms', { exact: true })).toBeVisible();

    dashboardUnavailable = true;
    expired = true;
    await page.clock.fastForward(5_001);
    await expect(page.getByRole('button', { name: 'Retry Dashboard' })).toBeDisabled();
    await expect(cards).toHaveCount(0);
    await page.clock.fastForward(10_000);
    expect(dashboardReadsWhileUnavailable).toBe(1);
    await page.evaluate((driver) => window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail: driver })), other);
    await expect(page.getByText('No sessions yet.')).toBeVisible();
    await expect(cards).toHaveCount(0);
    await expect(detail).toHaveCount(0);
  } finally {
    release.resolve();
  }
});

async function openReviewFixture(page: Page) {
  await signInFixture(page, 'd07-detail');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  const versions = record.versions;
  const capturedAt = record.startedAt;
  const detectionOne = randomUUID();
  const detectionTwo = randomUUID();
  const incidentId = randomUUID();
  const warningId = randomUUID();
  const measurementId = randomUUID();
  const unrelatedMeasurementId = randomUUID();
  const evidence = [
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'observationInterval', startMs: 0, endMs: 9000,
      status: 'usable', reason: null, observableBehaviors: ['drowsiness', 'phoneUse'] },
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'observationInterval', startMs: 9000, endMs: 10000,
      status: 'deliberatePause', reason: 'driverPaused', observableBehaviors: [] },
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'observationInterval', startMs: 10000, endMs: 11000,
      status: 'observationLoss', reason: 'cameraUnavailable', observableBehaviors: [] },
    { itemId: measurementId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'measurement', seriesVersion: 'measure-1',
      samples: [{ atMs: 4000, code: 'eyeClosure', value: 0.6, unit: 'ratio' }] },
    { itemId: unrelatedMeasurementId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'measurement', seriesVersion: 'measure-1',
      samples: [{ atMs: 7000, code: 'unrelatedCue', value: 0.2, unit: 'ratio' }] },
    { itemId: detectionOne, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'detection', behavior: 'drowsiness', startMs: 3000, endMs: 6000,
      confidence: 0.9, measurementRefs: [measurementId, randomUUID()] },
    { itemId: detectionTwo, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'detection', behavior: 'phoneUse', startMs: 5000, endMs: 8000,
      confidence: 0.8, measurementRefs: [] },
    { itemId: incidentId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'incident', startMs: 3000, endMs: 8000,
      detectionIds: [detectionOne, detectionTwo] },
    { itemId: warningId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'warning', incidentId, detectionIds: [detectionOne, detectionTwo],
      level: 2, atMs: 6000 },
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'warningAcknowledgment', warningId, atMs: 6500 },
  ];
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, record.sessionId, evidence);
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: (() => {
      const ready = readyAnalytics(record, [
        { code: 'monitoredMs', value: 15000, unit: 'ms', denominator: null },
        { code: 'incidents', value: 1, unit: 'count', denominator: null },
        { code: 'behaviorDurationMs', value: 5000, unit: 'ms', denominator: null },
        { code: 'coverage', value: 0.8, unit: 'ratio', denominator: 15000 },
        { code: 'warnings', value: 1, unit: 'count', denominator: null },
      ]);
      return { ...ready, result: { ...ready.result, behaviors: ['drowsiness', 'phoneUse'], behaviorAnalysis: {
        breakdown: [
          { behavior: 'drowsiness', count: 1, durationMs: 3000 },
          { behavior: 'phoneUse', count: 1, durationMs: 3000 },
        ],
        distribution: { kind: 'individual', sampleSize: 2,
          samples: [{ behavior: 'drowsiness', durationMs: 3000 }, { behavior: 'phoneUse', durationMs: 3000 }] },
      } } };
    })() }));

  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  return incidentId;
}

test('D07 and D08 reflow, keep timing geometry and return focus to each selection', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  const incidentId = await openReviewFixture(page);
  await page.route(sessionsApi + '/*/incidents/' + incidentId + '/clip', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const now = await page.evaluate(() => Date.now());
    await route.fulfill({ headers: corsHeaders, json: {
      sessionId: new URL(route.request().url()).pathname.split('/').at(-4), incidentId, clipId: randomUUID(),
      sessionStartedAt: new Date(now - 15000).toISOString(), capturedAt: new Date(now - 10000).toISOString(),
      expiresAt: new Date(now + 6000).toISOString(), incidentStartedAt: null, incidentEndedAt: null,
      durationMs: 5000, byteLength: 1024, truncated: false, behaviors: ['drowsiness'],
      state: 'available', unavailableReason: null,
    } });
  });
  const plot = page.getByRole('region', { name: 'Timeline plot' });
  const marker = plot.getByRole('button', { name: /^Incident ·/ });
  await expect(marker).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Count' })).toBeChecked();
  for (const [width, zoom] of reviewViewports) {
    await page.setViewportSize({ width, height: 900 });
    await page.locator('html').evaluate((root, scale) => { root.style.zoom = String(scale); }, zoom);
    for (const view of ['detail', 'incident']) {
      if (view === 'incident') {
        await marker.press('Enter');
        await page.getByRole('button', { name: /Supporting measurements · Drowsiness/ }).click();
        await expect(page.getByText(/eyeClosure=0.6/)).toBeVisible();
        await expect(page.getByRole('link', { name: 'Open clip' })).toBeVisible();
        await page.clock.fastForward(7000);
        await expect(page.getByText(/Clip expired/)).toBeVisible();
        await expect(page.getByText(/eyeClosure=0.6/)).toBeVisible();
        await expect(page.getByRole('link', { name: 'Open clip' })).toHaveCount(0);
      }
      await verifyReviewLayout(page, width);
      expect(await plot.getByLabel(/Drowsiness detection from/).first().evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(2);
      await page.screenshot({ path: info.outputPath(`${view}-${width}-${zoom}.png`), fullPage: true });
    }
    await page.getByRole('button', { name: 'Close details' }).click();
    await expect(marker).toBeFocused();
  }
  const row = page.getByRole('region', { name: 'Visible range events' }).getByRole('button').first();
  await row.press('Enter');
  await page.getByRole('button', { name: 'Close details' }).click();
  await expect(row).toBeFocused();
});

test('D07 decrypts local timeline evidence and keeps full-session metrics invariant under zoom', async ({ page }) => {
  const incidentId = await openReviewFixture(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Session Detail', exact: true })).toBeFocused();
  await expect(main.getByRole('heading', { name: 'Elapsed timeline' })).toBeVisible();
  await expect(main.locator('.timeline-lane[aria-label="Drowsiness detections"]')).toBeVisible();
  await expect(main.locator('.timeline-lane[aria-label="Phone use detections"]')).toBeVisible();
  await expect(main.locator('.timeline-legend').getByText('Deliberate pause')).toBeVisible();
  await expect(main.locator('.timeline-legend').getByText('Observation lost')).toBeVisible();
  await expect(main.getByRole('button', { name: /Combined warning: Drowsiness and Phone use/ }).first()).toBeVisible();
  const metrics = main.getByRole('region', { name: 'Full-session metrics' });
  const incidents = metrics.getByRole('heading', { name: 'Incidents' }).locator('xpath=..');
  await expect(incidents.getByText('1 count')).toBeVisible();
  const beforeZoom = await metrics.innerText();
  const breakdown = main.getByRole('region', { name: 'Behavior breakdown' });
  await breakdown.getByRole('radio', { name: 'Count' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(breakdown.getByRole('radio', { name: 'Duration' })).toBeChecked();
  await breakdown.getByText('Exact behavior breakdown').click();
  await expect(breakdown.getByRole('row', { name: 'Drowsiness 1 3.000 s' })).toBeVisible();
  await main.getByText('Exact detection durations').click();
  await expect(main.getByRole('row', { name: 'Phone use 3.000 s' })).toBeVisible();
  const beforeBreakdown = await breakdown.innerText();
  await main.getByRole('button', { name: 'Zoom in' }).click();
  await expect(main.getByText('Visible range', { exact: true })).toBeVisible();
  expect(await metrics.innerText()).toBe(beforeZoom);
  expect(await breakdown.innerText()).toBe(beforeBreakdown);
  await main.getByRole('button', { name: 'Reset zoom' }).click();
  const eventMarkers = main.locator('.timeline-event-lane [data-timeline-marker]');
  const incidentMarker = main.locator('.timeline-event-lane .timeline-marker-incident');
  const warningMarker = main.locator('.timeline-event-lane .timeline-marker-warning');
  await expect(eventMarkers).toHaveCount(2);
  await expect(main.locator('.timeline-event-lane [data-timeline-marker][tabindex="0"]')).toHaveCount(1);
  await incidentMarker.focus();
  await expect(incidentMarker).toHaveAttribute('tabindex', '0');
  await expect(warningMarker).toHaveAttribute('tabindex', '-1');
  await page.keyboard.press('ArrowRight');
  await expect(warningMarker).toBeFocused();
  await expect(warningMarker).toHaveAttribute('tabindex', '0');
  await expect(incidentMarker).toHaveAttribute('tabindex', '-1');
  await page.keyboard.press('Enter');
  await expect(main.getByRole('heading', { name: 'Warning details' })).toBeVisible();
  await expect(main.getByText('Acknowledged at 0:00:06.500')).toBeVisible();
  await incidentMarker.click();
  await expect(main.getByRole('heading', { name: 'Incident details' })).toBeVisible();
  await expect(main.getByText('Overlap: 1.000 s')).toBeVisible();
  await expect(main.locator('.incident-evidence').getByText(/Drowsiness and Phone use/i).first()).toBeVisible();
  await expect(main.getByText('No playable clip is available for this incident.')).toBeVisible();
  await expect(main.getByText('Emergency delivery outcomes are not included in this session’s local review data.')).toBeVisible();
  const drowsinessMeasurements = main.locator('.incident-evidence details')
    .filter({ hasText: 'Supporting measurements · Drowsiness' });
  await drowsinessMeasurements.getByText('Supporting measurements · Drowsiness').click();
  await expect(drowsinessMeasurements).toContainText('eyeClosure=0.6 ratio');
  await expect(drowsinessMeasurements).toContainText('Some recorded supporting measurements are unavailable.');
  await expect(drowsinessMeasurements).not.toContainText('unrelatedCue');
  await expect(page).toHaveURL(new RegExp('incident=' + incidentId));
  await page.reload();
  await expect(incidentMarker).toBeFocused();
  await expect(main.getByRole('heading', { name: 'Incident details' })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 900 });
  const pageWidth = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));
  expect(pageWidth.content).toBeLessThanOrEqual(pageWidth.viewport);
  await expect(page.getByRole('link', { name: 'Back to Sessions' })).toBeVisible();
});

test('D08 shows resolved incident evidence and returns a warning to the visible range', async ({ page }) => {
  await signInFixture(page, 'd08-warning-evidence');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  const versions = record.versions;
  const capturedAt = record.startedAt;
  const detectionId = randomUUID();
  const incidentId = randomUUID();
  const warningId = randomUUID();
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, record.sessionId, [
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'observationInterval', startMs: 0, endMs: 12000,
      status: 'usable', reason: null, observableBehaviors: ['drowsiness'] },
    { itemId: detectionId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'detection', behavior: 'drowsiness', startMs: 3000, endMs: 6000,
      confidence: 0.9, measurementRefs: [] },
    { itemId: incidentId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'incident', startMs: 3000, endMs: 8000, detectionIds: [detectionId] },
    { itemId: warningId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'warning', incidentId, detectionIds: [detectionId], level: 2, atMs: 6000 },
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'warningAcknowledgment', warningId, atMs: 6500 },
  ]);
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ json: readyAnalytics(record,
        [{ code: 'monitoredMs', value: 12000, unit: 'ms', denominator: null }]) }));
  await page.route(sessionsApi + '/' + record.sessionId + '/incidents/' + incidentId + '/clip', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ status: 503, json: { code: 'clip_unavailable' } }));

  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const main = page.getByRole('main');
  const panel = main.locator('.incident-evidence');
  await main.locator('.timeline-event-lane .timeline-marker-incident').click();
  await expect(panel.getByRole('button', { name: 'Retry clip status' })).toBeVisible();
  await expect(main.getByRole('region', { name: 'Full-session metrics' }).getByText('12,000 ms', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Close details' }).click();
  await main.locator('.timeline-event-lane .timeline-marker-warning').click();
  await expect(panel.getByRole('heading', { name: 'Warning details' })).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Related incident' })).toBeVisible();
  await expect(panel).toContainText('Start: 0:00:03.000 · End: 0:00:08.000 · Duration: 5.000 s');
  await expect(panel).toContainText('Drowsiness: 0:00:03.000—0:00:06.000, duration 3.000 s, confidence 0.9');
  await expect(panel.getByText('Acknowledged at 0:00:06.500')).toBeVisible();

  await main.getByRole('button', { name: 'Zoom in' }).click();
  await main.getByRole('button', { name: 'Later' }).click();
  await expect(main.getByRole('button', { name: 'Back to selected time' })).toBeVisible();
  await main.getByRole('button', { name: 'Zoom in' }).click();
  await expect(main.getByRole('status').filter({ hasText: 'Visible range' })).toHaveText(
    'Visible range 0:00:11.250 to 0:00:18.750.');
  await main.getByRole('button', { name: 'Zoom out' }).click();
  await main.getByRole('button', { name: 'Back to selected time' }).click();
  await expect(panel.getByRole('heading', { name: 'Warning details' })).toBeVisible();
  const visibleRange = main.locator('p').filter({ hasText: 'Visible range' });
  await expect(visibleRange).toContainText('0:00:00.000');
  await expect(visibleRange).toContainText('0:00:15.000');
  const close = main.getByRole('button', { name: 'Close details' });
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(main.locator('.timeline-event-lane .timeline-marker-warning')).toBeFocused();
  await expect(panel).toHaveCount(0);

  const events = main.getByRole('region', { name: 'Visible range events' });
  const warningRow = events.getByRole('button', { name: 'Warning: Drowsiness' });
  await warningRow.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(events.getByRole('button', { name: 'Read selected details' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('heading', { name: 'Warning details' })).toBeFocused();
  await close.click();
  await expect(warningRow).toBeFocused();
});

test('D08 distinguishes provider acceptance, confirmed delivery and a canceled sequence', async ({ page }) => {
  await signInFixture(page, 'd08-recorded-emergency');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  await page.route(accountApi + '/session-context**', (route) => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ json: {
      destination: 'summary', accountId: syntheticAccount, acceptedVersion: 'controlled-use-1',
      sessionId: record.sessionId, state: 'ended', syntheticDispatch: true,
    } }));
  const canceled = randomUUID();
  const delivered = randomUUID();
  const instant = (seconds: number) => new Date(Date.parse(String(record.startedAt)) + seconds * 1000).toISOString();
  await page.route(sessionsApi + '/' + record.sessionId + '/emergency/sequences', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: { items: [
      { sequenceId: canceled, incidentId: randomUUID(), startedAt: instant(3), stoppedAt: instant(4),
        stopReason: 'canceled', attempts: [] },
      { sequenceId: randomUUID(), incidentId: null, startedAt: null, stoppedAt: instant(3),
        stopReason: 'paused', attempts: [] },
      { sequenceId: delivered, incidentId: randomUUID(), startedAt: instant(6), stoppedAt: null,
        stopReason: null, attempts: [{
          attemptId: randomUUID(), channel: 'email', contactOrder: 1, state: 'delivered', updatedAt: instant(23),
          updates: [{ state: 'accepted', updatedAt: instant(21) }, { state: 'delivered', updatedAt: instant(23) }],
        }] },
    ] } }));
  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const main = page.getByRole('main');
  const pane = main.getByRole('region', { name: 'Emergency Mode details' });
  await main.getByRole('region', { name: 'Timeline plot' }).getByRole('button', { name: 'Emergency Mode · Canceled' }).click();
  await expect(pane).toContainText('Countdown started at 0:00:03.000');
  await expect(pane).toContainText('No contact attempt was recorded.');
  await main.getByRole('region', { name: 'Timeline plot' }).getByRole('button', { name: 'Emergency Mode · Monitoring paused' }).click();
  await expect(pane).toContainText('No countdown start was recorded.');
  await main.getByRole('region', { name: 'Visible range events' })
    .getByRole('button', { name: 'Emergency Mode · Countdown recorded' }).click();
  await expect(pane).toContainText('Contact 1 · Email · Delivered');
  await pane.getByText('Delivery updates', { exact: true }).click();
  await expect(pane.getByText(/^Accepted ·/)).toBeVisible();
  await expect(pane.getByText(/^Delivered ·/)).toBeVisible();
  await expect(page).toHaveURL(new RegExp('emergency=' + delivered));
});

test('D07 displays the exact binned distribution and distinguishes zero from unavailable', async ({ page }) => {
  await signInFixture(page, 'd07-binned-distribution');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  const ready = readyAnalytics(record, [{ code: 'monitoredMs', value: 30000, unit: 'ms', denominator: null }]);
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: {
      ...ready, result: { ...ready.result, behaviors: ['drowsiness', 'drinking', 'distraction'], behaviorAnalysis: {
        breakdown: [
          { behavior: 'drowsiness', count: 31, durationMs: 30000 },
          { behavior: 'drinking', count: 0, durationMs: 0 },
          { behavior: 'distraction', count: null, durationMs: null },
        ],
        distribution: { kind: 'binned', sampleSize: 31, bins: [
          { behavior: 'drowsiness', counts: [3, 7, 9, 11, 1] },
          { behavior: 'drinking', counts: [0, 0, 0, 0, 0] },
        ] },
      } },
    } }));
  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const distribution = page.getByRole('region', { name: 'Detection duration distribution' });
  await expect(distribution).toContainText('Full session · n = 31');
  await expect(distribution.getByRole('row', { name: 'Drowsiness 3 7 9 11 1' })).toBeVisible();
  await expect(distribution.getByRole('columnheader', { name: '30 s or longer' })).toBeVisible();
  const breakdown = page.getByRole('region', { name: 'Behavior breakdown' });
  await breakdown.getByText('Exact behavior breakdown').click();
  await expect(breakdown.getByRole('row', { name: 'Drinking 0 0.000 s' })).toBeVisible();
  await expect(breakdown.getByRole('row', { name: 'Distraction Unavailable Unavailable' })).toBeVisible();
});

test('D07 preserves loaded session evidence and range when analytics fail transiently', async ({ page }) => {
  await signInFixture(page, 'd07-analytics-retry');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  const versions = record.versions;
  const capturedAt = record.startedAt;
  const detectionId = randomUUID();
  const incidentId = randomUUID();
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, record.sessionId, [
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'observationInterval', startMs: 0, endMs: 12000,
      status: 'usable', reason: null, observableBehaviors: ['drowsiness'] },
    { itemId: detectionId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'detection', behavior: 'drowsiness', startMs: 3000, endMs: 6000,
      confidence: 0.9, measurementRefs: [] },
    { itemId: incidentId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'incident', startMs: 3000, endMs: 8000, detectionIds: [detectionId] },
    { itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'warning', incidentId, detectionIds: [detectionId], level: 2, atMs: 6000 },
  ]);
  let analyticsReads = 0;
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    analyticsReads += 1;
    return analyticsReads === 1
      ? route.fulfill({ status: 503, json: { code: 'analytics_unavailable' } })
      : route.fulfill({ json: readyAnalytics(record, [
        { code: 'monitoredMs', value: 15000, unit: 'ms', denominator: null },
      ]) });
  });

  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const main = page.getByRole('main');
  const analyticsFailure = main.getByText('Validated analytics could not be loaded. Retry the analytics request.');
  await expect(analyticsFailure.first()).toBeVisible();
  await expect(main.getByText(/Ready · Catalog/)).toBeVisible();
  await expect(main.locator('.timeline-lane[aria-label="Observation intervals"]')).toBeVisible();
  await expect(main.getByRole('region', { name: 'Full-session metrics' })).toBeVisible();
  await main.locator('.timeline-event-lane .timeline-marker-warning').click();
  await expect(main.getByRole('heading', { name: 'Warning details' })).toBeVisible();
  await main.getByRole('button', { name: 'Zoom in' }).click();
  const rangeText = await main.locator('p').filter({ hasText: 'Visible range' }).first().innerText();
  const retry = main.getByRole('button', { name: 'Retry analytics' });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(main.getByText('15,000 ms')).toBeVisible();
  await expect(analyticsFailure).toHaveCount(0);
  await expect(main.getByRole('heading', { name: 'Warning details' })).toBeVisible();
  expect(await main.locator('p').filter({ hasText: 'Visible range' }).first().innerText()).toBe(rangeText);
  await expect(retry).toHaveCount(0);
  expect(analyticsReads).toBe(2);
  await expect(main.getByRole('region', { name: 'Full-session metrics' })).toBeFocused();
});

test('D07 keeps the ready KPI result while an older calculation gains behavior evidence', async ({ page }) => {
  await signInFixture(page, 'd07-behavior-backfill');
  const record = { ...endedRecord(), analyticsState: 'ready',
    versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' } };
  await summaryFixture(page, record);
  const statusPath = '/api/v1/sessions/' + record.sessionId + '/analytics';
  const prior = readyAnalytics(record, [{ code: 'monitoredMs', value: 30000, unit: 'ms', denominator: null }]);
  const oldJob = randomUUID();
  const newJob = randomUUID();
  let phase: 'prior' | 'pending' | 'ready' = 'prior';
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'POST') phase = 'pending';
    if (phase === 'prior') return route.fulfill({ json: { ...prior, job: { jobId: oldJob, state: 'ready' }, statusPath } });
    if (phase === 'pending') return route.fulfill({ json: {
      state: 'pending', result: null, previousResult: prior.result,
      job: { jobId: newJob, state: 'processing' }, statusPath,
    } });
    return route.fulfill({ json: {
      ...prior, job: { jobId: newJob, state: 'ready' }, statusPath,
      result: { ...prior.result,
        behaviorAnalysis: { breakdown: [{ behavior: 'drowsiness', count: 0, durationMs: 0 }],
          distribution: { kind: 'individual', sampleSize: 0, samples: [] } },
      },
    } });
  });
  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const metrics = page.getByRole('region', { name: 'Full-session metrics' });
  await expect(metrics.getByText('30,000 ms')).toBeVisible();
  await page.getByRole('button', { name: 'Calculate behavior evidence' }).click();
  await expect(page.getByText('Calculating behavior evidence. Showing the previous validated full-session metrics.')).toBeVisible();
  await expect(metrics.getByText('30,000 ms')).toBeVisible();
  await page.reload();
  await expect(metrics.getByText('30,000 ms')).toBeVisible();
  phase = 'ready';
  await expect(page.getByRole('region', { name: 'Detection duration distribution' })).toContainText('n = 0');
  await expect(metrics.getByText('30,000 ms')).toBeVisible();
});

test('D07 recalculates a ready result that predates confidence distributions', async ({ page }) => {
  await signInFixture(page, 'd07-confidence-backfill');
  const record = { ...endedRecord(), analyticsState: 'ready',
    versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' } };
  await summaryFixture(page, record);
  const statusPath = '/api/v1/sessions/' + record.sessionId + '/analytics';
  const prior = readyAnalytics(record, [{ code: 'monitoredMs', value: 30000, unit: 'ms', denominator: null }]);
  const behaviorAnalysis = { breakdown: [{ behavior: 'drowsiness', count: 0, durationMs: 0 }],
    distribution: { kind: 'individual', sampleSize: 0, samples: [] } };
  const legacy = { ...prior.result, behaviorAnalysis };
  const oldJob = randomUUID();
  const newJob = randomUUID();
  let starts = 0;
  let phase: 'legacy' | 'pending' | 'ready' = 'legacy';
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'POST') {
      starts += 1;
      phase = 'pending';
    }
    if (phase === 'legacy') return route.fulfill({ json: { ...prior, result: legacy, job: { jobId: oldJob, state: 'ready' }, statusPath } });
    if (phase === 'pending') return route.fulfill({ json: {
      state: 'pending', result: null, previousResult: legacy,
      job: { jobId: newJob, state: 'processing' }, statusPath,
    } });
    return route.fulfill({ json: {
      ...prior, job: { jobId: newJob, state: 'ready' }, statusPath,
      result: { ...prior.result, behaviorAnalysis: { ...behaviorAnalysis, confidenceDistributions: [
        { behavior: 'normal', status: 'available', count: 2, min: 0.25, q1: 0.325, median: 0.4, mean: 0.4,
          q3: 0.475, max: 0.55, bins: [0, 1, 1, 0, 0] },
        { behavior: 'drowsiness', status: 'available', count: 0, min: null, q1: null, median: null, mean: null,
          q3: null, max: null, bins: [0, 0, 0, 0, 0] },
      ] } },
    } });
  });
  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const metrics = page.getByRole('region', { name: 'Full-session metrics' });
  await expect(metrics.getByText('30,000 ms')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Calculate behavior evidence' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Calculate confidence distributions' }).click();
  expect(starts).toBe(1);
  await expect(page.getByText('Calculating behavior evidence. Showing the previous validated full-session metrics.')).toBeVisible();
  await expect(metrics.getByText('30,000 ms')).toBeVisible();
  phase = 'ready';
  const table = page.getByRole('table', { name: 'Confidence score distribution statistics' });
  await expect(table.getByRole('row', { name: /Normal 2 0\.250 0\.325 0\.400 0\.400 0\.475 0\.550 0 1 1 0 0/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Calculate confidence distributions' })).toHaveCount(0);
});

test('D07 opens the authorized timeline while analytics are loading and rejects a mismatched result', async ({ page }) => {
  await signInFixture(page, 'd07-analytics-scope');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, record.sessionId, [{
    itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions: record.versions,
    captureTime: record.startedAt, kind: 'observationInterval', startMs: 0, endMs: 12000,
    status: 'usable', reason: null, observableBehaviors: ['drowsiness'],
  }]);
  let releaseAnalytics!: () => void;
  const analyticsPending = new Promise<void>((resolve) => { releaseAnalytics = resolve; });
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    await analyticsPending;
    const result = readyAnalytics(record, [{ code: 'incidents', value: 73, unit: 'count', denominator: null }]);
    return route.fulfill({ json: { ...result, result: {
      ...result.result, versions: { catalog: 'fixture-1', model: 'fixture-1', policy: 'different-policy' },
    } } });
  });

  const main = page.getByRole('main');
  try {
    await page.goto(origin + '/account/detail?session=' + record.sessionId);
    await expect(main.getByRole('region', { name: 'Timeline plot' })).toBeVisible();
    await expect(main.getByRole('status').filter({ hasText: 'Loading validated analytics' })).toBeVisible();
  } finally {
    releaseAnalytics();
  }
  await expect(main.getByRole('status').filter({ hasText: 'Validated analytics are unavailable' })).toBeVisible();
  await expect(main.getByText('73 count')).toHaveCount(0);
  await expect(main.getByRole('region', { name: 'Timeline plot' })).toBeVisible();
});

test('D07 labels confirmed zero detections and absent usable observation', async ({ page }) => {
  await signInFixture(page, 'd07-zero-states');
  const zeroRecord = { ...endedRecord(randomUUID(), 5), analyticsState: 'ready' };
  const noUsableRecord = { ...endedRecord(randomUUID(), 15), analyticsState: 'ready' };
  await summaryFixture(page, zeroRecord);
  await page.route(sessionsApi + '/' + noUsableRecord.sessionId, (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: noUsableRecord }));
  const zeroVersions = zeroRecord.versions;
  const noUsableVersions = noUsableRecord.versions;
  const zeroCapturedAt = zeroRecord.startedAt;
  const noUsableCapturedAt = noUsableRecord.startedAt;
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, zeroRecord.sessionId, [
    { itemId: randomUUID(), sessionId: zeroRecord.sessionId, schemaVersion: 'local-item-1', versions: zeroVersions,
      captureTime: zeroCapturedAt, kind: 'observationInterval', startMs: 0, endMs: 8000,
      status: 'usable', reason: null, observableBehaviors: ['drowsiness'] },
    { itemId: randomUUID(), sessionId: zeroRecord.sessionId, schemaVersion: 'local-item-1', versions: zeroVersions,
      captureTime: zeroCapturedAt, kind: 'observationInterval', startMs: 8000, endMs: 10000,
      status: 'deliberatePause', reason: 'driverPaused', observableBehaviors: [] },
  ]);
  await seedLocalEvidence(page, noUsableRecord.sessionId, [
    { itemId: randomUUID(), sessionId: noUsableRecord.sessionId, schemaVersion: 'local-item-1',
      versions: noUsableVersions, captureTime: noUsableCapturedAt, kind: 'observationInterval',
      startMs: 0, endMs: 5000, status: 'deliberatePause', reason: 'driverPaused', observableBehaviors: [] },
    { itemId: randomUUID(), sessionId: noUsableRecord.sessionId, schemaVersion: 'local-item-1',
      versions: noUsableVersions, captureTime: noUsableCapturedAt, kind: 'observationInterval',
      startMs: 5000, endMs: 10000, status: 'observationLoss', reason: 'cameraUnavailable',
      observableBehaviors: [] },
  ]);
  for (const record of [zeroRecord, noUsableRecord]) {
    await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
      route.request().method() === 'OPTIONS' ? respondToPreflight(route)
        : route.fulfill({ json: readyAnalytics(record, []) }));
  }

  await page.goto(origin + '/account/detail?session=' + zeroRecord.sessionId);
  let main = page.getByRole('main');
  await expect(main.getByText('No detections recorded during usable observation.')).toBeVisible();
  await expect(main.locator('.timeline-lane[aria-label="Observation intervals"]')).toBeVisible();

  await page.goto(origin + '/account/detail?session=' + noUsableRecord.sessionId);
  main = page.getByRole('main');
  await expect(main.getByText(/No usable observations/)).toBeVisible();
  await expect(main.locator('.timeline-lane[aria-label="Observation intervals"]')).toBeVisible();
});

test('D07 keeps readable evidence when an independent local record is corrupt', async ({ page }) => {
  await signInFixture(page, 'd07-partial-evidence');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  const versions = record.versions;
  const capturedAt = record.startedAt;
  const intervalId = randomUUID();
  const detectionId = randomUUID();
  await page.goto(origin + '/healthz');
  const ids = await seedLocalEvidence(page, record.sessionId, [
    { itemId: intervalId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'observationInterval', startMs: 0, endMs: 8000,
      status: 'usable', reason: null, observableBehaviors: ['drowsiness'] },
    { itemId: detectionId, sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
      captureTime: capturedAt, kind: 'detection', behavior: 'drowsiness', startMs: 2000, endMs: 4000,
      confidence: 0.9, measurementRefs: [] },
  ]);
  await corruptStoredItem(page, ids[1]);
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ json: readyAnalytics(record, []) }));

  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const main = page.getByRole('main');
  await expect(main.getByText('1 local record could not be read. Other authorized evidence remains available.')).toBeVisible();
  await expect(main.locator('.timeline-lane[aria-label="Observation intervals"]')).toBeVisible();
  await expect(main.getByRole('heading', { name: 'Monitored time' })).toBeVisible();
});

test('D07 reports missing local keys without hiding authorized session status', async ({ page }) => {
  await signInFixture(page, 'd07-missing-key');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  const versions = record.versions;
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, record.sessionId, [{
    itemId: randomUUID(), sessionId: record.sessionId, schemaVersion: 'local-item-1', versions,
    captureTime: record.startedAt, kind: 'observationInterval', startMs: 0, endMs: 8000,
    status: 'usable', reason: null, observableBehaviors: ['drowsiness'],
  }]);
  await clearStoredKeys(page);
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ json: readyAnalytics(record, []) }));

  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const main = page.getByRole('main');
  await expect(main.getByText('Local evidence could not be decrypted. Required session status remains visible.')).toBeVisible();
  await expect(main.getByText(/Ready · Catalog/)).toBeVisible();
  await expect(main.getByRole('region', { name: 'Full-session metrics' })).toBeVisible();
  await expect(main.locator('.timeline-lane')).toHaveCount(0);
});

test('D07 keeps status visible on first use when no local evidence exists', async ({ page }) => {
  await signInFixture(page, 'd07-first-use');
  const record = { ...endedRecord(), analyticsState: 'ready' };
  await summaryFixture(page, record);
  await page.route(sessionsApi + '/' + record.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ json: readyAnalytics(record, [
        { code: 'monitoredMs', value: 15000, unit: 'ms', denominator: null },
      ]) }));

  await page.goto(origin + '/account/detail?session=' + record.sessionId);
  const main = page.getByRole('main');
  await expect(main.getByText('Historical evidence is unavailable on this device. Required session status remains visible.')).toBeVisible();
  await expect(main.getByText('15,000 ms')).toBeVisible();
  await expect(main.locator('.timeline-lane')).toHaveCount(0);
});

test('D07 never decrypts a stale session link after server ownership denial', async ({ page }) => {
  await signInFixture(page, 'd07-stale-link');
  await routeApi(page);
  const sessionId = randomUUID();
  let unwrapRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === deviceKeysPath + '/unwrap') unwrapRequests += 1;
  });
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, sessionId, [{
    itemId: randomUUID(), sessionId, schemaVersion: 'local-item-1',
    versions: { catalog: 'fixture-1', model: 'fixture-1', policy: 'fixture-1' },
    captureTime: '2026-11-29T10:00:00Z', kind: 'detection', behavior: 'drowsiness',
    startMs: 1000, endMs: 2000, confidence: 0.9, measurementRefs: [],
  }]);

  await page.goto(origin + '/account/detail?session=' + sessionId);
  await expect(page.getByRole('heading', { name: 'Unavailable link' })).toBeVisible();
  await expect(page.getByText('This item is unavailable.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to Sessions' })).toBeVisible();
  await expect(page.locator('.timeline-grid')).toHaveCount(0);
  expect(unwrapRequests).toBe(0);
});

test('D06 routes a syncing session to status and a ready session to private detail', async ({ page }) => {
  await signInFixture(page, 'd06-ready-and-syncing');
  const ready = { ...endedRecord(randomUUID(), 1), analyticsState: 'ready' };
  const readyStartedAt = String(ready.startedAt);
  const syncing = {
    ...sessionRecord(randomUUID(), {
      startedAt: new Date(Date.parse(readyStartedAt) + 60_000).toISOString(),
      versions: ready.versions,
    }),
    state: 'syncing',
    analyticsState: 'pending',
  };
  await summaryFixture(page, ready);
  await page.route((url) => url.origin + url.pathname === sessionsApi, (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ json: { items: [syncing, ready], nextCursor: null } }));
  await page.route(sessionsApi + '/' + syncing.sessionId, (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: syncing }));
  await page.route(sessionsApi + '/' + syncing.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: pendingAnalytics }));
  await page.route(sessionsApi + '/' + ready.sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ json: readyAnalytics(ready, []) }));

  await page.goto(origin + '/account/sessions');
  const syncingLink = page.locator(`[data-history-row="${syncing.sessionId}"]`);
  const readyLink = page.locator(`[data-history-row="${ready.sessionId}"]`);
  await expect(syncingLink).toHaveAttribute('href', new RegExp(`/account/summary\\?session=${syncing.sessionId}`));
  await expect(readyLink).toHaveAttribute('href', new RegExp(`/account/detail\\?session=${ready.sessionId}`));
  await syncingLink.click();
  await expect(page.getByRole('heading', { name: 'Session status', exact: true })).toBeVisible();
  await expect(page.getByText('Syncing session records.')).toBeVisible();
  await page.getByRole('link', { name: 'Back to Sessions' }).click();
  await expect(readyLink).toBeVisible();
  await readyLink.click();
  await expect(page.getByRole('heading', { name: 'Session Detail', exact: true })).toBeVisible();
});

test.describe('D06 local timezone rendering', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('shows start, end and duration across midnight before opening ready detail', async ({ page }) => {
    await signInFixture(page, 'd06-midnight');
    const sessionId = randomUUID();
    const startedAt = '2026-12-01T04:58:00.000Z';
    const endedAt = '2026-12-01T05:02:00.000Z';
    const record = {
      ...sessionRecord(sessionId, {
        startedAt, versions: { catalog: 'fixture-1', model: 'fixture-1', policy: 'fixture-1' },
      }, endedAt),
      analyticsState: 'ready',
    };
    await summaryFixture(page, record);
    const versions = record.versions;
    const captureTime = record.startedAt;
    const firstDetection = randomUUID();
    const secondDetection = randomUUID();
    const incidentId = randomUUID();
    await page.goto(origin + '/healthz');
    await seedLocalEvidence(page, sessionId, [
      { itemId: randomUUID(), sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'observationInterval', startMs: 0, endMs: 9000,
        status: 'usable', reason: null, observableBehaviors: ['drowsiness', 'phoneUse'] },
      { itemId: randomUUID(), sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'observationInterval', startMs: 9000, endMs: 10000,
        status: 'deliberatePause', reason: 'driverPaused', observableBehaviors: [] },
      { itemId: randomUUID(), sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'observationInterval', startMs: 10000, endMs: 11000,
        status: 'observationLoss', reason: 'cameraUnavailable', observableBehaviors: [] },
      { itemId: firstDetection, sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'detection', behavior: 'drowsiness', startMs: 3000, endMs: 6000,
        confidence: 0.9, measurementRefs: [] },
      { itemId: secondDetection, sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'detection', behavior: 'phoneUse', startMs: 5000, endMs: 8000,
        confidence: 0.8, measurementRefs: [] },
      { itemId: incidentId, sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'incident', startMs: 3000, endMs: 8000,
        detectionIds: [firstDetection, secondDetection] },
      { itemId: randomUUID(), sessionId, schemaVersion: 'local-item-1', versions,
        captureTime, kind: 'warning', incidentId, detectionIds: [firstDetection, secondDetection],
        level: 2, atMs: 6000 },
    ]);
    await page.route(sessionsApi + '/' + sessionId + '/analytics', (route) =>
      route.request().method() === 'OPTIONS' ? respondToPreflight(route)
        : route.fulfill({ json: readyAnalytics(record, []) }));
    await page.route((url) => url.origin + url.pathname === sessionsApi, (route) =>
      route.request().method() === 'OPTIONS' ? respondToPreflight(route)
        : route.fulfill({ json: { items: [record], nextCursor: null } }));

    await page.goto(origin + '/account/sessions');
    await page.setViewportSize({ width: 640, height: 900 });
    await page.locator('html').evaluate((root) => { root.style.zoom = '2'; });
    const link = page.locator(`[data-history-row="${sessionId}"]`);
    const row = link.locator('xpath=ancestor::li');
    await expect(row).toContainText('Nov 30');
    await expect(row).toContainText('Dec 1');
    await expect(row).toContainText('4 min');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(640);
    await link.focus();
    await page.keyboard.press('Enter');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Session Detail', exact: true })).toBeVisible();
    await expect(main).toContainText('Nov 30, 2026');
    await expect(main).toContainText('Dec 1, 2026');
    await main.getByText('Exact observation intervals and detection spans').click();
    const intervals = main.getByRole('region', { name: 'Exact interval evidence' });
    await expect(intervals).toContainText('0:00:09.000');
    await expect(intervals).toContainText('0:00:10.000');
    await expect(intervals).toContainText('0:00:11.000');
    const incidentMarker = main.locator('.timeline-event-lane .timeline-marker-incident');
    await incidentMarker.focus();
    await page.keyboard.press('Enter');
    await expect(main.getByText('Overlap: 1.000 s')).toBeVisible();
    const warningMarker = main.locator('.timeline-event-lane .timeline-marker-warning');
    await warningMarker.focus();
    await page.keyboard.press('Enter');
    await expect(main.getByRole('heading', { name: /Warning details/ })).toBeVisible();
    expect(await page.locator('html').evaluate((root) => getComputedStyle(root).zoom)).toBe('2');
    const zoomWidth = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expect(zoomWidth.content).toBeLessThanOrEqual(zoomWidth.viewport);
    const back = page.getByRole('link', { name: 'Back to Sessions' });
    await expect(back).toHaveAttribute('href', /historyReturn=/);
    await back.focus();
    await page.keyboard.press('Enter');
    await expect(link).toBeFocused();
    await page.locator('html').evaluate((root) => { root.style.zoom = ''; });
    await page.setViewportSize({ width: 320, height: 900 });
    const narrowWidth = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expect(narrowWidth.content).toBeLessThanOrEqual(narrowWidth.viewport);
  });
});

for (const analyticsState of ['pending', 'ready'] as const) {
  test('D06 restores older ' + analyticsState + ' review after browser and in-app Back', async ({ page }) => {
    await signInFixture(page, 'd06-back');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const older = Array.from({ length: 18 }, (_, index) => ({
      ...endedRecord(randomUUID(), 30 - index), analyticsState,
    }));
    const opened = older[10];
    const newest = endedRecord(randomUUID(), 45);
    const { sessions } = await routeApi(page);
    for (const record of older) sessions.set(record.sessionId, record);
    const heading = analyticsState === 'ready' ? 'Session Detail' : 'Session ended';
    let olderReads = 0;
    let removeOpened = false;
    let expireCursor = false;
    await page.route((url) => url.origin + url.pathname === sessionsApi, async (route) => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const cursor = new URL(route.request().url()).searchParams.get('cursor');
      if (!cursor) return route.fulfill({ json: { items: [newest], nextCursor: 'older' } });
      olderReads += 1;
      if (expireCursor) return route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
      return route.fulfill({ json: {
        items: removeOpened ? older.filter((row) => row !== opened) : older, nextCursor: null,
      } });
    });

    await page.goto(origin + '/account/sessions');
    await page.getByRole('button', { name: 'Older sessions' }).click();
    await expect(page.getByRole('heading', { name: 'Session history' })).toBeFocused();
    const row = page.locator(`[data-history-row="${opened.sessionId}"]`);
    await row.scrollIntoViewIfNeeded();
    const before = await row.evaluate((link) => link.closest('li')!.getBoundingClientRect().top);
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await page.goBack();
    await expect(row).toBeFocused();
    expect(Math.abs(await row.evaluate((link) => link.closest('li')!.getBoundingClientRect().top) - before)).toBeLessThan(4);
    expect(olderReads).toBe(2);

    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    removeOpened = true;
    await page.getByRole('link', { name: 'Back to Sessions' }).click();
    const nearby = page.locator(`[data-history-row="${older[9].sessionId}"]`);
    await expect(nearby).toBeFocused();
    await expect(row).toHaveCount(0);
    expect(olderReads).toBe(3);

    await nearby.click();
    await expect(page.getByRole('link', { name: 'Back to Sessions' })).toBeVisible();
    expireCursor = true;
    await page.getByRole('link', { name: 'Back to Sessions' }).click();
    await expect(page.getByRole('heading', { name: 'Session history' })).toBeFocused();
    await expect(page.locator(`[data-history-row="${newest.sessionId}"]`)).toBeVisible();
    await expect(nearby).toHaveCount(0);
  });
}

test('D06 and P08 keep driver A’s stored evidence hidden after driver B signs in before Back', async ({ page, request }) => {
  const driverAToken = await signInFixture(page, 'd06-driver-a');
  const driverB = fixtureIdentity('d06-driver-b');
  let persisted: {
    driverBSessionId: string;
    privateRecord: ReturnType<typeof endedRecord>;
    storage: EvidenceStorage;
    evidence: Record<string, unknown>[];
  } | undefined;
  if (durableReviewApi) {
    const response = await request.get(durableReviewApi + '/fixture');
    expect(response.ok()).toBe(true);
    persisted = await response.json();
  }
  const driverBSessionId = persisted?.driverBSessionId ?? randomUUID();
  const privateRecord = persisted?.privateRecord ?? { ...endedRecord(), analyticsState: 'ready' };
  if (!persisted) await summaryFixture(page, privateRecord);
  await page.goto(origin + '/healthz');
  await seedLocalEvidence(page, privateRecord.sessionId, persisted ? persisted.evidence : [{
    itemId: randomUUID(), sessionId: privateRecord.sessionId, schemaVersion: 'local-item-1',
    versions: privateRecord.versions, captureTime: privateRecord.startedAt, kind: 'observationInterval',
    startMs: 0, endMs: 12000, status: 'usable', reason: null, observableBehaviors: ['drowsiness'],
  }], persisted?.storage);

  let requestedPrivatePageAsB = false;
  const driverBRecord = { ...endedRecord(), sessionId: driverBSessionId };
  const isSessionList = (route: Route) => new URL(route.request().url()).pathname === sessionsPath;
  await page.route(api + '/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    const auth = route.request().headers().authorization;
    const isDriverB = auth === 'Bearer ' + driverB.token;
    if (!isDriverB && auth !== 'Bearer ' + driverAToken) {
      return route.fulfill({ status: 401, json: { code: 'authentication_required' } });
    }
    if (url.pathname === deviceKeysPath + '/unwrap') {
      expect(Object.keys(route.request().postDataJSON()).sort()).toEqual([
        'algorithm', 'deviceId', 'keyId', 'keyVersion', 'wrappedKey',
      ]);
    }
    const older = url.searchParams.has('cursor');
    if (isDriverB && isSessionList(route) && older) requestedPrivatePageAsB = true;
    if (durableReviewApi) {
      const response = await route.fetch({ url: durableReviewApi + url.pathname + url.search, headers: {
        'x-rafiq-fixture-driver': isDriverB ? 'b' : 'a',
        'content-type': 'application/json',
      } });
      return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
    }
    if (isSessionList(route)) {
      if (isDriverB) return route.fulfill({ json: { items: [driverBRecord], nextCursor: null } });
      return route.fulfill({ json: { items: older ? [privateRecord] : [endedRecord()], nextCursor: older ? null : 'older' } });
    }
    if (!isDriverB) return route.fallback();
    return url.pathname === accountPath
      ? route.fulfill({ json: { accountId: 'synthetic-account-b', verified: true, status: 'active' } })
      : route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
  });

  await page.goto(origin + '/account/sessions');
  if (persisted) await expect(page.getByText('Syncing records', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Older sessions' }).click();
  await page.locator('[data-history-row="' + privateRecord.sessionId + '"]').click();
  const timeline = page.getByRole('region', { name: 'Timeline plot' });
  await expect(timeline).toBeVisible();
  if (persisted) {
    await expect(page.getByText('12,000 ms')).toBeVisible();
    await page.getByRole('region', { name: 'Visible range events' }).getByRole('button', { name: /^Incident/ }).click();
    await expect(page.getByRole('heading', { name: /^Incident details/ })).toBeVisible();
    await expect(page.getByText('Overlap: 1.000 s')).toBeVisible();
    await expect(page.locator('.incident-evidence').getByText(/Combined warning: Drowsiness and Phone use/)).toBeVisible();
  }
  const staleLink = page.url();

  await page.context().addCookies([
    { url: origin!, name: '__session', value: driverB.token },
    { url: origin!, name: '__client_uat', value: String(driverB.now) },
  ]);
  await page.evaluate((driver) => window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail: driver })), driverB);
  await expect(page.getByRole('heading', { name: 'Unavailable link' })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('rafiq-history-return'))).toBeNull();

  function watchForPrivateFlash(sessionId: string) {
    const selector = '[data-history-row="' + sessionId + '"], .timeline-grid';
    new MutationObserver(() => {
      if (Array.from(document.querySelectorAll(selector)).some((element) => element.getClientRects().length > 0)) {
        sessionStorage.setItem('rafiq-fixture-private-flash', '1');
      }
    }).observe(document, { subtree: true, childList: true, attributes: true });
  }
  await page.evaluate(watchForPrivateFlash, privateRecord.sessionId);
  await page.addInitScript(watchForPrivateFlash, privateRecord.sessionId);
  await page.goBack();
  await expect(page.locator('[data-history-row="' + driverBSessionId + '"]')).toBeVisible();
  expect(requestedPrivatePageAsB).toBe(false);

  await page.goto(staleLink);
  await expect(page.getByRole('heading', { name: 'Unavailable link' })).toBeFocused();
  await expect(timeline).toHaveCount(0);
  await page.getByRole('link', { name: 'Back to Sessions' }).click();
  await expect(page.locator('[data-history-row="' + driverBSessionId + '"]')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('rafiq-fixture-private-flash'))).toBeNull();
});

test.describe('clip library in a local time zone', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('DAT-02 filters private clips and replays the same clip from D10 and D08', async ({ page, request }) => {
    test.setTimeout(60_000);
    const driverAToken = await signInFixture(page, 'dat02-driver-a');
    const driverB = fixtureIdentity('dat02-driver-b');
    async function switchIdentity(token: string) {
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
      await page.context().addCookies([
        { url: origin!, name: '__session', value: token },
        { url: origin!, name: '__client_uat', value: String(claims.iat) },
      ]);
      await page.evaluate((driver) => window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail: driver })),
        { userId: claims.sub, sessionId: claims.sid, token });
    }
    await page.addInitScript(() => {
      const revoke = URL.revokeObjectURL.bind(URL);
      const revoked: string[] = [];
      Object.assign(window, { revokedClipUrls: revoked });
      URL.revokeObjectURL = (value) => { revoked.push(value); revoke(value); };
    });
    const durable = durableReviewApi
      ? await (await request.get(durableReviewApi + '/fixture')).json()
      : undefined;
    const session = durable?.privateRecord ?? endedRecord();
    const clipId = durable?.clipId ?? randomUUID();
    const incidentId = durable?.incidentId ?? randomUUID();
    const apiClip = '/api/v1/clips/' + clipId;
    const reviewPath = sessionsPath + '/' + session.sessionId;
    await page.goto(origin + '/healthz');
    if (durable) await seedLocalEvidence(page, session.sessionId, durable.evidence, durable.storage);
    else {
      await summaryFixture(page, session);
      await seedLocalEvidence(page, session.sessionId, [{
        itemId: incidentId, sessionId: session.sessionId, schemaVersion: 'local-item-1',
        versions: session.versions, captureTime: session.startedAt, kind: 'incident',
        startMs: 3000, endMs: 8000, detectionIds: [],
      }]);
    }

    const frames = await page.evaluate(async () => {
      const output: number[][] = [];
      const encoder = new VideoEncoder({
        error(error) { throw error; },
        output(chunk) {
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          output.push([...bytes]);
        },
      });
      encoder.configure({ codec: 'vp8', width: 32, height: 32, framerate: 8 });
      const canvas = new OffscreenCanvas(32, 32);
      const context = canvas.getContext('2d')!;
      for (let index = 0; index < 96; index++) {
        context.fillStyle = index % 2 ? '#d5cba0' : '#5325a1';
        context.fillRect(0, 0, 32, 32);
        const frame = new VideoFrame(canvas, { timestamp: index * 125_000, duration: 125_000 });
        encoder.encode(frame, { keyFrame: true });
        frame.close();
      }
      await encoder.flush();
      encoder.close();
      return output;
    });
    const clipBytes = Buffer.concat([...webmHeader(32, 32, 12_000),
      ...frames.map((frame, index) => webmFrame(index * 125, Uint8Array.from(frame)))]);
    if (durableReviewApi) {
      const seeded = await request.put(durableReviewApi + '/fixture/clip',
        { data: clipBytes, headers: { 'content-type': 'video/webm' } });
      expect(seeded.status()).toBe(200);
    }

    const sample = {
      clipId, sessionId: session.sessionId, incidentId, capturedAt: '2026-03-08T06:00:00Z',
      incidentStartedAt: '2026-03-08T06:00:03Z', incidentEndedAt: null, sessionStartedAt: session.startedAt,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), durationMs: 12_000,
      byteLength: clipBytes.length, truncated: true, state: 'available', unavailableReason: null,
      behaviors: ['drowsiness', 'phoneUse'],
    };
    const pending = { ...sample, clipId: randomUUID(), state: 'pending' };
    const gone = { ...sample, clipId: randomUUID(), state: 'unavailable', unavailableReason: 'storageLimit' };
    let mediaFetches = 0;
    let simulateFailure = true;
    let denyClip = false;
    let finishPaging: (() => void) | undefined;
    let pagingServed = false;
    const filterRequests: URL[] = [];
    let mockResponse = 'rows';
    await page.route(api + '/**', async (route) => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const url = new URL(route.request().url());
      const auth = route.request().headers().authorization;
      const isDriverB = auth === 'Bearer ' + driverB.token;
      if (!isDriverB && auth !== 'Bearer ' + driverAToken) {
        return route.fulfill({ status: 401, json: { code: 'authentication_required' } });
      }
      if (url.pathname === apiClip + '/content') {
        mediaFetches++;
        if (simulateFailure) {
          simulateFailure = false;
          return route.fulfill({ status: 503, json: { code: 'playback_temporarily_unavailable' }, headers: corsHeaders });
        }
      }
      if (denyClip && url.pathname === apiClip + '/playback') {
        return route.fulfill({ status: 404, json: { code: 'resource_unavailable' }, headers: corsHeaders });
      }
      if (durableReviewApi) {
        const response = await route.fetch({ url: durableReviewApi + url.pathname + url.search, headers: {
          'x-rafiq-fixture-driver': isDriverB ? 'b' : 'a',
          'content-type': 'application/json',
        } });
        return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
      }
      if (url.pathname === '/api/v1/clips') {
        filterRequests.push(url);
        if (isDriverB || mockResponse === 'first-use') {
          return route.fulfill({ json: { items: [], nextCursor: null, hasClipHistory: false }, headers: corsHeaders });
        }
        const next = url.searchParams.has('cursor');
        if (next && !pagingServed) {
          pagingServed = true;
          await new Promise<void>((resolve) => { finishPaging = resolve; });
        }
        const filtered = url.searchParams.has('behavior');
        return route.fulfill({ json: {
          items: mockResponse === 'empty' ? [] : filtered || next ? [sample] : [pending, gone],
          nextCursor: next || filtered ? null : 'old-page', hasClipHistory: true,
        }, headers: corsHeaders });
      }
      if (url.pathname === sessionsPath) {
        return route.fulfill({ json: { items: [session], nextCursor: null }, headers: corsHeaders });
      }
      if (isDriverB) {
        return url.pathname === accountPath
          ? route.fulfill({ json: { accountId: 'synthetic-driver-b', verified: true, status: 'active' }, headers: corsHeaders })
          : route.fulfill({ status: 404, json: { code: 'resource_unavailable' }, headers: corsHeaders });
      }
      if (url.pathname === apiClip + '/playback' || url.pathname === reviewPath + '/incidents/' + incidentId + '/clip') {
        return route.fulfill({ json: sample, headers: corsHeaders });
      }
      if (url.pathname === apiClip + '/content') {
        return route.fulfill({ body: clipBytes, contentType: 'video/webm',
          headers: { ...corsHeaders, 'Content-Length': String(clipBytes.length), 'Cache-Control': 'private, no-store' } });
      }
      return route.fallback();
    });

    if (!durable) {
      mockResponse = 'first-use';
      await page.goto(origin + '/account/clips');
      await expect(page.getByRole('region', { name: 'Clip results' }).getByText('No clips yet.', { exact: false })).toBeVisible();
      await expect(page.getByRole('status')).toHaveText('No clips yet.');
      mockResponse = 'empty';
      await page.getByLabel('Behavior').selectOption('phoneUse');
      await page.getByRole('button', { name: 'Apply' }).click();
      await expect(page.getByRole('region', { name: 'Clip results' }).getByText('No clips match these filters.')).toBeVisible();
      mockResponse = 'rows';
      await page.getByRole('button', { name: 'Clear filters' }).click();
      await expect(page.getByText('Queue expires', { exact: false })).toBeVisible();
      await expect(page.getByText('Storage limit reached', { exact: false })).toBeVisible();
      await page.getByRole('button', { name: 'Next page' }).click();
      await expect.poll(() => Boolean(finishPaging)).toBe(true);
      await expect(page.getByText('Queue expires', { exact: false })).toBeVisible();
      finishPaging!();
      await expect(page.getByText('Page 2', { exact: true })).toBeVisible();
      await page.getByLabel('Behavior').selectOption('phoneUse');
      await page.getByRole('combobox', { name: 'Session', exact: true }).selectOption(session.sessionId);
      await page.getByLabel('From', { exact: true }).fill('2026-03-08');
      await page.getByLabel('Through', { exact: true }).fill('2026-03-08');
      await page.getByRole('button', { name: 'Apply' }).click();
      await expect(page.getByText('Page 1', { exact: true })).toBeVisible();
      const query = filterRequests.at(-1)!.searchParams;
      expect(Object.fromEntries(query)).toEqual({
        behavior: 'phoneUse', sessionId: session.sessionId,
        from: '2026-03-08T05:00:00.000Z', before: '2026-03-09T04:00:00.000Z',
      });
      await expect(page.getByText('Newest captures first · America/New_York')).toBeVisible();
    } else {
      await page.goto(origin + '/account/clips');
      await page.getByRole('button', { name: 'More sessions' }).click();
      await page.getByRole('combobox', { name: 'Session', exact: true }).selectOption(session.sessionId);
      await page.getByLabel('Behavior').selectOption('phoneUse');
      const day = new Intl.DateTimeFormat('sv-SE', {
        year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'America/New_York',
      }).format(new Date(durable.capturedAt));
      await page.getByLabel('From', { exact: true }).fill(day);
      await page.getByLabel('Through', { exact: true }).fill(day);
      await page.getByRole('button', { name: 'Apply' }).click();
    }
    const open = page.getByRole('link', { name: 'Open clip' }).first();
    await expect(open).toBeVisible();
    expect(mediaFetches).toBe(0);
    await open.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Available first segment')).toBeVisible();
    expect(mediaFetches).toBe(0);
    const play = page.getByRole('button', { name: 'Play', exact: true });
    await play.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Playback could not load' })).toBeVisible();
    await page.getByRole('button', { name: 'Retry playback' }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    const player = page.locator('video');
    await expect(player).toHaveAttribute('src', /^blob:/);
    await player.evaluate((video) => video.dispatchEvent(new Event('waiting')));
    await expect(page.getByRole('status').filter({ hasText: 'Buffering' })).toBeVisible();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Back 5 seconds' }).click();
    expect(await player.evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(0);
    await page.getByRole('slider', { name: 'Playback position' }).focus();
    await page.keyboard.press('ArrowRight');
    expect(await player.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeCloseTo(1, 1);
    await page.getByRole('button', { name: 'Forward 5 seconds' }).click();
    await page.getByRole('button', { name: 'Forward 5 seconds' }).click();
    await page.getByRole('button', { name: 'Forward 5 seconds' }).click();
    expect(await player.evaluate((video: HTMLVideoElement) => video.currentTime)).toBeCloseTo(12, 0);
    await page.getByRole('button', { name: 'Replay', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();

    await page.setViewportSize({ width: 320, height: 768 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.setViewportSize({ width: 640, height: 768 });
    await page.locator('html').evaluate((html) => { html.style.zoom = '2'; });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(640);
    await page.locator('html').evaluate((html) => { html.style.zoom = ''; });
    await page.setViewportSize({ width: 1280, height: 768 });
    await page.getByRole('link', { name: 'Back to Clips' }).click();
    await expect(open).toBeFocused();
    await expect(page.getByText('Applied filters · Phone use', { exact: false })).toBeVisible();

    await page.getByRole('link', { name: 'View incident' }).first().click();
    const incidentClip = page.getByRole('link', { name: 'Open clip' });
    await expect(incidentClip).toHaveAttribute('href', '/account/replay?clip=' + clipId);
    await page.getByRole('button', { name: 'Zoom in' }).click();
    const visibleRange = page.locator('p').filter({ hasText: /Visible range.*—/ });
    const savedRange = await visibleRange.innerText();
    await incidentClip.click();
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Back to incident' }).click();
    await expect(incidentClip).toBeFocused();
    await expect(visibleRange).toHaveText(savedRange);
    await incidentClip.click();
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    const objectUrl = await player.getAttribute('src');
    await switchIdentity(driverB.token);
    await expect(page.getByRole('heading', { name: 'This item is unavailable.' })).toBeVisible();
    await expect(player).toHaveCount(0);
    expect(await page.evaluate(() => (window as Window & { revokedClipUrls?: string[] }).revokedClipUrls)).toContain(objectUrl);
    await page.goBack();
    await expect(page.getByText('This item is unavailable.', { exact: true })).toBeVisible();
    await page.goto(origin + '/account/clips');
    await expect(page.getByRole('region', { name: 'Clip results' }).getByText('No clips yet.', { exact: false })).toBeVisible();
    await expect(page.locator('[data-clip-row]')).toHaveCount(0);
    await switchIdentity(driverAToken);
    await page.goto(origin + '/account/replay?clip=' + clipId);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    if (durableReviewApi) {
      const removed = await request.delete(durableReviewApi + apiClip, { headers: { 'x-rafiq-fixture-driver': 'a' } });
      expect(removed.status()).toBe(204);
    } else {
      denyClip = true;
    }
    await expect(page.getByRole('heading', { name: 'This item is unavailable.' })).toBeFocused({ timeout: 15_000 });
    await expect(page.locator('video')).toHaveCount(0);
    await expect(page.getByText('Drowsiness and Phone use', { exact: true })).toHaveCount(0);

  });
});

test('D06 discards a saved return from another owner before requesting any older page', async ({ page }) => {
  await signInFixture(page, 'd06-owner');
  await routeApi(page);
  const entryId = randomUUID();
  const other = endedRecord();
  const current = endedRecord();
  let requestedOlder = false;
  await page.addInitScript(({ entryId, sessionId }) => {
    sessionStorage.setItem('rafiq-history-return', JSON.stringify({
      entryId, accountId: 'another-account', authorityId: 'sess_another-driver',
      sessionId, cursors: ['private-older-page'], rowIds: [sessionId], offset: 40,
    }));
  }, { entryId, sessionId: other.sessionId });
  await page.route((url) => url.origin + url.pathname === sessionsApi, (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    requestedOlder ||= new URL(route.request().url()).searchParams.has('cursor');
    return route.fulfill({ json: { items: [current], nextCursor: null } });
  });

  await page.goto(origin + '/account/sessions?historyReturn=' + entryId);
  await expect(page.locator(`[data-history-row="${current.sessionId}"]`)).toBeVisible();
  await expect(page.locator(`[data-history-row="${other.sessionId}"]`)).toHaveCount(0);
  await expect(page).toHaveURL(/\/account\/sessions$/);
  expect(requestedOlder).toBe(false);
  expect(await page.evaluate(() => sessionStorage.getItem('rafiq-history-return'))).toBeNull();
});

for (const denial of [
  { status: 401, code: 'authentication_required', heading: 'Sign in to continue' },
  { status: 403, code: 'account_restricted', heading: 'Account restricted' },
]) {
  test(`D06 keeps a list 404 in Settings and routes ${denial.code}`, async ({ page }) => {
    await signInFixture(page, 'd06-list-access');
    await routeApi(page);
    let unavailable = true;
    await page.route((url) => url.origin + url.pathname === sessionsApi, (route) => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      return route.fulfill({
        status: unavailable ? 404 : denial.status,
        json: { code: unavailable ? 'resource_unavailable' : denial.code },
      });
    });

    await page.goto(origin + '/account/sessions');
    const neutralFailure = page.getByRole('alert').filter({ hasText: 'Session history is currently unavailable.' });
    await expect(neutralFailure).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeFocused();
    await expect(page.getByRole('link', { name: 'Return to Profile' })).toBeVisible();

    unavailable = false;
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByRole('heading', { name: denial.heading })).toBeFocused();
    await expect(neutralFailure).toHaveCount(0);
  });
}

test('DAT-03 deletes clip, session and account with keyboard confirmation and reconciliation', async ({ page, request }) => {
  test.skip(!durableReviewApi, 'Requires the authenticated PostgreSQL fixture.');
  test.setTimeout(60_000);
  const { lifecycle } = await (await request.get(durableReviewApi + '/fixture')).json();
  await signInFixture(page, 'dat03-driver-a');
  const clip = '/api/v1/clips/' + lifecycle.clip;
  const session = sessionsPath + '/' + lifecycle.session;
  let clipDeletes = 0;
  let clipChecks = 0;
  let accountDeletes = 0;
  let accountChecks = 0;
  await page.route(api + '/**', async (route) => {
    const method = route.request().method();
    if (method === 'OPTIONS') return route.fulfill({
      status: 204, headers: { ...corsHeaders, 'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS' },
    });
    const { pathname, search } = new URL(route.request().url());
    if (pathname === clip && method === 'DELETE') clipDeletes += 1;
    if (pathname === clip + '/deletion') clipChecks += 1;
    if (pathname === accountPath + '/deletion') accountChecks += 1;
    const response = await route.fetch({ url: durableReviewApi + pathname + search, headers: {
      'x-rafiq-fixture-driver': 'lifecycle-a', 'content-type': 'application/json',
    } });
    if (pathname === clip && method === 'DELETE' && clipDeletes === 1) {
      expect(response.status()).toBe(204);
      return route.abort('failed');
    }
    if (pathname === accountPath && method === 'DELETE') {
      accountDeletes += 1;
      expect(response.status()).toBe(202);
      return route.abort('failed');
    }
    return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } });
  });

  await page.goto(origin + '/account/privacy');
  await expect(page.getByRole('rowheader', { name: 'Clip waiting to upload' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Clips' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Sessions' })).toBeVisible();
  const dialog = page.getByRole('alertdialog');
  await page.goto(origin + '/account/replay?clip=' + lifecycle.clip);
  const deleteClip = page.getByRole('button', { name: 'Delete clip', exact: true });
  await deleteClip.click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(deleteClip).toBeFocused();
  expect(clipDeletes).toBe(0);
  await deleteClip.click();
  await dialog.getByRole('button', { name: 'Delete clip' }).click();
  await page.waitForURL('**/account/clips');
  await expect(page.getByText('Clip deleted', { exact: true })).toBeVisible();
  expect(clipDeletes).toBe(1);
  expect(clipChecks).toBe(1);
  const driverA = { 'x-rafiq-fixture-driver': 'lifecycle-a' };
  const driverB = { 'x-rafiq-fixture-driver': 'lifecycle-b' };
  const sync = await request.get(durableReviewApi + session + '/sync', { headers: driverA });
  expect((await sync.json()).durableItemIds).toContain(lifecycle.incident);
  expect((await request.get(durableReviewApi + clip + '/content', { headers: driverA })).status()).toBe(404);

  await page.goto(origin + '/account/detail?session=' + lifecycle.session);
  await page.getByRole('button', { name: 'Delete session', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Delete session' }).click();
  await expect(page.getByRole('heading', { name: 'Session history' })).toBeFocused();
  await expect(page.getByRole('status', { name: '' }).filter({ hasText: 'Session deleted' })).toBeVisible();
  expect((await request.get(durableReviewApi + session, { headers: driverA })).status()).toBe(404);

  const localSession = randomUUID();
  const localB = randomUUID();
  await seedLocalEvidence(page, localSession, [{
    ownerId: lifecycle.owner, sessionId: localSession, itemId: randomUUID(), kind: 'measurement',
  }], await makeLifecycleStorage(page, lifecycle.owner));
  await seedLocalEvidence(page, localB, [{
    ownerId: lifecycle.other, sessionId: localB, itemId: randomUUID(), kind: 'measurement',
  }], await makeLifecycleStorage(page, lifecycle.other));
  await page.goto(origin + '/account/privacy');
  await page.getByRole('button', { name: 'Delete account', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog.getByText('driver@example.net')).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete account' }).click();
  await expect(page.getByRole('heading', { name: 'Account access removed' })).toBeFocused();
  await page.waitForURL('**/account/deleted');
  expect(accountDeletes).toBe(1);
  expect(accountChecks).toBe(1);
  expect((await request.get(durableReviewApi + accountPath, { headers: driverA })).status()).toBe(401);
  expect((await request.get(durableReviewApi + sessionsPath + '/' + lifecycle.survivor, { headers: driverB })).status()).toBe(200);
  const owners = await page.evaluate(() => new Promise<string[]>((resolve, reject) => {
    const database = indexedDB.open('rafiq-private-store', 1);
    database.onerror = () => reject(database.error);
    database.onsuccess = () => {
      const rows = database.result.transaction('items', 'readonly').objectStore('items').getAll();
      rows.onerror = () => reject(rows.error);
      rows.onsuccess = () => { resolve(rows.result.map((row) => row.ownerId)); database.result.close(); };
    };
  }));
  expect(owners).toEqual([lifecycle.other]);
});

async function makeLifecycleStorage(page: Page, ownerId: string): Promise<EvidenceStorage> {
  const sample = await page.evaluate(async () => {
    const keys = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    const data = new Uint8Array(await crypto.subtle.exportKey('raw', keys));
    return [...data];
  });
  return {
    ownerId, deviceId: randomUUID(), keyId: randomUUID(), keyVersion: 'fixture-key-1',
    dataKey: Buffer.from(sample).toString('base64url'), wrappedKey: Buffer.from(sample).toString('base64url'),
  };
}

test('ANA-01 starts, polls and reopens a private R result for two drivers', async ({ page, request }) => {
  test.skip(!durableReviewApi, 'Requires the authenticated PostgreSQL browser fixture and worker.');
  test.setTimeout(120_000);
  const { analytics } = await (await request.get(durableReviewApi + '/fixture')).json();
  let fixtureDriver = 'analytics-a';
  const acceptedJobs: string[] = [];
  const calcHeaders = { ...corsHeaders, 'access-control-allow-headers': 'authorization, content-type, idempotency-key',
    'access-control-expose-headers': 'retry-after' };
  await page.route(api + '/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: calcHeaders });
    const { pathname, search } = new URL(route.request().url());
    const response = await route.fetch({ url: durableReviewApi + pathname + search, headers: {
      'x-rafiq-fixture-driver': fixtureDriver, 'content-type': 'application/json',
      ...(route.request().headers()['idempotency-key'] && {
        'idempotency-key': route.request().headers()['idempotency-key'],
      }),
    } });
    if (pathname.endsWith('/analytics') && route.request().method() === 'POST') {
      expect([200, 202]).toContain(response.status());
      acceptedJobs.push((await response.json()).job.jobId);
      // The server commits the first start even though the browser loses its response.
      if (acceptedJobs.length === 1) return route.abort('failed');
    }
    return route.fulfill({ response, headers: { ...response.headers(), ...calcHeaders } });
  });

  await signInFixture(page, 'analytics-driver-a');
  const detail = (id: string) => origin + '/account/detail?session=' + id;
  await page.goto(detail(analytics.a));
  const start = page.getByRole('button', { name: 'Calculate fixture analytics' });
  await start.click();
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(() => acceptedJobs.length).toBe(2);
  expect(acceptedJobs[1]).toBe(acceptedJobs[0]);
  await expect(page.getByText(/Ready .*Catalog fixture-catalog-1/)).toBeVisible({ timeout: 40_000 });
  await page.reload();
  await expect(page.getByText(/Ready .*Catalog fixture-catalog-1/)).toBeVisible({ timeout: 40_000 });

  await page.goto(origin + '/account/dashboard');
  const dashboardMetrics = page.getByRole('region', { name: 'Full-session metrics' });
  await expect(dashboardMetrics.getByRole('heading')).toHaveCount(5);
  await expect(dashboardMetrics.getByText('36 incidents/hour', { exact: true })).toBeVisible();
  await expect(dashboardMetrics.getByText('40% (0.4 ratio)', { exact: true })).toBeVisible();
  await expect(dashboardMetrics.getByText('90,000 usable ms / 100,000 monitored ms', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Open session detail' }).click();
  await expect(page).toHaveURL(detail(analytics.a));
  await expect(page.getByText(/Ready .*Catalog fixture-catalog-1/)).toBeVisible();
  await expect(dashboardMetrics.getByText('36 incidents/hour', { exact: true })).toBeVisible();
  await expect(dashboardMetrics.getByText('90,000 usable ms / 100,000 monitored ms', { exact: true })).toBeVisible();

  fixtureDriver = 'analytics-b';
  await signInFixture(page, 'analytics-driver-b');
  const privateA = await request.get(durableReviewApi + sessionsPath + '/' + analytics.a + '/analytics',
    { headers: { 'x-rafiq-fixture-driver': fixtureDriver } });
  expect(privateA.status()).toBe(404);
  await page.goto(detail(analytics.b));
  await start.click();
  await expect(page.getByText(/Ready .*Catalog fixture-catalog-1/)).toBeVisible({ timeout: 40_000 });
  expect(acceptedJobs[2]).not.toBe(acceptedJobs[0]);
});
