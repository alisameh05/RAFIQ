import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { webmFrame, webmHeader } from '../app/account/clip-webm';
import {
  analysisFixtureApi as api, analysisFixtureOrigin as origin, corsHeaders,
  fixtureIdentity, signInFixture,
} from './analysis-fixture';

const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
const whatIf = '/account/what-if';

type J4Storage = {
  ownerId: string;
  keyId: string;
  deviceId: string;
  keyVersion: string;
  wrappedKey: string;
  dataKey: string;
};

type J4SessionFixture = {
  sessionId: string;
  evidence: Record<string, unknown>[];
};

type J4Fixture = {
  yesterdayDate: string;
  twoDaysAgoDate: string;
  storage: J4Storage;
  clipSession: J4SessionFixture & {
    missingMediaIncidentId: string;
    clipIncidentId: string;
    clipId: string;
  };
  fifteen: J4SessionFixture & { incidentId: string };
  thirty: J4SessionFixture & { incidentId: string };
  priorEligibleId: string;
  priorLowCovId: string;
  newerId: string;
};

async function seedEvidence(page: Page, sessionId: string, items: Record<string, unknown>[], storage: J4Storage) {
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
  }, { ...storage, sessionId, items });
}

async function encodeWebmClip(page: Page) {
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
  return Buffer.concat([
    ...webmHeader(32, 32, 12_000),
    ...frames.map((frame, index) => webmFrame(index * 125, Uint8Array.from(frame))),
  ]);
}

async function checkReflowAndZoom(page: Page, width: number) {
  await page.setViewportSize({ width, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { document.documentElement.style.zoom = '4'; });
  try {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    await page.evaluate(() => { document.documentElement.style.zoom = ''; });
  }
}

async function connectDurable(page: Page, initialDriver: string) {
  let driver = initialDriver;
  let holdOverview = false;
  let overviewHeld = false;
  let releaseOverview: (() => void) | undefined;
  let overviewGate: Promise<void> | null = null;
  const token = await signInFixture(page, initialDriver);
  const headers = {
    ...corsHeaders,
    'access-control-allow-headers': 'authorization, content-type, idempotency-key',
    'access-control-expose-headers': 'retry-after',
  };
  await page.route(api + '/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const { pathname, search } = new URL(req.url());
    const key = req.headers()['idempotency-key'];
    const requestDriver = driver;
    if (holdOverview && pathname === '/api/v1/analysis/personal-overview') {
      holdOverview = false;
      overviewHeld = true;
      await overviewGate;
    }
    const response = await route.fetch({
      url: durableApi! + pathname + search,
      headers: {
        'x-rafiq-fixture-driver': requestDriver,
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
    });
    return route.fulfill({ response, headers: { ...response.headers(), ...headers } }).catch(() => {});
  });
  return {
    token,
    async switchDriver(next: string, { dispatch = false } = {}) {
      driver = next;
      const identity = fixtureIdentity(next);
      await page.context().addCookies([
        { url: origin!, name: '__session', value: identity.token },
        { url: origin!, name: '__client_uat', value: String(identity.now) },
      ]);
      if (dispatch) {
        await page.evaluate((detail) => {
          window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
        }, identity);
      }
      return identity;
    },
    holdNextOverview() {
      holdOverview = true;
      overviewHeld = false;
      overviewGate = new Promise<void>((resolve) => { releaseOverview = resolve; });
    },
    isOverviewHeld() { return overviewHeld; },
    releaseOverview() { releaseOverview?.(); },
  };
}

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY || !durableApi,
    'Requires the signed-in web fixture and authenticated PostgreSQL/R backend.');
});

