import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api, analysisFixtureOrigin as origin, corsHeaders,
  fixtureIdentity, installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';

const sourcesPath = '/api/v1/analysis/what-if/sources';
const sourceApi = api + '/analysis/what-if/sources';
const whatIf = '/account/what-if';
const eligible = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  startedAt: '2026-11-20T14:04:30Z',
  sourceRevision: 'sha256:' + '1'.repeat(64),
  seriesVersion: 'fixture-what-if-series-v1',
  versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' },
  adjustableBehaviors: ['drowsiness'],
  hasReferenceLabels: false,
  thresholds: [{ behavior: 'drowsiness', min: 0, max: 1, step: 0.01, precision: 2, initial: 0.80 }],
};
const newest = {
  ...eligible,
  sessionId: '22222222-2222-4222-8222-222222222222',
  startedAt: '2026-11-28T14:04:30Z',
  sourceRevision: 'sha256:' + '2'.repeat(64),
};

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

test('What-If preselects an older source, links keyboard thresholds and clears an expired selection', async ({ page }) => {
  const token = await signInFixture(page, 'what-if-selection');
  await installAnalysisAccount(page);
  let expired = false;
  let firstFailure = true;
  let validations = 0;
  await page.route(sourceApi + '**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    expect(route.request().headers().authorization).toBe('Bearer ' + token);
    const url = new URL(route.request().url());
    const reply = (json: unknown, status = 200) => route.fulfill({ status, json, headers: corsHeaders });
    if (url.pathname === sourcesPath) {
      if (url.searchParams.has('cursor')) {
        expect(url.searchParams.get('cursor')).toBe('synthetic_cursor');
        if (firstFailure) {
          firstFailure = false;
          return reply({ code: 'temporarily_unavailable' }, 503);
        }
        return reply({ items: [eligible], nextCursor: null });
      }
      return reply({ items: [newest], nextCursor: expired ? null : 'synthetic_cursor' });
    }
    if (url.pathname === sourcesPath + '/' + eligible.sessionId + '/thresholds/validation') {
      expect(route.request().method()).toBe('POST');
      validations += 1;
      expect(route.request().postDataJSON()).toEqual({
        sourceRevision: eligible.sourceRevision, thresholds: [{ behavior: 'drowsiness', score: 0.82 }],
      });
      if (expired) return reply({ code: 'resource_unavailable' }, 404);
      return route.fulfill({ status: 204, headers: corsHeaders });
    }
    if (!expired && url.pathname === sourcesPath + '/' + eligible.sessionId) return reply(eligible);
    return reply({ code: 'resource_unavailable' }, 404);
  });
  await page.goto(origin + whatIf + '?sessionId=' + eligible.sessionId);
  await expect(page.getByRole('heading', { name: 'What-If', exact: true })).toBeVisible();
  const picker = page.getByRole('combobox', { name: 'Eligible session' });
  const exact = page.getByRole('textbox', { name: 'Drowsiness exact threshold' });
  const slider = page.getByRole('slider', { name: 'Drowsiness threshold slider' });
  await expect(picker).toHaveValue(eligible.sessionId);
  await expect(page.getByRole('link', { name: 'Back to session' })).toHaveAttribute(
    'href', '/account/detail?session=' + eligible.sessionId,
  );
  await expect(page.getByText('Reference labels unavailable.', { exact: false })).toBeVisible();
  const older = page.getByRole('button', { name: 'Older eligible sessions' });
  await older.click();
  await expect(page.getByText('Eligible sessions could not be loaded.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry eligible sessions' }).click();
  await expect(older).toHaveCount(0);
  await expect(picker.locator('option')).toHaveCount(3);
  await slider.focus();
  await slider.press('ArrowRight');
  await expect(exact).toHaveValue('0.81');
  await exact.fill('0.821');
  await expect(exact).toHaveAttribute('aria-invalid', 'true');
  await expect(slider).toHaveValue('0.81');
  await page.getByRole('button', { name: 'Check thresholds' }).click();
  await expect(exact).toBeFocused();
  expect(validations).toBe(0);
  await exact.fill('0.82');
  await expect(slider).toHaveValue('0.82');
  await page.getByRole('button', { name: 'Check thresholds' }).click();
  await expect(page.getByText('Thresholds checked. This selection is compatible.')).toBeVisible();
  expired = true;
  await page.getByRole('button', { name: 'Check thresholds' }).click();
  await expect(page.getByText('This session is unavailable. Choose another eligible session.')).toBeVisible();
  await expect(picker).toBeFocused();
  await expect(picker).toHaveValue('');
  await expect(exact).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Back to session' })).toHaveCount(0);
});

