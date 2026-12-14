import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { webmFrame, webmHeader } from '../app/account/clip-webm';
import {
  analysisFixtureApi as api, analysisFixtureOrigin as origin, corsHeaders, installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

const accountId = 'pen-review';
const versions = { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' };
const day = 86_400_000;
const lime = 'rgb(171, 255, 132)';

test.use({ timezoneId: 'Africa/Cairo', locale: 'en-GB' });

test.beforeEach(async ({ page }) => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, accountId);
  await installAnalysisAccount(page, { accountId });
});

async function shot(page: Page, info: TestInfo, name: string, width = 1440) {
  await page.setViewportSize({ width, height: 1000 });
  await page.screenshot({ path: info.outputPath(name + '-' + width + '.png'), fullPage: true, animations: 'disabled' });
}

async function runningAnimations(page: Page) {
  return page.evaluate(() => document.getAnimations().filter((animation) => animation.playState === 'running').length);
}

// ---------------------------------------------------------------- D09

// The approved D09 fixture: 4 sessions, 120 monitored and 112 usable minutes, 6 incidents, 4 warnings.
const sessions = [[7, 20, 19, 0, 0, 0], [8, 30, 28, 1, 1, 1], [19, 30, 28, 2, 2, 1], [20, 40, 37, 3, 3, 2]]
  .map(([date, monitored, usable, incidents, detected, warnings]) => {
    const localDate = '2026-11-' + String(date).padStart(2, '0');
    const hours = monitored / 60;
    return {
      localDate,
      option: { sessionId: '3b923560-1234-4234-8234-0000000000' + String(date).padStart(2, '0'), startedAt: localDate + 'T08:10:00Z',
        localDate, status: 'ready', versions, inputRevision: 'source-' + date },
      kpis: { sessions: 1, monitoredMs: monitored * 60_000, usableMs: usable * 60_000, coverage: usable / monitored, incidents,
        incidentRate: incidents / hours, warnings, warningRate: warnings / hours, behaviorMs: detected * 60_000,
        behaviorShare: detected / monitored, observableSessions: 1 },
    };
  });
const noExposure = { sessions: 0, monitoredMs: 0, usableMs: 0, coverage: null, incidents: null, incidentRate: null, warnings: null,
  warningRate: null, behaviorMs: null, behaviorShare: null, observableSessions: 0 };
const pooled = { sessions: 4, monitoredMs: 7_200_000, usableMs: 6_720_000, coverage: 112 / 120, incidents: 6, incidentRate: 3, warnings: 4,
  warningRate: 2, behaviorMs: 360_000, behaviorShare: 0.05, observableSessions: 4 };

function behaviorRow(behavior: string, count: number | null, minutes: number, detectedSessions: number) {
  const eligible = count === null ? 0 : 4;
  return { behavior, usableMs: eligible ? 6_720_000 : 0, coverage: eligible ? 112 / 120 : 0, eligibleSessions: eligible, detectedSessions,
    sessionShare: eligible ? detectedSessions / eligible : null, count, durationMs: count === null ? null : minutes * 60_000 };
}