test('J4 local journey verifies first use, syncing handoff, session detail, clip/missing-media, overview findings, and isolation', async ({ page, request }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const fixtureReply = await request.get(durableApi + '/fixture/j4');
  expect(fixtureReply.status()).toBe(200);
  const j4 = await fixtureReply.json() as J4Fixture;

  await page.goto(origin + '/healthz');
  const clipBytes = await encodeWebmClip(page);
  const clipUpload = await request.put(durableApi + '/fixture/j4-clip', {
    data: clipBytes,
    headers: { 'content-type': 'video/webm' },
  });
  expect(clipUpload.status()).toBe(200);

  // 1. Second owner (j4-b) experiences first use and zero unauthorized access.
  const conn = await connectDurable(page, 'j4-b');
  await page.goto(origin + '/account/dashboard');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(page.getByText('No sessions yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Start session' })).toBeVisible();

  const foreignHeaders = { headers: { 'x-rafiq-fixture-driver': 'j4-b' } };
  const ownerHeaders = { headers: { 'x-rafiq-fixture-driver': 'j4-a' } };
  expect((await request.get(`${durableApi}/api/v1/sessions/${j4.clipSession.sessionId}`, foreignHeaders)).status()).toBe(404);
  expect((await request.get(`${durableApi}/api/v1/sessions/${j4.clipSession.sessionId}/analytics`, foreignHeaders)).status()).toBe(404);
  expect((await request.get(`${durableApi}/api/v1/clips/${j4.clipSession.clipId}`, foreignHeaders)).status()).toBe(404);
  expect((await request.get(`${durableApi}/api/v1/sessions/00000000-0000-4000-8000-000000000000`, ownerHeaders)).status()).toBe(404);

  const paged = await request.get(`${durableApi}/api/v1/sessions?limit=2`, ownerHeaders);
  expect(paged.status()).toBe(200);
  const { nextCursor } = await paged.json() as { nextCursor: string | null };
  expect(nextCursor).toBeTruthy();
  const foreignCursor = await request.get(`${durableApi}/api/v1/sessions?cursor=${encodeURIComponent(nextCursor!)}`, foreignHeaders);
  expect([200, 404]).toContain(foreignCursor.status());
  if (foreignCursor.status() === 200) {
    expect((await foreignCursor.json()).items).toEqual([]);
  }

  const foreignOverview = await request.post(`${durableApi}/api/v1/analysis/personal-overview`, {
    ...foreignHeaders,
    data: { scope: { timeZone: 'UTC', sessionIds: [j4.fifteen.sessionId, j4.thirty.sessionId] } },
  });
  expect(foreignOverview.status()).toBe(200);
  const foreignOverviewBody = await foreignOverview.json();
  expect(foreignOverviewBody.state).toBe('unavailable');
  expect(foreignOverviewBody.invalidSessionIds.sort()).toEqual([j4.fifteen.sessionId, j4.thirty.sessionId].sort());
  expect(foreignOverviewBody.result).toBeUndefined();

  // 2. Owner (j4-a) Dashboard during newer session sync -> finalizes -> keyboard handoff.
  await conn.switchDriver('j4-a');
  await page.goto(origin + '/healthz');
  await seedEvidence(page, j4.clipSession.sessionId, j4.clipSession.evidence, j4.storage);
  await seedEvidence(page, j4.thirty.sessionId, j4.thirty.evidence, j4.storage);

  await page.goto(origin + '/account/dashboard');
  const cards = page.getByRole('region', { name: 'Full-session metrics' });
  await expect(cards.getByRole('heading')).toHaveCount(5);
  await expect(cards.getByText('900,000 ms', { exact: true })).toBeVisible();
  await expect(cards.getByText('8 incidents/hour', { exact: true })).toBeVisible();
  await expect(cards.getByText('50,000 ms', { exact: true })).toBeVisible();
  await expect(cards.getByText('90% (0.9 ratio)', { exact: true })).toBeVisible();
  await expect(page.getByText('Syncing session records')).toBeVisible();
  expect(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length)).toBe(0);

  const statusLink = page.getByRole('link', { name: 'View session status' });
  await statusLink.focus();
  expect((await request.put(durableApi + '/fixture/j4-finalize-newer')).status()).toBe(200);
  const openNewer = page.getByRole('button', { name: 'Open newer session' });
  await expect(openNewer).toBeVisible({ timeout: 30_000 });
  await expect(statusLink).toBeFocused();
  await expect(cards.getByText('50,000 ms', { exact: true })).toBeVisible();
  await openNewer.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('link', { name: 'Open session detail' })).toHaveAttribute(
    'href', `/account/detail?session=${j4.newerId}`,
  );
  await expect(cards.getByText('0 incidents/hour', { exact: true })).toBeVisible();

  // 3. Session Detail (D07) & Incident Details (D08): full-session KPIs, zoom invariant, missing media, authorized clip.
  await page.goto(origin + '/account/detail?session=' + j4.clipSession.sessionId);
  const main = page.getByRole('main');
  const detailMetrics = main.getByRole('region', { name: 'Full-session metrics' });
  await expect(detailMetrics.getByText('900,000 ms', { exact: true })).toBeVisible();
  await expect(detailMetrics.getByText('50,000 ms', { exact: true })).toBeVisible();
  await expect(detailMetrics.getByText('90% (0.9 ratio)', { exact: true })).toBeVisible();
  const breakdown = main.getByRole('region', { name: 'Behavior breakdown' });
  await breakdown.getByRole('radio', { name: 'Count' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(breakdown.getByRole('radio', { name: 'Duration' })).toBeChecked();
  await breakdown.getByText('Exact behavior breakdown').click();
  await expect(breakdown.getByRole('row', { name: 'Drowsiness 2 40.000 s' })).toBeVisible();
  await expect(breakdown.getByRole('row', { name: 'Phone use 1 20.000 s' })).toBeVisible();

  const metricsBeforeZoom = await detailMetrics.innerText();
  await main.getByRole('button', { name: 'Zoom in' }).press('Enter');
  await expect(main.getByRole('status').filter({ hasText: 'Visible range' })).toBeVisible();
  expect(await detailMetrics.innerText()).toBe(metricsBeforeZoom);
  await main.getByRole('button', { name: 'Reset zoom' }).press('Enter');

  const incidentMarkers = main.locator('.timeline-event-lane .timeline-marker-incident');
  await expect(incidentMarkers).toHaveCount(2);
  await incidentMarkers.first().focus();
  await page.keyboard.press('Enter');
  await expect(main.getByRole('heading', { name: /Incident details/ })).toBeVisible();
  await expect(main.getByText('Overlap: 10.000 s')).toBeVisible();
  await expect(main.getByText('No playable clip is available for this incident.')).toBeVisible();
  await expect(detailMetrics.getByText('50,000 ms', { exact: true })).toBeVisible();

  // Select second incident via ordered event list -> open authorized clip -> return to same incident.
  const eventList = main.getByRole('region', { name: 'Visible range events' });
  await eventList.getByRole('button', { name: /^Incident ·/ }).last().click();
  const openClip = main.getByRole('link', { name: 'Open clip' });
  await expect(openClip).toBeVisible();
  await openClip.click();
  await expect(page).toHaveURL(new RegExp('/account/replay\\?clip=' + j4.clipSession.clipId));
  await expect(page.getByText('Available first segment')).toBeVisible();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(main.locator('video')).toHaveAttribute('src', /^blob:/);
  await main.getByRole('link', { name: 'Back to incident' }).click();
  await expect(page).toHaveURL(new RegExp('incident=' + j4.clipSession.clipIncidentId));
  await expect(openClip).toBeFocused();
  await checkReflowAndZoom(page, 320);

  // 4. Personal Overview (D09) via Dashboard one-action link -> eligible & ineligible findings + exact table parity.
  await page.goto(origin + '/account/dashboard');
  await main.getByRole('link', { name: 'Personal Overview' }).click();
  await expect(page).toHaveURL(/\/account\/overview$/);
  const findings = page.getByRole('region', { name: 'Findings' });

  // Last 7 days -> prior 7-day window has priorLowCovId (80% coverage < 90%) -> ineligible finding with preserved figures.
  await page.getByRole('radio', { name: 'Last 7 days' }).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(findings.getByText('Change unavailable · The prior period had less than 90% observation coverage.'))
    .toHaveCount(3, { timeout: 30_000 });

  // Custom range [yesterday, yesterday] -> 2 incidents in 15m + 1 in 30m = 4 incidents/hr; prior has 0 -> eligible finding.
  await page.getByRole('radio', { name: 'Custom range' }).press('Space');
  await page.getByLabel('From', { exact: true }).fill(j4.yesterdayDate);
  await page.getByLabel('Through', { exact: true }).fill(j4.yesterdayDate);
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  // The previous result stays visible while the new job is pending and also has a zero prior rate,
  // so wait for the selected range itself before reading the comparison.
  await expect(findings.getByText(j4.yesterdayDate + ' through ' + j4.yesterdayDate, { exact: true }))
    .toBeVisible({ timeout: 30_000 });
  await expect(findings.getByText('Prior period · 0 incidents per monitored hour')).toBeVisible();
  await expect(findings.getByText('Absolute change · +4 incidents per monitored hour')).toBeVisible();
  await expect(page.getByText('2,610,000 usable ms / 2,700,000 monitored ms')).toBeVisible();

  const ranking = page.getByRole('region', { name: 'Behavior ranking' });
  await ranking.getByText('View ranking data').press('Enter');
  const exactRankings = ranking.getByRole('table', { name: 'Ranking exact values' });
  await ranking.getByRole('radio', { name: 'Usable duration' }).press('Space');
  await expect(exactRankings.getByRole('row', { name: /Drowsiness/ })).toContainText('70,000 ms');
  await expect(page.getByRole('region', { name: 'Behavior overlap' }).getByText('2 overlaps · 2 jointly observable sessions').first())
    .toBeVisible();

  // Compare two sessions (fifteen + thirty) -> thirty shows exact 40,000 ms behavior time from 30s + 20s sharing 10s.
  const sessionsGroup = page.getByRole('group', { name: 'Sessions', exact: true });
  await sessionsGroup.getByText('All eligible sessions', { exact: true }).press('Enter');
  for (const box of await sessionsGroup.getByRole('checkbox').all()) {
    await box.check();
  }
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  const compareTable = page.getByRole('table', { name: 'Selected session metrics' });
  await expect(compareTable).toBeVisible({ timeout: 30_000 });
  await expect(compareTable).toContainText('40,000 ms');
  await expect(compareTable).toContainText('8 incidents per monitored hour');
  await expect(compareTable).toContainText('2 incidents per monitored hour');

  await checkReflowAndZoom(page, 320);

  // 5. Deletion invalidates prior comparison safely while preserving current KPIs.
  expect((await request.delete(`${durableApi}/api/v1/sessions/${j4.priorEligibleId}`, ownerHeaders)).status()).toBe(204);
  for (const box of await sessionsGroup.getByRole('checkbox').all()) {
    await box.uncheck();
  }
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(findings.getByText('Change unavailable · The prior period has no eligible completed sessions under the applied filters.'))
    .toHaveCount(3, { timeout: 30_000 });

  // 6. Account switch with an in-flight Personal Overview request discards j4-a bytes.
  conn.holdNextOverview();
  try {
    await page.goto(origin + '/account/overview');
    await expect.poll(() => conn.isOverviewHeld()).toBe(true);
    await conn.switchDriver('j4-b', { dispatch: true });
    conn.releaseOverview();
    await expect(page.getByText('No ready analytics in this date range.')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('table', { name: 'Selected session metrics' })).toHaveCount(0);
    await expect(page.getByText('2,610,000 usable ms')).toHaveCount(0);
  } finally {
    conn.releaseOverview();
  }
});