test('What-If ignores a delayed selection response when a different driver opens the direct link', async ({ page }) => {
  const ownerToken = await signInFixture(page, 'what-if-owner');
  const other = fixtureIdentity('what-if-other');
  await installAnalysisAccount(page);
  let ownerRead = false;
  let releaseOwnerReply!: () => void;
  const waitForSwitch = new Promise<void>((resolve) => { releaseOwnerReply = resolve; });
  await page.route(sourceApi + '**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (new URL(route.request().url()).pathname === sourcesPath) {
      return route.fulfill({ json: { items: [], nextCursor: null }, headers: corsHeaders });
    }
    if (route.request().headers().authorization === 'Bearer ' + ownerToken) {
      ownerRead = true;
      await waitForSwitch;
      return route.fulfill({ json: eligible, headers: corsHeaders }).catch(() => {});
    }
    expect(route.request().headers().authorization).toBe('Bearer ' + other.token);
    return route.fulfill({ status: 404, json: { code: 'resource_unavailable' }, headers: corsHeaders });
  });
  try {
    await page.goto(origin + whatIf + '?sessionId=' + eligible.sessionId);
    await expect.poll(() => ownerRead).toBe(true);
    await page.evaluate((identity) => window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail: identity })), other);
    await expect(page.getByText('This session is unavailable. Choose another eligible session.')).toBeVisible();
    releaseOwnerReply();
    await expect(page.getByRole('textbox', { name: 'Drowsiness exact threshold' })).toHaveCount(0);
    await expect(page.getByText(eligible.seriesVersion)).toHaveCount(0);
  } finally {
    releaseOwnerReply();
  }
});


test('ANA-04 recovers a lost submission, reopens the same comparison and clears withdrawn results', async ({ page }) => {
  const token = await signInFixture(page, 'what-if-run');
  await installAnalysisAccount(page);
  const jobId = '33333333-3333-4333-8333-333333333333';
  const statusPath = '/api/v1/analysis/what-if/runs/' + jobId;
  const runsApi = api + '/analysis/what-if/runs';
  const inputRevision = 'sha256:' + '3'.repeat(64);
  const expectedThresholds = [{ behavior: 'drowsiness', score: 0.7 }];
  const input = {
    source: eligible, inputRevision, methodVersion: 'fixture-score-replay-v1', analysisVersion: 'what-if-result-v1',
    scope: [{ behavior: 'drowsiness', sampleSize: 11, observableMs: 1100 }],
    cadenceMs: 100, baseline: [{ behavior: 'drowsiness', score: 0.8 }], thresholds: expectedThresholds,
  };
  const result = { inputRevision, reproduced: true, comparison: [{
    ...input.scope[0],
    baseline: { positiveSamples: 0, episodes: 0, episodesPerHour: 0 },
    simulated: { positiveSamples: 11, episodes: 1, episodesPerHour: 3272.7272727272725 },
    quality: null,
  }] };
  type State = 'queued' | 'processing' | 'retryable' | 'ready' | 'unavailable';
  let state: State = 'queued';
  let retryCount = 0;
  let acceptedKey: string | undefined;
  let accepted = false;
  const run = (state: State, summary = false) => ({
    job: { jobId, state, updatedAt: eligible.startedAt }, statusPath, createdAt: eligible.startedAt,
    input: state === 'unavailable' ? null : input, result: state === 'ready' && !summary ? result : null,
  });

  await page.route(sourceApi + '**', (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route)
    : route.fulfill({ headers: corsHeaders, json: route.request().url() === sourceApi
      ? { items: [eligible], nextCursor: null } : eligible }));
  await page.route(runsApi + '**', (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    expect(request.headers().authorization).toBe('Bearer ' + token);
    const url = new URL(request.url());
    if (request.url() === runsApi && request.method() === 'POST') {
      expect(request.postDataJSON()).toEqual({
        sessionId: eligible.sessionId, sourceRevision: eligible.sourceRevision, thresholds: expectedThresholds,
      });
      const key = request.headers()['idempotency-key'];
      expect(key).toBeTruthy();
      if (!accepted) {
        accepted = true;
        acceptedKey = key;
        return route.abort('connectionreset');
      }
      expect(key).toBe(acceptedKey);
      return route.fulfill({ status: 202, headers: corsHeaders, json: run('queued') });
    }
    if (request.url() === runsApi) return route.fulfill({
      headers: corsHeaders, json: { items: accepted ? [run(state, true)] : [], nextCursor: null },
    });
    if (url.pathname === statusPath + '/retry') {
      expect(request.method()).toBe('POST');
      retryCount++;
      state = 'processing';
      return route.fulfill({ status: 202, headers: corsHeaders, json: run(state) });
    }
    if (url.pathname === statusPath) return route.fulfill({ headers: corsHeaders, json: run(state) });
    return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'resource_unavailable' } });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(origin + whatIf + '?sessionId=' + eligible.sessionId);
  await page.getByRole('textbox', { name: 'Drowsiness exact threshold' }).fill('0.70');
  await page.getByRole('button', { name: 'Run simulation' }).click();
  await expect(page.getByText('Submission could not be confirmed.', { exact: false })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Drowsiness exact threshold' })).toHaveValue('0.70');
  await page.getByRole('button', { name: 'Run simulation' }).click();
  await expect(page).toHaveURL(origin + whatIf + '?runId=' + jobId);
  await expect(page.getByRole('status').filter({ hasText: 'Queued' })).toBeVisible();
  await expect(page.getByText('Drowsiness 0.80 → 0.70')).toBeVisible();
  state = 'retryable';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: 'Retry simulation' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Processing' })).toBeVisible();
  expect(retryCount).toBe(1);
  state = 'ready';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const comparison = page.getByRole('table', { name: 'Drowsiness descriptive comparison' });
  await expect(comparison.getByRole('cell', { name: '0 samples' })).toBeVisible();
  await expect(comparison.getByRole('cell', { name: '+11 samples' })).toBeVisible();
  await expect(page.getByText('Reference labels are unavailable for this replay', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);

  await page.reload();
  await expect(comparison).toBeVisible();
  await page.getByRole('link', { name: 'Back to What-If' }).click();
  await expect(page.getByRole('textbox', { name: 'Drowsiness exact threshold' })).toHaveValue('0.70');
  const history = page.getByRole('region', { name: 'Saved comparisons' });
  const saved = history.getByRole('link');
  await expect(saved).toHaveCount(1);
  await expect(saved).toBeFocused();
  await saved.click();
  await expect(comparison).toBeVisible();
  state = 'unavailable';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('This comparison is unavailable.', { exact: false })).toBeVisible();
  await expect(comparison).toHaveCount(0);
  await expect(page.getByText(input.methodVersion)).toHaveCount(0);
  await page.goto(origin + whatIf + '?runId=44444444-4444-4444-8444-444444444444');
  await expect(page.getByText('This comparison is unavailable.', { exact: false })).toBeVisible();
});