function overviewBody(scope: Record<string, unknown> & { range: { kind: string }; sessionIds?: string[]; behaviors?: string[] }, state = 'ready') {
  const behaviors = scope.behaviors?.length ? scope.behaviors : ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'];
  const rows = [behaviorRow('drowsiness', 3, 3, 2), behaviorRow('distraction', 0, 0, 0), behaviorRow('phoneUse', 4, 4, 3),
    behaviorRow('eating', 0, 0, 0), behaviorRow('drinking', null, 0, 0)].filter((row) => behaviors.includes(row.behavior));
  const base = {
    scope: { ...scope, behaviors, sessionIds: scope.sessionIds ?? [] }, periodFrom: '2026-10-27', periodThrough: '2026-11-25', today: '2026-11-25',
    grouping: 'day', counts: state === 'empty' ? { ready: 0, syncing: 2, unavailable: 1 } : { ready: 4, syncing: 0, unavailable: 0 },
    options: sessions.map((session) => session.option), invalidSessionIds: [],
    sourceIds: state === 'empty' ? [] : sessions.map((session) => session.option.sessionId), sourceRevision: 'r1',
  };
  if (state !== 'ready') return { ...base, state };
  return { ...base, state, result: {
    kpis: pooled,
    trend: Array.from({ length: 30 }, (_, index) => {
      const date = new Date(Date.parse('2026-10-27') + index * day).toISOString().slice(0, 10);
      return { ...(sessions.find((session) => session.localDate === date)?.kpis ?? noExposure), from: date, through: date };
    }),
    behaviors: rows,
    overlaps: behaviors.flatMap((left, index) => behaviors.slice(index + 1).map((right) => {
      const observable = left !== 'drinking' && right !== 'drinking';
      return { left, right, jointSessions: observable ? 4 : 0, incidents: observable ? Number(left === 'drowsiness' && right === 'phoneUse') : null };
    })),
    bands: [[0, 20, 1, 4], [300_000, 40, 2, 4], [900_000, 50, 2, 4], [1_800_000, 10, 1, 1], [3_600_000, 0, 0, 0]].map(
      ([fromMs, minutes, incidents, count], index, all) => ({ fromMs, throughMs: all[index + 1]?.[0] ?? null, monitoredMs: minutes * 60_000,
        usableMs: minutes * 57_000, sessions: count, observableSessions: count, incidents, coverage: minutes ? 0.95 : null,
        incidentRate: minutes ? incidents * 60 / minutes : null })),
    periodComparison: { prior: { from: '2026-09-27', through: '2026-10-26', kpis: noExposure }, currentVersions: [versions], priorVersions: [],
      findings: ['incidentRate', 'warningRate', 'behaviorShare'].map((metric) => ({
        metric, reason: 'priorNoSessions', absoluteChange: null, relativeChange: null })) },
    comparison: sessions.filter((session) => scope.sessionIds?.includes(session.option.sessionId)).map(({ option, kpis }) => ({
      sessionId: option.sessionId, kpis, behaviors: rows.map((row) => ({ ...row, eligibleSessions: row.count === null ? 0 : 1,
        detectedSessions: row.detectedSessions ? 1 : 0, sessionShare: row.count === null ? null : row.detectedSessions ? 1 : 0 })) })),
    provenance: { methodVersion: 'personal-overview-v2', inputRevision: 'r1', independentRerun: true, observationUnit: 'session' },
  } };
}

