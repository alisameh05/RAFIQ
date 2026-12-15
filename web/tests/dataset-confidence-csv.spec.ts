import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page, type Route } from '@playwright/test';
import {
  LOCAL_LIVE_WHAT_IF_BATCH_SIZE, LOCAL_LIVE_WHAT_IF_CADENCE_MS, LOCAL_LIVE_WHAT_IF_SERIES,
  WhatIfMeasurementRecorder,
} from '../app/account/what-if-recorder';
import {
  analysisFixtureApi, analysisFixtureOrigin, corsHeaders, installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';

test.beforeEach(() => {
  test.skip(!analysisFixtureOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

const versions = { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' };

function endedSession(sessionId: string) {
  return {
    sessionId,
    startedAt: '2026-12-10T10:00:00.000Z',
    endedAt: '2026-12-10T10:01:00.000Z',
    state: 'ended',
    analyticsState: 'ready',
    lastDurableObservationMs: 60000,
    versions,
    finalizationKind: 'normal',
  };
}

const sampleConfidenceDistributions = [
  {
    behavior: 'normal', status: 'available', count: 4,
    min: 0.2, q1: 0.35, median: 0.5, mean: 0.5, q3: 0.65, max: 0.8,
    bins: [0, 1, 1, 1, 1],
  },
  {
    behavior: 'drowsiness', status: 'available', count: 2,
    min: 0.75, q1: 0.8, median: 0.85, mean: 0.85, q3: 0.9, max: 0.95,
    bins: [0, 0, 0, 1, 1],
  },
  {
    behavior: 'distraction', status: 'available', count: 0,
    min: null, q1: null, median: null, mean: null, q3: null, max: null,
    bins: [0, 0, 0, 0, 0],
  },
  {
    behavior: 'phoneUse', status: 'available', count: 1,
    min: 0.82, q1: 0.82, median: 0.82, mean: 0.82, q3: 0.82, max: 0.82,
    bins: [0, 0, 0, 0, 1],
  },
  {
    behavior: 'eating', status: 'unavailable', count: null,
    min: null, q1: null, median: null, mean: null, q3: null, max: null,
    bins: null,
  },
  {
    behavior: 'drinking', status: 'available', count: 0,
    min: null, q1: null, median: null, mean: null, q3: null, max: null,
    bins: [0, 0, 0, 0, 0],
  },
];

test('D07 displays R confidence distributions with accessible table and downloads owner-scoped session CSV', async ({ page }) => {
  const token = await signInFixture(page, 'd07-confidence-csv');
  const accountId = await installAnalysisAccount(page);
  const sessionId = randomUUID();
  const record = endedSession(sessionId);

  await page.route(analysisFixtureApi + '/account/session-context**', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ headers: corsHeaders, json: {
        destination: 'summary', accountId, acceptedVersion: 'controlled-use-1', sessionId,
        deviceId: randomUUID(), state: 'ended', operatingMode: 'stationary',
      } }));

  await page.route(analysisFixtureApi + '/sessions/' + sessionId, (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ headers: corsHeaders, json: record }));

  await page.route(analysisFixtureApi + '/sessions/' + sessionId + '/analytics', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ headers: corsHeaders, json: {
        state: 'ready', reason: null,
        result: {
          sessionId, versions,
          provenance: {
            inputRevision: 'sha256:abc', methodVersion: 'session-summary-v1',
            analysisVersion: 'session-summary-result-v1', observationUnit: 'session', seed: null,
            validation: {
              independentRerun: true, matchingCounts: true, maxAbsoluteError: 0,
              reviewer: 'Automated fixture validation', reviewedAt: '2026-12-10T10:01:05Z',
              publicationRevision: 'pub-1',
            },
          },
          behaviors: ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'],
          metrics: [
            { code: 'monitoredMs', value: 60000, unit: 'ms', denominator: null },
            { code: 'coverage', value: 1, unit: 'ratio', denominator: 60000 },
          ],
          limitations: ['Synthetic fixture session.'],
          behaviorAnalysis: {
            breakdown: [
              { behavior: 'drowsiness', count: 1, durationMs: 3000 },
              { behavior: 'distraction', count: 0, durationMs: 0 },
              { behavior: 'phoneUse', count: 1, durationMs: 2000 },
              { behavior: 'eating', count: null, durationMs: null },
              { behavior: 'drinking', count: 0, durationMs: 0 },
            ],
            distribution: { kind: 'individual', sampleSize: 2, samples: [
              { behavior: 'drowsiness', durationMs: 3000 },
              { behavior: 'phoneUse', durationMs: 2000 },
            ] },
            confidenceDistributions: sampleConfidenceDistributions,
          },
        },
      } }));

  const csvBody = [
    'Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert',
    `${sessionId},2026-12-10T10:00:01.000Z,Normal,0.312,Forward,0.8,OFF`,
    `${sessionId},2026-12-10T10:00:05.000Z,Drowsy,0.175,Down/Side,0.95,ON`,
  ].join('\n') + '\n';

  let exportAuth = '';
  await page.route(analysisFixtureApi + '/sessions/' + sessionId + '/export', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    exportAuth = route.request().headers().authorization ?? '';
    return route.fulfill({
      status: 200,
      headers: {
        ...corsHeaders,
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="rafiq-session-${sessionId}.csv"`,
        'cache-control': 'private, no-store',
      },
      body: csvBody,
    });
  });

  await page.goto(analysisFixtureOrigin! + '/account/detail?session=' + sessionId);
  const main = page.getByRole('main');
  const confidenceRegion = main.getByRole('region', { name: 'Confidence score distributions', exact: true });
  await expect(confidenceRegion).toBeVisible();
  const table = confidenceRegion.getByRole('table', { name: 'Confidence score distribution statistics' });
  await expect(table).toBeVisible();
  await expect(table.getByRole('row', { name: /Normal 4 0\.200 0\.350 0\.500 0\.500 0\.650 0\.800 0 1 1 1 1/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /Drowsy 2 0\.750 0\.800 0\.850 0\.850 0\.900 0\.950 0 0 0 1 1/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /Distracted 0/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /Eating Unavailable/ })).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    main.getByRole('button', { name: 'Download session CSV' }).click(),
  ]);
  expect(exportAuth).toBe('Bearer ' + token);
  expect(download.suggestedFilename()).toBe(`rafiq-session-${sessionId}.csv`);
  const saved = await readFile((await download.path())!, 'utf-8');
  expect(saved).toBe(csvBody);

  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  // 400% zoom at a desktop width keeps desktop media queries, so the layout must reflow intrinsically.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { document.documentElement.style.zoom = '4'; });
  const overflow = await page.evaluate(() => {
    const scrolls = (element: Element | null): boolean => !!element && element !== document.documentElement
      && (['auto', 'scroll'].includes(getComputedStyle(element).overflowX) || scrolls(element.parentElement));
    return {
      fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      // Content inside a keyboard-scrollable region may extend past the viewport; the page itself may not.
      wide: [...document.querySelectorAll('main *')]
        .filter((element) => element.getBoundingClientRect().right > document.documentElement.clientWidth + 1
          && !scrolls(element.parentElement))
        .map((element) => element.tagName + ':' + (element.textContent ?? '').slice(0, 40)),
    };
  });
  expect(overflow.wide).toEqual([]);
  expect(overflow.fits).toBe(true);
});

async function routeOverview(page: Page, resultOverrides: Record<string, unknown> = {}) {
  const sessionId = randomUUID();
  const metrics = {
    sessions: 1, monitoredMs: 900000, usableMs: 900000, coverage: 1, incidents: 1,
    incidentRate: 4, warnings: 1, warningRate: 4, behaviorMs: 3000, behaviorShare: 3000 / 900000, observableSessions: 1,
  };
  await page.route(analysisFixtureApi + '/analysis/personal-overview', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const { scope } = route.request().postDataJSON();
    return route.fulfill({ headers: corsHeaders, json: {
      state: 'ready',
      scope: { ...scope, sessionIds: [], behaviors: ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'] },
      periodFrom: '2026-11-11', periodThrough: '2026-12-10', today: '2026-12-10', grouping: 'day',
      options: [{ sessionId, startedAt: '2026-12-10T10:00:00Z', localDate: '2026-12-10', status: 'ready', versions, inputRevision: 'r1' }],
      counts: { ready: 1, syncing: 0, unavailable: 0 }, invalidSessionIds: [], sourceIds: [sessionId], sourceRevision: 'r1',
      result: {
        kpis: metrics,
        behaviors: ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'].map((b) => ({
          behavior: b, usableMs: b === 'eating' ? 0 : 900000, coverage: b === 'eating' ? 0 : 1,
          eligibleSessions: b === 'eating' ? 0 : 1, detectedSessions: b === 'drowsiness' ? 1 : 0,
          sessionShare: b === 'eating' ? null : b === 'drowsiness' ? 1 : 0,
          count: b === 'eating' ? null : b === 'drowsiness' ? 1 : 0,
          durationMs: b === 'eating' ? null : b === 'drowsiness' ? 3000 : 0,
        })),
        trend: [{ ...metrics, from: '2026-12-10', through: '2026-12-10' }],
        comparison: [],
        overlaps: [],
        bands: [0, 300000, 900000, 1800000, 3600000].map((fromMs, i, all) => ({
          fromMs, throughMs: all[i + 1] ?? null, monitoredMs: i === 0 ? 300000 : 0,
          usableMs: i === 0 ? 300000 : 0, sessions: i === 0 ? 1 : 0, observableSessions: i === 0 ? 1 : 0,
          incidents: i === 0 ? 1 : 0, coverage: i === 0 ? 1 : null, incidentRate: i === 0 ? 12 : null,
        })),
        periodComparison: {
          prior: null, currentVersions: [versions], priorVersions: [],
          findings: ['incidentRate', 'warningRate', 'behaviorShare'].map((metric) => ({
            metric, reason: 'noPriorWindow', absoluteChange: null, relativeChange: null,
          })),
        },
        confidenceDistributions: sampleConfidenceDistributions,
        provenance: { methodVersion: 'personal-overview-v2', inputRevision: 'r1', independentRerun: true, observationUnit: 'session' },
        ...resultOverrides,
      },
    } });
  });
}

test('D09 displays R confidence distributions per behavior category with accessible data table', async ({ page }) => {
  await signInFixture(page, 'd09-confidence');
  await installAnalysisAccount(page);
  await routeOverview(page);

  await page.goto(analysisFixtureOrigin! + '/account/overview');
  const main = page.getByRole('main');
  const region = main.getByRole('region', { name: 'Confidence score distributions', exact: true });
  await expect(region).toBeVisible();
  const table = region.getByRole('table', { name: 'Confidence score distribution statistics' });
  await expect(table.getByRole('row', { name: /Normal 4 0\.200 0\.350 0\.500 0\.500 0\.650 0\.800 0 1 1 1 1/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /Eating Unavailable/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /Distracted 0/ })).toBeVisible();
  // A version 2 result predates time-of-day buckets and says so instead of failing.
  await expect(main.getByRole('heading', { name: 'Time of day' })).toBeVisible();
  await expect(main.getByText('Time-of-day patterns are unavailable for this result.')).toBeVisible();

  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test('D09 shows R time-of-day rates with an exact-value table and distinct unavailable states', async ({ page }) => {
  await signInFixture(page, 'd09-time-of-day');
  await installAnalysisAccount(page);
  await routeOverview(page, {
    timeOfDay: [
      { fromHour: 0, throughHour: 6, monitoredMs: 1800000, usableMs: 1800000, incidents: 2, sessions: 1,
        observableSessions: 1, coverage: 1, incidentRate: 4 },
      { fromHour: 6, throughHour: 12, monitoredMs: 1800000, usableMs: 1800000, incidents: 0, sessions: 1,
        observableSessions: 0, coverage: 1, incidentRate: null },
      { fromHour: 12, throughHour: 18, monitoredMs: 0, usableMs: 0, incidents: 0, sessions: 0,
        observableSessions: 0, coverage: null, incidentRate: null },
      { fromHour: 18, throughHour: 24, monitoredMs: 3000000, usableMs: 1800000, incidents: 2, sessions: 1,
        observableSessions: 1, coverage: 0.6, incidentRate: 2.4 },
    ],
    provenance: { methodVersion: 'personal-overview-v3', inputRevision: 'r1', independentRerun: true, observationUnit: 'session' },
  });

  await page.goto(analysisFixtureOrigin! + '/account/overview');
  const main = page.getByRole('main');
  const section = main.locator('section', { has: page.getByRole('heading', { name: 'Time of day' }) });
  await expect(section.getByRole('list', { name: 'Time-of-day rates' }).getByRole('listitem')).toHaveCount(4);
  await section.getByText('View time-of-day data').click();
  const table = section.getByRole('table', { name: 'Time-of-day exact values' });
  await expect(table.getByRole('row', { name: /^00:00–06:00 4 incidents per monitored hour/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /^06:00–12:00 Unavailable · No usable observations for the selected behaviors/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /^12:00–18:00 Unavailable · No monitored exposure/ })).toBeVisible();
  await expect(table.getByRole('row', { name: /^18:00–24:00 2\.4 incidents per monitored hour.*Low coverage/ })).toBeVisible();
  await expect(section.getByText(/Local clock time in /)).toBeVisible();

  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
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

async function routeLiveRecording(page: Page) {
  const sessions = new Map<string, Record<string, unknown>>();
  const sessionDevices = new Map<string, string>();
  const syncedItems: Array<{ itemId: string; kind: string; schemaVersion: string; endMs: number | null }> = [];
  const finalizations: Array<{ requiredItemIds: string[]; elapsedMs: number }> = [];

  await page.route(analysisFixtureApi + '/**', async (route: Route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/v1/account') {
      return route.fulfill({ headers: corsHeaders, json: { accountId: 'acc-ds', status: 'active', verified: true } });
    }
    if (path === '/api/v1/account/workspace') {
      return route.fulfill({ headers: corsHeaders, json: { destination: 'dashboard', accountId: 'acc-ds', acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/readiness') {
      return route.fulfill({ headers: corsHeaders, json: { destination: 'readiness', accountId: 'acc-ds', acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/session-context') {
      const sid = url.searchParams.get('sessionId') ?? '';
      return route.fulfill({ headers: corsHeaders, json: {
        destination: url.searchParams.get('destination'), accountId: 'acc-ds',
        acceptedVersion: 'controlled-use-1', sessionId: sid,
        deviceId: sessionDevices.get(sid), state: sessions.get(sid)?.state ?? 'active',
      } });
    }
    if (path === '/api/v1/account/preferences') {
      return route.fulfill({ headers: corsHeaders, json: { cameraDeviceId: 'synthetic-integrated-camera', warningAudio: false, warningVisibility: 'default' } });
    }
    if (path === '/api/v1/recording-consent') {
      return route.fulfill({ headers: corsHeaders, json: {
        revision: 'consent-0', settings: { enabled: false, behaviors: [], preSeconds: 3, postSeconds: 3 },
        catalog: { version: 'phase-1-fixture-1', behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction' } },
      } });
    }
    if (path === '/api/v1/device-keys' && route.request().method() === 'PUT') {
      return route.fulfill({ headers: corsHeaders, json: route.request().postDataJSON() });
    }
    if (path === '/api/v1/device-keys/unwrap' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { wrappedKey: string };
      return route.fulfill({ headers: corsHeaders, json: { dataKey: createHash('sha256').update(body.wrappedKey).digest('base64url') } });
    }
    const match = /^\/api\/v1\/sessions\/([0-9a-f-]+)(\/(?:sync|finalization))?$/i.exec(path);
    if (match) {
      const sid = match[1];
      if (route.request().method() === 'PUT' && !match[2]) {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        sessionDevices.set(sid, String(body.deviceId ?? ''));
        const rec = {
          sessionId: sid, startedAt: body.startedAt, endedAt: null,
          state: 'active', analyticsState: 'pending', lastDurableObservationMs: null, versions: body.versions,
        };
        sessions.set(sid, rec);
        return route.fulfill({ status: 201, headers: corsHeaders, json: rec });
      }
      if (route.request().method() === 'PUT' && match[2] === '/sync') {
        const body = route.request().postDataJSON() as { items: Array<{ itemId: string; kind: string; schemaVersion: string; endMs: number | null }> };
        syncedItems.push(...body.items);
        return route.fulfill({ headers: corsHeaders, json: {
          sessionId: sid,
          receipts: body.items.map((item) => ({
            itemId: item.itemId, status: 'committed', detail: null, durableAt: new Date().toISOString(),
          })),
        } });
      }
      if (route.request().method() === 'PUT' && match[2] === '/finalization') {
        const body = route.request().postDataJSON() as { endedAt: string; requiredItemIds: string[]; elapsedMs: number };
        finalizations.push(body);
        const rec = { ...sessions.get(sid), state: 'ended', endedAt: body.endedAt, finalizationKind: 'normal' };
        sessions.set(sid, rec);
        return route.fulfill({ headers: corsHeaders, json: rec });
      }
      if (route.request().method() === 'GET' && !match[2]) {
        return route.fulfill({ headers: corsHeaders, json: sessions.get(sid) });
      }
    }
    return route.fulfill({ status: 200, headers: corsHeaders, json: {} });
  });

  return { syncedItems, finalizations };
}

async function recordDrowsySession(page: Page, beforeEnd: () => Promise<void> = async () => {}) {
  const main = page.getByRole('main');
  await page.goto(analysisFixtureOrigin! + '/account/readiness');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false');
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);

  const telemetry = main.locator('.live-telemetry');
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Normal', { timeout: 6_000 });
  await main.getByRole('button', { name: 'Synthetic drowsiness', exact: true }).click();
  await expect(telemetry).toHaveAttribute('data-driver-state', 'Drowsy', { timeout: 6_000 });
  await beforeEnd();

  await main.getByRole('button', { name: 'End session' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
  await expect(page).toHaveURL(/\/account\/summary\?session=/, { timeout: 10_000 });
}

// Record each local item's plaintext as the app encrypts it, so the test reads the exact stored bounds.
async function capturePlaintextItems(page: Page) {
  const captured: unknown[] = [];
  await page.exposeFunction('__rafiqRecordPlaintext', (text: string) => { captured.push(JSON.parse(text)); });
  await page.addInitScript(() => {
    const record = (window as unknown as { __rafiqRecordPlaintext: (text: string) => void }).__rafiqRecordPlaintext;
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = (algorithm, key, data) => {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const text = new TextDecoder().decode(bytes);
      if (text.startsWith('{')) void record(text);
      return encrypt(algorithm, key, data);
    };
  });
  return captured;
}

test('D03 enqueues encrypted datasetRecord items to IndexedDB and syncs them before finalization', async ({ page }) => {
  await signInFixture(page, 'd03-dataset-sync');
  await installSyntheticCamera(page);
  const { syncedItems, finalizations } = await routeLiveRecording(page);
  await recordDrowsySession(page);

  const datasetSynced = syncedItems.filter((item) => item.kind === 'datasetRecord');
  expect(datasetSynced.length).toBeGreaterThanOrEqual(2);
  expect(finalizations).toHaveLength(1);
  for (const row of datasetSynced) {
    expect(row.schemaVersion).toBe('local-item-1');
    expect(finalizations[0].requiredItemIds).toContain(row.itemId);
  }
});

test('D03 live observation intervals tile the whole session from zero to the finalized elapsed time', async ({ page }) => {
  await signInFixture(page, 'd03-interval-tiling');
  await installSyntheticCamera(page);
  const items = await capturePlaintextItems(page);
  const { syncedItems, finalizations } = await routeLiveRecording(page);
  const intervalCount = () => (items as Array<{ kind: string }>).filter((item) => item.kind === 'observationInterval').length;
  // Run past at least two interval boundaries so contiguity between intervals is exercised.
  await recordDrowsySession(page, () => expect.poll(intervalCount, { timeout: 10_000 }).toBeGreaterThanOrEqual(2));

  expect(finalizations).toHaveLength(1);
  const { elapsedMs, requiredItemIds } = finalizations[0];
  const intervals = (items as Array<{ itemId: string; kind: string; startMs: number; endMs: number }>)
    .filter((item) => item.kind === 'observationInterval' && requiredItemIds.includes(item.itemId))
    .sort((left, right) => left.startMs - right.startMs);
  expect(intervals.length).toBeGreaterThanOrEqual(2);
  expect(syncedItems.filter((item) => item.kind === 'observationInterval')).toHaveLength(intervals.length);
  // The server analysis requires one contiguous timeline: [0, elapsedMs] with no gaps or overlaps.
  expect(intervals[0].startMs).toBe(0);
  intervals.slice(1).forEach((interval, index) => expect(interval.startMs).toBe(intervals[index].endMs));
  expect(intervals.at(-1)!.endMs).toBe(elapsedMs);
});

test('WhatIfMeasurementRecorder aligns 250 ms score batches to usable observationIntervals', () => {
  const recorder = new WhatIfMeasurementRecorder();
  const base = {
    sessionId: randomUUID(),
    versions: { catalog: 'rafiq-phase2-catalog-1', model: 'a'.repeat(64), policy: 'rafiq-phase2-policy-1' },
  };
  const cues = (drowsinessScore: number, distractionScore: number) => ({
    feedUsable: true,
    availability: { drowsiness: true, distraction: true, phoneUse: false, eating: false, drinking: false },
    positive: { drowsiness: drowsinessScore >= 0.65, distraction: distractionScore >= 0.65 },
    confidence: Math.max(drowsinessScore, distractionScore),
    scoresByBehavior: { drowsiness: drowsinessScore, distraction: distractionScore },
  });

  // Produce > 40 samples (10.5 seconds = 42 ticks) with an observationLoss gap in the middle.
  recorder.observeFrame(100, cues(0.15, 0.1));
  recorder.observeFrame(600, cues(0.72, 0.2));
  const first = recorder.commitInterval(base, 0, 10_500, 'usable', ['drowsiness', 'distraction']);
  expect(first).toHaveLength(2);
  expect(first[0].seriesVersion).toBe(LOCAL_LIVE_WHAT_IF_SERIES);
  expect(first[0].samples).toHaveLength(LOCAL_LIVE_WHAT_IF_BATCH_SIZE);
  expect(first[1].samples).toHaveLength(LOCAL_LIVE_WHAT_IF_BATCH_SIZE);

  // Gap interval emits nothing and advances past observationLoss.
  expect(recorder.commitInterval(base, 10_500, 11_100, 'observationLoss', [])).toEqual([]);
  recorder.observeFrame(11_200, cues(0.81, 0.35));
  const postGap = recorder.commitInterval(base, 11_100, 11_800, 'usable', ['drowsiness']);
  expect(postGap).toEqual([]);

  const flushed = recorder.flush(base);
  const all = [...first, ...postGap, ...flushed];
  const byCode = new Map<string, number[]>();
  for (const item of all) {
    let previous = -1;
    for (const sample of item.samples) {
      expect(sample.atMs % LOCAL_LIVE_WHAT_IF_CADENCE_MS).toBe(0);
      expect(sample.atMs).toBeGreaterThan(previous);
      expect(sample.unit).toBe('score');
      expect(sample.value).toBeGreaterThanOrEqual(0);
      expect(sample.value).toBeLessThanOrEqual(1);
      previous = sample.atMs;
      const list = byCode.get(sample.code) ?? [];
      list.push(sample.atMs);
      byCode.set(sample.code, list);
    }
  }
  const expectedDrowsy = [
    ...Array.from({ length: 42 }, (_, idx) => idx * 250),
    11_250, 11_500, 11_750,
  ];
  const expectedDistraction = Array.from({ length: 42 }, (_, idx) => idx * 250);
  expect(byCode.get('drowsinessScore')).toEqual(expectedDrowsy);
  expect(byCode.get('distractionScore')).toEqual(expectedDistraction);
});