test('ANA-04 durable browser replay reaches PostgreSQL and R and excludes another account', async ({ page, browser, request }) => {
  const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
  test.skip(!durableApi, 'Requires the authenticated PostgreSQL browser fixture and R worker.');
  test.setTimeout(120_000);

  async function connectDriver(tab: Page, driver: 'replay-a' | 'replay-b') {
    const token = await signInFixture(tab, driver);
    const headers = { ...corsHeaders, 'access-control-expose-headers': 'retry-after' };
    await tab.route(api + '/**', async (route) => {
      const request = route.request();
      if (request.method() === 'OPTIONS') return respondToPreflight(route);
      expect(request.headers().authorization).toBe('Bearer ' + token);
      const { pathname, search } = new URL(request.url());
      const key = request.headers()['idempotency-key'];
      const response = await route.fetch({ url: durableApi + pathname + search, headers: {
        'x-rafiq-fixture-driver': driver,
        'content-type': 'application/json',
        ...(key && { 'idempotency-key': key }),
      } });
      return route.fulfill({ response, headers: { ...response.headers(), ...headers } });
    });
  }

  const fixture = await request.get(durableApi + '/fixture');
  expect(fixture.ok()).toBeTruthy();
  const { replaySession } = await fixture.json() as { replaySession: string };
  await connectDriver(page, 'replay-a');
  await page.goto(origin + whatIf + '?sessionId=' + replaySession);
  await page.getByRole('textbox', { name: 'Drowsiness exact threshold' }).fill('0.70');
  await page.getByRole('button', { name: 'Run simulation' }).click();
  await expect(page).toHaveURL(/\/account\/what-if\?runId=[a-f0-9-]{36}$/);
  const savedUrl = page.url();
  const exact = page.getByRole('table', { name: 'Drowsiness descriptive comparison' });
  await expect(exact.getByRole('row', { name: /Threshold-positive samples/ })).toContainText('+11 samples', { timeout: 40_000 });
  await page.reload();
  await expect(exact).toBeVisible();

  const other = await browser.newContext();
  try {
    const foreign = await other.newPage();
    await connectDriver(foreign, 'replay-b');
    await foreign.goto(savedUrl);
    await expect(foreign.getByText('This comparison is unavailable.', { exact: false })).toBeVisible();
    await expect(foreign.getByRole('table')).toHaveCount(0);
    await other.clearCookies();
    await foreign.goto(savedUrl);
    const runId = new URL(savedUrl).searchParams.get('runId');
    await expect(foreign).toHaveURL(origin + '/sign-in?entry=what-if&runId=' + runId);
  } finally {
    await other.close();
  }
});