test('J5 local journey verifies What-If without labels, Studio designs/export parity, and pending/approved Benchmark', async ({ page, browser, request }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });

  // 1. What-If without compatible reference labels.
  const { replaySession } = await (await request.get(durableApi + '/fixture')).json() as { replaySession: string };
  const replayConn = await connectDurable(page, 'replay-a');
  await page.goto(origin + whatIf + '?sessionId=' + replaySession);
  await expect(page.getByText('Reference labels unavailable.', { exact: false })).toBeVisible();
  await page.getByRole('textbox', { name: 'Drowsiness exact threshold' }).fill('0.70');
  await page.getByRole('button', { name: 'Run simulation' }).click();
  await expect(page).toHaveURL(/\/account\/what-if\?runId=[a-f0-9-]{36}$/);
  const replayUrl = page.url();
  const whatIfTable = page.getByRole('table', { name: 'Drowsiness descriptive comparison' });
  await expect(whatIfTable.getByRole('row', { name: /Threshold-positive samples/ })).toContainText('+11 samples', { timeout: 40_000 });
  await expect(page.getByText('Reference labels are unavailable for this replay', { exact: false })).toBeVisible();
  await checkReflowAndZoom(page, 320);

  await page.reload();
  await expect(whatIfTable).toBeVisible();

  const otherContext = await browser.newContext();
  try {
    const otherPage = await otherContext.newPage();
    await connectDurable(otherPage, 'replay-b');
    await otherPage.goto(replayUrl);
    await expect(otherPage.getByText('This comparison is unavailable.', { exact: false })).toBeVisible();
    await expect(otherPage.getByRole('table')).toHaveCount(0);
  } finally {
    await otherContext.close();
  }
  expect(replayConn.token).toBeTruthy();

  // 2. Benchmark (D16): pending -> withheld -> missing -> approved against real FastAPI.
  await replayConn.switchDriver('j4-a');
  try {
    expect((await request.put(durableApi + '/fixture/benchmark-mode/pending')).status()).toBe(204);
    await page.goto(origin + '/account/benchmark');
    await expect(page.getByRole('status')).toHaveText('Benchmark results are awaiting approval.');
    await expect(page.getByRole('heading', { name: 'Detection by behavior' })).toHaveCount(0);

    expect((await request.put(durableApi + '/fixture/benchmark-mode/withheld')).status()).toBe(204);
    await page.reload();
    await expect(page.getByRole('status')).toHaveText('This benchmark release is withheld.');

    expect((await request.put(durableApi + '/fixture/benchmark-mode/approved')).status()).toBe(204);
    await page.goto(origin + '/account/benchmark?releaseId=unknown-release');
    await expect(page.getByRole('status')).toHaveText('This benchmark release is unavailable.');

    await page.goto(origin + '/account/benchmark');
    const detection = page.getByRole('region', { name: 'Detection by behavior' });
    await expect(detection).toBeVisible();
    await expect(page.getByText('synthetic-controlled-release-v1')).toBeDefined();
    await page.getByText('Evaluation details', { exact: true }).press('Enter');
    await expect(page.getByText('synthetic-controlled-release-v1')).toBeVisible();
    await detection.getByLabel('Measure').selectOption('f1');
    await page.getByText('View data', { exact: true }).press('Enter');
    const benchmarkTable = page.getByRole('region', { name: 'Benchmark exact values' });
    await expect(benchmarkTable.getByRole('row', { name: /False warnings/ })).toContainText('1 warning over 2 monitored hours');
    await expect(benchmarkTable.getByRole('row', { name: /Warning delay · p95/ })).toContainText('950 ms');
    await checkReflowAndZoom(page, 320);
  } finally {
    await request.put(durableApi + '/fixture/benchmark-mode/approved');
  }

  // 3. Studio gated state + approved export parity across paired and independent designs.
  await replayConn.switchDriver('studio-a');
  await page.goto(origin + '/account/studio');
  await page.getByLabel('Dataset').selectOption('synthetic-paired');
  await page.getByLabel('First condition').selectOption('baseline');
  await page.getByLabel('Second condition').selectOption('comparison');
  await page.getByRole('button', { name: 'Run study' }).click();
  const exact = page.getByRole('table', { name: 'Study evidence' });
  await expect(exact).toBeVisible({ timeout: 40_000 });
  const exportButton = page.getByRole('button', { name: 'Export aggregate' });
  await expect(exportButton).toBeDisabled();
  await expect(exportButton).toHaveAccessibleDescription('Aggregate downloads aren’t available yet.');

  expect((await request.put(durableApi + '/fixture/enable-synthetic-study-export')).status()).toBe(204);
  try {
    await page.reload();
    await expect(exportButton).toHaveAttribute('aria-disabled', 'false');
    const pairedId = new URL(page.url()).searchParams.get('studyId')!;
    const downloadPromise = page.waitForEvent('download');
    await exportButton.click();
    const download = await downloadPromise;
    const exported = JSON.parse(await readFile((await download.path())!, 'utf8'));
    const apiStudy = (await (await request.get(`${durableApi}/api/v1/analysis/studio/runs/${pairedId}`, {
      headers: { 'x-rafiq-fixture-driver': 'studio-a' },
    })).json()).result;
    expect(exported.format).toBe('rafiq-studio-aggregate-json-v1');
    expect(exported.groups).toEqual(apiStudy.groups);
    expect(exported.inference).toEqual(apiStudy.inference);
    expect(exported.provenance).toEqual(apiStudy.provenance);
    await checkReflowAndZoom(page, 320);
  } finally {
    await request.put(durableApi + '/fixture/disable-synthetic-study-export');
  }
});
