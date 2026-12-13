import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api, analysisFixtureOrigin as origin, corsHeaders, respondToPreflight, signInFixture,
} from './analysis-fixture';

// Issue #186 across the real stack: browser IndexedDB encryption, FastAPI sync,
// PostgreSQL 0035_dataset_rows, the Python/R worker, D07, D09 and the CSV export.
// The web app calls a fixed API origin, so every request is forwarded unchanged
// to the authenticated DAT-04 bridge. No response is stubbed.
const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
const driver = { 'x-rafiq-fixture-driver': 'dataset-a' };
const otherDriver = { 'x-rafiq-fixture-driver': 'dataset-b' };
const anonymous = { 'x-rafiq-fixture-driver': 'dataset-anonymous' };
const csvHeader = 'Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert';
const labels = ['Normal', 'Drowsy', 'Distracted', 'Using Phone', 'Eating', 'Drinking'];

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY || !durableApi,
    'Requires the signed-in web fixture and authenticated PostgreSQL/R backend.');
});

async function installSyntheticCamera(page: Page) {
  await page.addInitScript(() => {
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
      { kind: 'videoinput', deviceId: 'synthetic-integrated-camera', label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      return canvas.captureStream(12);
    };
  });
}

async function forwardToDurableApi(page: Page) {
  await page.route(api + '/**', async (route) => {
    const call = route.request();
    if (call.method() === 'OPTIONS') return respondToPreflight(route);
    const { pathname, search } = new URL(call.url());
    const key = call.headers()['idempotency-key'];
    const response = await route.fetch({
      url: durableApi + pathname + search,
      headers: { ...driver, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    });
    return route.fulfill({ response, headers: { ...response.headers(), ...corsHeaders } }).catch(() => {});
  });
}

async function recordSession(page: Page, { drowsy }: { drowsy: boolean }) {
  const main = page.getByRole('main');
  await page.goto(origin + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  const start = main.getByRole('button', { name: 'Start session' });
  await expect(start).toHaveAttribute('aria-disabled', 'false');
  await start.click();
  await expect(page).toHaveURL(/\/account\/session\?session=/, { timeout: 15_000 });
  const sessionId = new URL(page.url()).searchParams.get('session')!;
  const telemetry = main.locator('.live-telemetry');
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal', { timeout: 10_000 });
  // Keep at least two 1 Hz samples in each state.
  await page.waitForTimeout(2_200);
  if (drowsy) {
    await main.getByRole('button', { name: 'Synthetic drowsiness', exact: true }).click();
    await expect(telemetry).toHaveAttribute('data-driver-state', 'Drowsy', { timeout: 10_000 });
    await page.waitForTimeout(2_200);
  }
  await main.getByRole('button', { name: 'End session' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(page).toHaveURL(/\/account\/summary\?session=/, { timeout: 20_000 });
  return sessionId;
}

async function storedDatasetItems(page: Page, sessionId: string) {
  return page.evaluate(async (session) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const opened = indexedDB.open('rafiq-private-store');
      opened.onsuccess = () => resolve(opened.result);
      opened.onerror = () => reject(opened.error);
    });
    const rows = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const all = database.transaction('items').objectStore('items').getAll();
      all.onsuccess = () => resolve(all.result as Array<Record<string, unknown>>);
      all.onerror = () => reject(all.error);
    });
    database.close();
    return rows.filter((row) => row.sessionId === session && row.kind === 'datasetRecord')
      .map((row) => ({ status: row.status, payload: String(row.payload) }));
  }, sessionId);
}

async function waitForAnalytics(request: APIRequestContext, sessionId: string) {
  const path = durableApi + '/api/v1/sessions/' + sessionId + '/analytics';
  const started = await request.post(path, {
    headers: { ...driver, 'idempotency-key': randomUUID() }, data: { schemaVersion: 1 },
  });
  expect([200, 202]).toContain(started.status());
  let body = {} as AnalyticsStatus;
  await expect.poll(async () => {
    body = await (await request.get(path, { headers: driver })).json();
    return body.state;
  }, { timeout: 60_000, intervals: [500] }).toBe('ready');
  return body.result;
}

type Distribution = {
  behavior: string; status: string; count: number | null;
  min: number | null; q1: number | null; median: number | null; mean: number | null;
};
type AnalyticsStatus = { state: string; result: { behaviorAnalysis: { confidenceDistributions: Distribution[] } } };

function format(value: number | null) {
  return value === null ? '—' : value.toFixed(3);
}