test('D09 matches the Pen overview, keeps prior values through a scoped refresh and reflows', async ({ page }, info) => {
  test.setTimeout(60_000);
  let state = 'ready';
  let hold: PromiseWithResolvers<void> | undefined;
  await page.route(api + '/analysis/personal-overview', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const { scope } = route.request().postDataJSON();
    await hold?.promise;
    if (state === 'failed') return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'temporarily_unavailable' } });
    return route.fulfill({ headers: corsHeaders, json: overviewBody(scope, state) }).catch(() => {});
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  hold = Promise.withResolvers<void>();
  await page.goto(origin + '/account/overview');
  await expect(page.getByRole('heading', { name: 'Loading overview' })).toBeVisible();
  await shot(page, info, 'D09-uEfxP-loading');
  hold.resolve();
  hold = undefined;

  // Tickers count up to the authoritative figure and expose only that figure to assistive technology.
  const metrics = page.getByRole('region', { name: 'Overview metrics' });
  await expect(metrics.getByRole('heading')).toHaveText(
    ['Completed sessions', 'Incidents', 'Time with detected behavior', 'Observation coverage', 'Warnings']);
  await expect(metrics.locator('strong').nth(3)).toContainText('93.3%');
  await expect(metrics.locator('[data-spotlight=true]')).toHaveCount(5);
  await expect(metrics.getByText('6,720,000 usable ms / 7,200,000 monitored ms')).toBeVisible();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(metrics.locator('strong')).toHaveText(['4', '6', '6 min', '93.3%', '4']);
  await expect(metrics.locator('[data-spotlight=true]')).toHaveCount(0);
  await expect(page.getByText('27 Oct – 25 Nov 2026 · Africa/Cairo')).toBeVisible();

  // Period and measure tabs keep radio semantics under the Pen selected surface.
  const period = page.getByRole('group', { name: 'Date range' });
  await period.getByRole('radio', { name: 'Last 30 days' }).focus();
  await expect(period.locator('label').filter({ hasText: 'Last 30 days' })).toHaveCSS('color', lime);
  await page.keyboard.press('ArrowRight');
  await expect(period.getByRole('radio', { name: 'Last 7 days' })).toBeChecked();
  await expect(period.getByRole('radio', { name: 'Last 7 days' })).toBeFocused();

  // A scoped refresh labels the previous figures, shows the compact arc and leaves focus on Apply.
  const beforeRefresh = await metrics.innerText();
  hold = Promise.withResolvers<void>();
  const applyFilters = page.getByRole('button', { name: 'Apply', exact: true });
  await applyFilters.press('Enter');
  const updating = page.getByRole('status').filter({ hasText: 'Updating overview' });
  await expect(updating).toContainText('Requested: Last 7 days · 19 Nov – 25 Nov 2026 · Africa/Cairo');
  await expect(updating.locator('circle')).toHaveCSS('stroke', 'rgb(0, 186, 226)');
  await expect(updating.locator('circle')).toHaveCSS('animation-name', 'none');
  await expect(page.getByRole('region', { name: 'Applied scope' })).toContainText('Previous result');
  expect(await metrics.innerText()).toBe(beforeRefresh);
  await expect(applyFilters).toBeFocused();
  await shot(page, info, 'D09-SVx5x-updating');
  hold.resolve();
  hold = undefined;
  await expect(updating).toHaveCount(0);
  await expect(applyFilters).toBeFocused();

  // Draft range validation, then four compared sessions.
  await period.getByRole('radio', { name: 'Custom range' }).press('Space');
  await page.getByLabel('From', { exact: true }).fill('2026-11-12');
  await page.getByLabel('Through', { exact: true }).fill('2026-11-07');
  await applyFilters.click();
  await expect(page.getByText('Through must be on or after From.')).toBeVisible();
  await shot(page, info, 'D09-SVx5x-range');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  const picker = page.getByRole('group', { name: 'Sessions', exact: true });
  await picker.locator('summary').click();
  for (const box of await picker.getByRole('checkbox').all()) await box.check();
  await expect(picker.getByText('Sessions (4)')).toBeVisible();
  await applyFilters.click();
  const comparison = page.getByRole('table', { name: 'Selected session metrics' });
  await expect(comparison.getByRole('link', { name: 'Open session detail' })).toHaveCount(4);
  await picker.locator('summary').click();

  // Plotted zero, gaps and the withheld comparison stay distinct and carry text.
  await expect(page.getByText('7 Nov recorded zero. Gaps indicate days without monitored exposure')).toBeVisible();
  const plotPoint = page.getByRole('button', { name: /^2026-11-20 · 4\.5 incidents/ });
  await plotPoint.focus();
  await expect(page.getByText('20 Nov · 4.5 incidents per monitored hour')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByText('19 Nov · 4 incidents per monitored hour')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByText('19 Nov · 4 incidents per monitored hour · Pinned')).toBeVisible();
  const findings = page.getByRole('region', { name: 'Findings' });
  await expect(findings.getByRole('note')).toContainText('Every period comparison is withheld');
  await expect(findings.getByRole('heading', { name: 'Phone use recurred' })).toBeVisible();
  await page.getByText('View trend data', { exact: true }).click();
  await expect(page.getByRole('table', { name: 'Trend exact values' }).getByRole('row')).toHaveCount(31);
  await shot(page, info, 'D09-D9wHnk-data');
  await page.getByText('View trend data', { exact: true }).click();
  expect(await runningAnimations(page)).toBe(0);
  await expectPenLayout(page, page.locator('.driver-layout-overview'), info);
  await shot(page, info, 'D09-Ll52j', 320);

  // Narrow comparison steps through two sessions at a time and keeps every column available.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText('Session comparison · columns 1–2 of 4')).toBeVisible();
  await page.getByRole('button', { name: 'Next two sessions' }).click();
  await expect(page.getByText('Session comparison · columns 3–4 of 4')).toBeVisible();
  const table = page.getByRole('region', { name: 'Comparison table' });
  expect(await table.evaluate((region) => {
    const label = region.querySelector('thead th')!.getBoundingClientRect();
    const bounds = region.getBoundingClientRect();
    return [...region.querySelectorAll('thead th + th')].map((header) => {
      const box = header.getBoundingClientRect();
      return box.left >= label.right - 1 && box.right <= bounds.right + 1;
    });
  })).toEqual([false, false, true, true]);
  await table.evaluate((region) => region.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: info.outputPath('D09-dps7J-390.png') });
  await page.getByRole('button', { name: 'Previous two sessions' }).click();
  await expect(page.getByText('Session comparison · columns 1–2 of 4')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Start session' })).toHaveCount(0);
  await page.getByText('Menu', { exact: true }).click();
  await expect(page.getByRole('link', { name: 'Start session' })).toBeVisible();

  // Empty, failed and recovered states.
  await page.setViewportSize({ width: 1440, height: 1000 });
  state = 'empty';
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Waiting for analytics' })).toBeVisible();
  await expect(page.getByText('0 ready sessions · 2 syncing · 1 unavailable')).toBeVisible();
  await shot(page, info, 'D09-uEfxP-waiting');
  state = 'failed';
  await applyFilters.click();
  await expect(page.getByRole('heading', { name: 'Overview could not update' })).toBeVisible();
  await shot(page, info, 'D09-uEfxP-failed');
  state = 'ready';
  hold = Promise.withResolvers<void>();
  await page.getByRole('button', { name: 'Retry overview' }).click();
  await expect(page.getByRole('heading', { name: 'Loading overview' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Waiting for analytics' })).toHaveCount(0);
  hold.resolve();
  await expect(metrics).toBeVisible();
});

// ---------------------------------------------------------------- D10 and D11

function clipRecord(minute: number, overrides: Record<string, unknown> = {}) {
  const capturedAt = new Date(Date.now() - 7_200_000 - minute * 60_000);
  return {
    clipId: randomUUID(), sessionId: randomUUID(), incidentId: randomUUID(), capturedAt: capturedAt.toISOString(),
    incidentStartedAt: new Date(+capturedAt - 2000).toISOString(), incidentEndedAt: null,
    sessionStartedAt: new Date(+capturedAt - 600_000).toISOString(), expiresAt: new Date(+capturedAt + 7 * day).toISOString(),
    durationMs: 12_000, byteLength: 1000, truncated: false, state: 'available', unavailableReason: null, behaviors: ['phoneUse'], ...overrides,
  };
}

/** Writes this device's encrypted queue entry. D10 reads its state and never decrypts it. */
async function queueLocalClip(page: Page, clip: Record<string, unknown>) {
  await page.evaluate(async ({ clip, ownerId }) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('rafiq-clip-store', 1);
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore('clips', { keyPath: 'clipId' });
        store.createIndex('ownerSession', ['ownerId', 'sessionId']);
        store.createIndex('ownerId', 'ownerId');
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const transaction = database.transaction('clips', 'readwrite');
    transaction.objectStore('clips').put({ ...clip, ownerId, deviceId: 'device', consentRevision: 'consent', ciphertext: 'c3ludGhldGlj', iv: 'aXY',
      state: 'queued', unavailableReason: null });
    await new Promise<void>((resolve) => { transaction.oncomplete = () => resolve(); });
    database.close();
  }, { clip, ownerId: accountId });
}

async function installClips(page: Page) {
  const service = {
    items: [
      clipRecord(1, { behaviors: ['phoneUse', 'drowsiness'] }), clipRecord(5, { truncated: true, durationMs: 6000 }),
      clipRecord(12, { state: 'pending' }), clipRecord(27, { state: 'unavailable', unavailableReason: 'storageLimit' }),
    ],
    older: [clipRecord(90)],
    mode: 'ok' as 'ok' | 'fail' | 'failOlder' | 'none',
    hasClipHistory: true,
    hold: undefined as PromiseWithResolvers<void> | undefined,
    deletion: 'ok' as 'ok' | 'lost' | 'unknown',
    deletes: 0,
    video: 'ok' as 'ok' | 'hold' | 'fail',
    bytes: Buffer.alloc(0),
    playback: 200,
  };
  await page.route(api + '/sessions**', (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route)
    : route.fulfill({ headers: corsHeaders, json: { items: [], nextCursor: null } }));
  await page.route((url) => url.href.startsWith(api + '/clips'), async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    const { pathname, searchParams } = new URL(request.url());
    const json = (body: object, status = 200) => route.fulfill({ status, headers: corsHeaders, json: body }).catch(() => {});
    const unavailable = () => json({ code: 'temporarily_unavailable' }, 503);
    if (pathname === '/api/v1/clips') {
      await service.hold?.promise;
      const older = searchParams.has('cursor');
      if (service.mode === 'fail' || (service.mode === 'failOlder' && older)) return unavailable();
      const matching = (older ? service.older : service.items).filter((clip) =>
        !searchParams.has('behavior') || (clip.behaviors as string[]).includes(searchParams.get('behavior')!));
      return json({ items: service.mode === 'none' ? [] : matching, hasClipHistory: service.hasClipHistory,
        nextCursor: older || service.mode === 'none' ? null : 'older' });
    }
    const clipId = pathname.split('/')[4];
    const clip = service.items.find((item) => item.clipId === clipId);
    if (pathname.endsWith('/deletion')) return service.deletion === 'unknown' ? unavailable() : json({ state: clip ? 'available' : 'deleted' });
    if (request.method() === 'DELETE') {
      service.deletes += 1;
      if (service.deletion !== 'ok') return route.abort('failed');
      service.items = service.items.filter((item) => item !== clip);
      return route.fulfill({ status: 204, headers: corsHeaders });
    }
    if (!clip || service.playback !== 200) return json({ code: 'resource_unavailable' }, 404);
    if (pathname.endsWith('/playback')) return json(clip);
    if (service.video === 'hold') return;
    if (service.video === 'fail') return unavailable();
    return route.fulfill({ body: service.bytes, contentType: 'video/webm',
      headers: { ...corsHeaders, 'Content-Length': String(service.bytes.length) } });
  });
  return service;
}