test('#186 syncs browser dataset rows through PostgreSQL and R into D07, D09 and an owner-only CSV', async ({ page, request }) => {
  test.setTimeout(240_000);
  expect((await request.put(durableApi + '/fixture/dataset/reinstate')).status()).toBe(204);
  await signInFixture(page, 'dataset-full-stack');
  await installSyntheticCamera(page);
  await forwardToDurableApi(page);

  // 1. D03 encrypts datasetRecord items in IndexedDB and the sync commits them.
  const sessionId = await recordSession(page, { drowsy: true });
  const stored = await storedDatasetItems(page, sessionId);
  expect(stored.length).toBeGreaterThanOrEqual(3);
  for (const item of stored) {
    expect(item.status).toBe('committed');
    expect(item.payload).not.toContain('Drowsy');
    expect(item.payload).not.toContain('Normal');
  }

  // 2. The owner-scoped export reads the persisted 0035_dataset_rows rows.
  const exportPath = durableApi + '/api/v1/sessions/' + sessionId + '/export';
  const exported = await request.get(exportPath, { headers: driver });
  expect(exported.status()).toBe(200);
  expect(exported.headers()['content-type']).toMatch(/^text\/csv/);
  expect(exported.headers()['cache-control']).toBe('private, no-store');
  const csv = await exported.text();
  const [header, ...lines] = csv.trimEnd().split('\n');
  expect(header).toBe(csvHeader);
  expect(lines).toHaveLength(stored.length);
  const rows = lines.map((line) => line.split(','));
  for (const row of rows) {
    expect(row[0]).toBe(sessionId);
    expect(labels).toContain(row[2]);
    expect(Number(row[5])).toBeGreaterThanOrEqual(0);
    expect(Number(row[5])).toBeLessThanOrEqual(1);
    expect(['ON', 'OFF']).toContain(row[6]);
  }
  const behaviors = new Set(rows.map((row) => row[2]));
  expect(behaviors.has('Normal') && behaviors.has('Drowsy')).toBe(true);

  // 3. Other drivers and unauthenticated calls are denied.
  expect((await request.get(exportPath, { headers: otherDriver })).status()).toBe(404);
  expect((await request.get(exportPath, { headers: anonymous })).status()).toBe(401);
  expect((await request.get(durableApi + '/api/v1/sessions/' + sessionId + '/analytics', { headers: otherDriver }))
    .status()).toBe(404);

  // 4. The real worker runs session_summary.R and publishes confidence distributions.
  const result = await waitForAnalytics(request, sessionId);
  const distributions = result.behaviorAnalysis.confidenceDistributions;
  const normal = distributions.find((row) => row.behavior === 'normal')!;
  expect(normal.status).toBe('available');
  expect(normal.count).toBe(rows.filter((row) => row[2] === 'Normal').length);
  const scores = rows.filter((row) => row[2] === 'Normal').map((row) => Number(row[5]));
  expect(Math.abs(normal.mean! - scores.reduce((sum, value) => sum + value, 0) / scores.length)).toBeLessThanOrEqual(0.000001);

  // 5. D07 renders the same R values and downloads the same CSV bytes.
  const main = page.getByRole('main');
  await page.goto(origin + '/account/detail?session=' + sessionId);
  const table = main.getByRole('table', { name: 'Confidence score distribution statistics' });
  await expect(table.getByRole('row', { name: new RegExp('^Normal ' + normal.count + ' ' + format(normal.min)
    + ' ' + format(normal.q1) + ' ' + format(normal.median) + ' ' + format(normal.mean)) })).toBeVisible({ timeout: 15_000 });
  const download = page.waitForEvent('download');
  await main.getByRole('button', { name: 'Download session CSV' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('rafiq-session-' + sessionId + '.csv');
  expect(await readFile((await file.path())!, 'utf8')).toBe(csv);

  // 6. D09 pools the same scores through personal_overview.R with time-of-day buckets.
  await page.goto(origin + '/account/overview');
  const overviewTable = main.getByRole('region', { name: 'Confidence score distributions', exact: true })
    .getByRole('table', { name: 'Confidence score distribution statistics' });
  await expect(overviewTable.getByRole('row', { name: /^Normal \d+ / })).toBeVisible({ timeout: 60_000 });
  const timeOfDay = main.locator('section', { has: page.getByRole('heading', { name: 'Time of day' }) });
  await expect(timeOfDay.getByRole('list', { name: 'Time-of-day rates' }).getByRole('listitem')).toHaveCount(4);
  await timeOfDay.getByText('View time-of-day data').click();
  await expect(timeOfDay.getByRole('table', { name: 'Time-of-day exact values' }).getByRole('row')).toHaveCount(5);

  // 7. An expired retained session is denied immediately.
  const expiring = await recordSession(page, { drowsy: false });
  const expiringExport = durableApi + '/api/v1/sessions/' + expiring + '/export';
  expect((await request.get(expiringExport, { headers: driver })).status()).toBe(200);
  expect((await request.put(durableApi + '/fixture/dataset/expire/' + expiring)).status()).toBe(204);
  expect((await request.get(expiringExport, { headers: driver })).status()).toBe(404);

  // 8. Suspension denies the export until the account is reinstated.
  expect((await request.put(durableApi + '/fixture/dataset/suspend')).status()).toBe(204);
  try {
    expect((await request.get(exportPath, { headers: driver })).status()).toBe(403);
  } finally {
    expect((await request.put(durableApi + '/fixture/dataset/reinstate')).status()).toBe(204);
  }
  expect((await request.get(exportPath, { headers: driver })).status()).toBe(200);

  // 9. Deletion denies the export immediately.
  expect((await request.delete(durableApi + '/api/v1/sessions/' + sessionId, { headers: driver })).status()).toBe(204);
  expect((await request.get(exportPath, { headers: driver })).status()).toBe(404);
});