test('D10 matches mixed evidence, combined filters, recovery and paging states', async ({ page }, info) => {
  test.setTimeout(60_000);
  const service = await installClips(page);
  const [, , pending] = service.items;
  await page.setViewportSize({ width: 1440, height: 1000 });
  service.hold = Promise.withResolvers<void>();
  await page.goto(origin + '/account/clips');
  await expect(page.getByText('Loading clips', { exact: true })).toBeVisible();
  await shot(page, info, 'D10-GDz10');
  await queueLocalClip(page, pending);
  const localOnly = clipRecord(3, { behaviors: ['phoneUse'] });
  await queueLocalClip(page, { ...localOnly, capturedAt: new Date(Date.now() - 3_600_000).toISOString() });
  await page.reload();
  service.hold.resolve();
  service.hold = undefined;

  const results = page.getByRole('region', { name: 'Clip results' });
  const list = results.getByRole('list', { name: 'Clips' });
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await expect(list.locator('[data-spotlight=true]')).toHaveCount(5);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(list.locator('[data-spotlight=true]')).toHaveCount(0);
  await expect(list.locator('[data-clip-state]')).toHaveText([
    /^QueuedQueue expires .*On this device$/, /^AvailableExpires .*0:12$/, /^Available first segmentExpires .*0:06$/,
    /^QueuedQueue expires .*On this device$/, /^UnavailableStorage limit reachedIncident retained$/,
  ]);
  await expect(list.getByRole('link', { name: 'Open clip' })).toHaveCount(2);
  await expect(page.getByText(/Newest captures first · Africa\/Cairo \(UTC\+0[23]:00\)/)).toBeVisible();
  expect(await runningAnimations(page)).toBe(0);
  await expectPenLayout(page, page.locator('.driver-layout-clips'), info);
  await shot(page, info, 'D10-Q1soA', 320);
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Combined filters label the earlier scope while they settle.
  await page.getByLabel('Behavior').focus();
  await page.keyboard.press('Space');
  await page.screenshot({ path: info.outputPath('D10-qXmpn-1440.png') });
  await page.keyboard.press('Escape');
  await page.getByLabel('Behavior').selectOption('drowsiness');
  service.hold = Promise.withResolvers<void>();
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Updating clips…').last()).toBeVisible();
  await expect(page.getByText('Previous results · All clips')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open clip' })).toHaveCount(0);
  await shot(page, info, 'D10-LUU7Y');
  service.hold.resolve();
  service.hold = undefined;
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByText('Applied filters · Drowsiness')).toBeVisible();
  await page.getByLabel('Behavior').selectOption('eating');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(results.getByRole('heading', { name: 'No clips match these filters.' })).toBeVisible();
  await shot(page, info, 'D10-Ykamj');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await expect(results.getByRole('heading', { name: 'Clip results' })).toBeFocused();

  // A failed older page keeps the current results.
  service.mode = 'failOlder';
  await page.getByRole('button', { name: 'Older clips, next page' }).click();
  await expect(page.getByText('That page could not load. Your current results are still here.')).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await shot(page, info, 'D10-n8Owg');
  service.mode = 'ok';
  await page.getByRole('button', { name: 'Retry older clips' }).click();
  await expect(page.getByText('Page 2', { exact: true })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Newer clips, previous page' }).click();
  await expect(page.getByText('Page 1', { exact: true })).toBeVisible();

  // Offline keeps only the queue verified on this device.
  await page.context().setOffline(true);
  await page.getByLabel('Behavior').selectOption('phoneUse');
  service.mode = 'fail';
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(results.getByRole('heading', { name: 'Hosted clips unavailable offline' })).toBeVisible();
  await expect(list.locator('[data-clip-state=queued]')).toHaveCount(2);
  await shot(page, info, 'D10-kagf5');
  await page.context().setOffline(false);
  await results.getByRole('button', { name: 'Retry' }).click();
  await expect(results.getByRole('heading', { name: 'Clips could not load' })).toBeVisible();
  await shot(page, info, 'D10-DahzR');

  await page.evaluate(() => indexedDB.deleteDatabase('rafiq-clip-store'));
  service.mode = 'none';
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(results.getByRole('heading', { name: 'No clips available.' })).toBeVisible();
  await expect(results.getByRole('link', { name: 'Sessions' })).toBeVisible();
  await shot(page, info, 'D10-I5PZT');
  service.hasClipHistory = false;
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(results.getByRole('heading', { name: 'No clips yet.' })).toBeVisible();
  await expect(results.getByRole('link', { name: 'Monitoring settings' })).toBeVisible();
  await shot(page, info, 'D10-FAltN');
});

test('D10 deletes from a keyboard menu, reconciles outcomes and retains the incident at expiry', async ({ page }, info) => {
  test.setTimeout(60_000);
  const service = await installClips(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/clips');
  const list = page.getByRole('list', { name: 'Clips' });
  const actions = list.getByRole('button', { name: /^Actions for Phone use \+ Drowsiness at / });
  const menu = page.getByRole('menu');
  await actions.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'View incident' })).toBeFocused();
  await shot(page, info, 'D10-Kt03l');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(actions).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('alertdialog', { name: 'Delete clip?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog).toContainText('Phone use + Drowsiness');
  await expect(dialog).toContainText('The session and its incident details stay available.');
  await page.screenshot({ path: info.outputPath('D10-rDLNQ-1440.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(actions).toBeFocused();
  expect(service.deletes).toBe(0);

  async function openConfirmation() {
    await actions.click();
    await menu.getByRole('menuitem', { name: 'Delete clip' }).click();
  }
  // The service still holds the clip after a lost response, so retrying is offered.
  service.deletion = 'lost';
  await openConfirmation();
  await dialog.getByRole('button', { name: 'Delete clip' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('The clip could not be deleted. You can try again.');
  await expect(dialog.getByRole('button', { name: 'Retry deletion' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('D10-XJCe0-1440.png') });
  // An unreadable outcome asks for a check before another attempt.
  service.deletion = 'unknown';
  await dialog.getByRole('button', { name: 'Retry deletion' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Deletion status is unknown. Check before trying again.');
  await expect(dialog.getByRole('button', { name: 'Retry deletion' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('D10-lpc2h-1440.png') });
  service.deletion = 'lost';
  await dialog.getByRole('button', { name: 'Check status' }).click();
  service.deletion = 'ok';
  await dialog.getByRole('button', { name: 'Retry deletion' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Clip deleted', { exact: true })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await expect(list.getByRole('link', { name: 'Open clip' })).toBeFocused();
  await expect(list.locator('[data-clip-row]').first()).toHaveCSS('background-color', 'rgb(32, 36, 30)');
  await expect(list.locator('[data-clip-row]').first()).toHaveCSS('animation-name', 'none');
  await shot(page, info, 'D10-cxdRV');

  // Access ends at expiry while the row keeps its independent incident.
  service.items = [clipRecord(1, { expiresAt: new Date(Date.now() + 3000).toISOString() })];
  await page.reload();
  await page.getByRole('link', { name: 'Open clip' }).focus();
  await expect(list.locator('[data-clip-state=expired]')).toContainText('Incident retained', { timeout: 8000 });
  await expect(page.getByRole('link', { name: 'Open clip' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'View incident', exact: true })).toBeVisible();
  await shot(page, info, 'D10-frZw6');
  await list.getByRole('button', { name: /^Actions for / }).click();
  await expect(menu.getByRole('menuitem')).toHaveText(['View incident']);
});

test('D11 matches the replay chrome, keyboard seeking, buffering, retry and withdrawn authority', async ({ page }, info) => {
  test.setTimeout(90_000);
  const service = await installClips(page);
  const clip = service.items[0];
  await page.goto(origin + '/healthz');
  const frames = await page.evaluate(async () => {
    const output: number[][] = [];
    const encoder = new VideoEncoder({ error(error) { throw error; }, output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      output.push([...bytes]);
    } });
    encoder.configure({ codec: 'vp8', width: 64, height: 36, framerate: 8 });
    const canvas = new OffscreenCanvas(64, 36);
    const context = canvas.getContext('2d')!;
    for (let index = 0; index < 96; index++) {
      context.fillStyle = index % 16 < 8 ? '#41463e' : '#5b6156';
      context.fillRect(0, 0, 64, 36);
      const frame = new VideoFrame(canvas, { timestamp: index * 125_000, duration: 125_000 });
      encoder.encode(frame, { keyFrame: true });
      frame.close();
    }
    await encoder.flush();
    encoder.close();
    return output;
  });
  service.bytes = Buffer.concat([...webmHeader(64, 36, 12_000), ...frames.map((frame, index) => webmFrame(index * 125, Uint8Array.from(frame)))]);
  clip.byteLength = service.bytes.length;
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(origin + '/account/replay?clip=' + clip.clipId);

  const controls = page.getByRole('group', { name: 'Playback controls' });
  const transport = controls.getByRole('button').first();
  const slider = page.getByRole('slider', { name: 'Playback position' });
  const video = page.locator('video');
  const time = () => video.evaluate((element: HTMLVideoElement) => element.currentTime);
  const evidence = page.getByRole('region', { name: 'Clip evidence' });
  await expect(page.getByRole('heading', { level: 1, name: 'Clip replay' })).toBeVisible();
  await expect(evidence.getByRole('heading', { name: 'Phone use and drowsiness' })).toBeVisible();
  await expect(evidence).toContainText('0:12 recorded');
  // The hidden narrow menu must not take the sliding pill away from the visible destination.
  await expect(page.getByRole('navigation', { name: 'Driver workspace' }).locator('a[aria-current=page] > span').first()).toHaveCSS('opacity', '1');
  await expect(transport).toHaveText('Play');
  await expect(transport).toHaveCSS('background-color', 'rgb(255, 252, 225)');
  await expect(controls.getByRole('button', { name: 'Back 5 seconds' })).toBeDisabled();
  await expect(slider).toBeDisabled();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectPenLayout(page, page.locator('.driver-layout-clips'), info);
  await shot(page, info, 'D11-vbpqG', 320);
  await shot(page, info, 'D11-BzKmp', 720);
  await page.setViewportSize({ width: 1440, height: 1000 });

  // The face scanner covers the viewport while the first request is open, and Cancel ends it in place.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  service.video = 'hold';
  const scanner = page.locator('.clip-viewport [aria-label="Loading video…"]');
  await transport.press('Enter');
  await expect(page.getByRole('status')).toHaveText('Loading video…');
  await expect(scanner.locator('svg')).toBeVisible();
  await expect(transport).toHaveText('Cancel');
  await expect(transport).toBeFocused();
  await shot(page, info, 'D11-psP2Y');
  await transport.press('Enter');
  await expect(scanner).toHaveCount(0);
  await expect(transport).toHaveText('Play');
  await expect(transport).toBeFocused();

  // An eligible failure keeps its context and retries after revalidation.
  service.video = 'fail';
  await transport.press('Enter');
  await expect(page.getByText('Video could not load')).toBeVisible();
  await expect(page.getByRole('status')).toHaveText('Playback could not load. Try again when connected.');
  await expect(evidence).toBeVisible();
  await expect(controls).toHaveCount(0);
  await shot(page, info, 'D11-TwjLG');
  service.video = 'ok';
  await page.getByRole('button', { name: 'Retry playback' }).press('Enter');
  await expect(transport).toHaveText('Pause', { timeout: 15_000 });
  await expect(transport).toBeFocused();
  await shot(page, info, 'D11-UXtHV');

  // Buffering holds the last frame and the same controls. Reduced motion shows the static scanner.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await video.evaluate((element) => element.dispatchEvent(new Event('waiting')));
  await expect(page.getByRole('status')).toHaveText('Buffering…');
  const buffering = page.locator('.clip-viewport [aria-label="Buffering…"]');
  await expect(buffering).toHaveCSS('background-image', /scanner-still\.png/);
  await expect(buffering.locator('svg')).toHaveCount(0);
  await expect(controls).toBeVisible();
  await shot(page, info, 'D11-THRwD');
  await transport.click();
  await expect(buffering).toHaveCount(0);

  // Keyboard seeking moves one second, reaches both ends and turns the ended transport into Replay.
  await slider.focus();
  await page.keyboard.press('Home');
  expect(await time()).toBe(0);
  for (let step = 0; step < 4; step++) await page.keyboard.press('ArrowRight');
  await expect(slider).toHaveAttribute('aria-valuetext', '0:04 of 0:12');
  await shot(page, info, 'D11-r1aRa');
  await page.keyboard.press('ArrowLeft');
  expect(await time()).toBeCloseTo(3, 1);
  await expect(transport).toHaveText('Play');
  await page.keyboard.press('End');
  expect(await time()).toBeCloseTo(12, 0);
  await expect(transport).toHaveText('Replay');
  await shot(page, info, 'D11-cKoYj');
  await transport.click();
  await expect(transport).toHaveText('Pause');

  // The named confirmation starts on Cancel and Escape returns to its opener.
  const remove = page.getByRole('button', { name: 'Delete clip', exact: true });
  await remove.click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete this clip?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog).toContainText('Your session and incident record remain.');
  await page.screenshot({ path: info.outputPath('D11-OQbkQ-1440.png') });
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();

  // Pending and unavailable clips replace the viewport without offering playback.
  clip.state = 'pending';
  await page.reload();
  await expect(page.getByText('Clip pending', { exact: true })).toBeVisible();
  await expect(controls).toHaveCount(0);
  await shot(page, info, 'D11-NsjJR');
  Object.assign(clip, { state: 'unavailable', unavailableReason: 'revoked' });
  await page.reload();
  await expect(page.getByText('Playback unavailable', { exact: true })).toBeVisible();
  await expect(page.getByText('Recording consent changed before this video was kept.')).toBeVisible();
  await shot(page, info, 'D11-wC3HS');
  service.playback = 404;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'This item is unavailable.' })).toBeFocused();
  await expect(video).toHaveCount(0);
  await shot(page, info, 'D11-PlEry');
});

test('D11 opened from an incident keeps Sessions selected and returns there', async ({ page }, info) => {
  const service = await installClips(page);
  const clip = service.items[1];
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(origin + '/healthz');
  await page.evaluate(({ clip, owner }) => sessionStorage.setItem('rafiq-private-clip-origin', JSON.stringify({
    kind: 'incident', owner, authority: 'sess_' + owner, clipId: clip.clipId, sessionId: clip.sessionId, incidentId: clip.incidentId,
    range: null, offset: 40,
  })), { clip, owner: accountId });
  await page.goto(origin + '/account/replay?clip=' + clip.clipId);
  await expect(page.getByRole('link', { name: 'Back to incident' })).toHaveAttribute('href', new RegExp('incident=' + clip.incidentId));
  await expect(page.getByRole('navigation', { name: 'Driver workspace' }).getByRole('link', { name: 'Sessions' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('0:06 · Available first segment')).toBeVisible();
  await shot(page, info, 'D11-O99hW2');
});
