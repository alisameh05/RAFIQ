import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi, analysisFixtureOrigin, corsHeaders, installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';

const base = analysisFixtureApi + '/analysis/studio';
const runId = '13000000-1111-4444-8000-000000000010';
const hiddenId = '13000000-1111-4444-8000-000000000009';
const unavailableId = '13000000-1111-4444-8000-000000000001';
const when = '2026-12-07T10:00:00Z';
const conditions = [{ conditionId: 'baseline', label: 'Baseline' }, { conditionId: 'comparison', label: 'Comparison' }];
const catalog = {
  datasetId: 'synthetic-paired', version: 'fixture-1', name: 'Synthetic paired comparison', conditions,
  observationUnit: 'completeParticipantPair',
};
const selection = { datasetId: catalog.datasetId, version: catalog.version, method: 'pairedPermutation',
  conditionIds: ['baseline', 'comparison'] };
const acceptedInputs = { ...selection, datasetName: catalog.name, conditions,
  methodVersion: 'paired-exact-sign-flip-v1', analysisVersion: 'paired-study-result-v1' };
const pending = { job: { jobId: runId, state: 'queued' }, acceptedInputs, createdAt: when, result: null, retryable: false };
const groups = [
  { conditionId: 'baseline', measure: { status: 'available', value: 0, sampleSize: 10 } },
  { conditionId: 'comparison', measure: { status: 'available', value: 1, sampleSize: 10 } },
];
const result = {
  groups, inference: { estimate: { value: 1, sampleSize: 10 }, interval: { lower: 1, upper: 1 }, pValue: 0.001953125 },
  limitations: ['Synthetic controlled evidence.'], provenance: { inputRevision: 'synthetic-immutable-reference' },
};
const completed = { ...pending, job: { jobId: runId, state: 'ready' }, result };
const withheld = { ...completed, job: { jobId: hiddenId, state: 'ready' }, result: { ...result, inference: null,
  groups: [groups[0], { conditionId: 'comparison', measure: { status: 'suppressed', value: null, sampleSize: null } }] } };

test.beforeEach(() => {
  test.skip(!analysisFixtureOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

test('runs a study from ordered inputs and reopens the same signed evidence', async ({ page }) => {
  const token = await signInFixture(page, 'studio-owner');
  await installAnalysisAccount(page);
  let submitted = false;
  let reads = 0;
  let firstKey: string | undefined;
  await page.route(base + '/**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: { ...corsHeaders,
        'access-control-allow-headers': 'authorization, content-type, idempotency-key' } });
    }
    expect(request.headers().authorization).toBe('Bearer ' + token);
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/datasets')) return route.fulfill({ json: { items: [catalog], nextCursor: null } });
    if (path.endsWith('/runs') && request.method() === 'POST') {
      expect(request.postDataJSON()).toEqual(selection);
      if (!firstKey) {
        firstKey = request.headers()['idempotency-key'];
        return route.abort();
      }
      expect(request.headers()['idempotency-key']).toBe(firstKey);
      submitted = true;
      return route.fulfill({ status: 202, json: pending });
    }
    if (path.endsWith('/runs')) {
      return route.fulfill({ json: { items: submitted ? [completed] : [], nextCursor: null } });
    }
    if (path.endsWith('/' + runId)) {
      reads++;
      return route.fulfill({ headers: { 'retry-after': '1', 'access-control-expose-headers': 'retry-after' },
        json: reads === 1 ? pending : completed });
    }
    return route.abort();
  });
  await page.goto(analysisFixtureOrigin + '/account/studio');
  await page.getByLabel('Dataset').selectOption(catalog.datasetId);
  await page.getByLabel('First condition').selectOption('baseline');
  await page.getByLabel('Second condition').selectOption('baseline');
  await expect(page.getByRole('button', { name: 'Run study' })).toBeDisabled();
  await expect(page.getByText('Choose two distinct conditions.')).toBeVisible();
  await page.getByLabel('Second condition').selectOption('comparison');
  await page.getByRole('button', { name: 'Run study' }).click();
  await expect(page.getByText('The submission could not be confirmed.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Run study' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Study result' })).toBeVisible();
  await expect(page.getByText('Comparison minus Baseline')).toBeVisible();
  await expect(page.getByRole('img', { name: '+1 incidents per monitored hour; 95% paired bootstrap interval +1 to +1' })).toBeVisible();
  const exact = page.getByRole('table', { name: 'Study evidence' });
  await expect(exact.getByRole('row', { name: 'Baseline mean participant incident rate' })).toContainText('0 incidents');
  await expect(exact.getByRole('row', { name: 'Permutation test p-value' })).toContainText('0.001953125');
  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  await expect(page.getByRole('button', { name: 'Run study' })).toBeFocused();
  await page.getByRole('button', { name: 'Open study' }).click();
  await expect(exact.getByRole('row', { name: 'Mean paired difference' })).toContainText('10 complete pairs');
  await page.reload();
  await expect(exact.getByRole('row', { name: 'Mean paired difference' })).toContainText('+1 incidents');
});

test('withholds plots and counts for undisclosed evidence and removes unavailable runs', async ({ page }) => {
  await signInFixture(page, 'studio-other-view');
  await installAnalysisAccount(page);
  await page.route(base + '/**', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.request().url().endsWith(hiddenId) ? route.fulfill({ json: withheld })
      : route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(analysisFixtureOrigin + '/account/studio?studyId=' + hiddenId);
  await expect(page.getByText('Inference requires at least 10 complete eligible pairs.', { exact: false })).toBeVisible();
  await expect(page.getByRole('row', { name: 'Comparison mean participant incident rate' })).toContainText('Hidden to protect participant privacy.');
  await expect(page.getByRole('img', { name: /bootstrap interval/ })).toHaveCount(0);
  await expect(page.getByText('0.001953125')).toHaveCount(0);
  await expect(page.getByText('9 complete pairs')).toHaveCount(0);
  await page.goto(analysisFixtureOrigin + '/account/studio?studyId=' + unavailableId);
  await expect(page.getByRole('region', { name: 'Study result' }).getByRole('alert')).toContainText('This study is unavailable.');
  await expect(page.getByRole('table')).toHaveCount(0);
});

test('ANA-05 runs and reopens a signed-in paired study through PostgreSQL and R', async ({ page, browser }) => {
  const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
  test.skip(!durableApi, 'Requires the authenticated PostgreSQL browser fixture and R worker.');
  test.setTimeout(120_000);

  async function connectDriver(tab: Page, driver: 'studio-a' | 'studio-b') {
    const token = await signInFixture(tab, driver);
    const headers = { ...corsHeaders, 'access-control-allow-headers': 'authorization, content-type, idempotency-key',
      'access-control-expose-headers': 'retry-after' };
    await tab.route(analysisFixtureApi + '/**', async (route) => {
      const request = route.request();
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      expect(request.headers().authorization).toBe('Bearer ' + token);
      const { pathname, search } = new URL(request.url());
      const response = await route.fetch({ url: durableApi + pathname + search, headers: {
        'x-rafiq-fixture-driver': driver,
        'content-type': 'application/json',
        ...(request.headers()['idempotency-key'] && { 'idempotency-key': request.headers()['idempotency-key'] }),
      } });
      return route.fulfill({ response, headers: { ...response.headers(), ...headers } });
    });
  }

  const studioPath = analysisFixtureOrigin + '/account/studio';
  await connectDriver(page, 'studio-a');
  await page.goto(studioPath);
  await page.getByLabel('Dataset').selectOption('synthetic-paired');
  await page.getByLabel('First condition').selectOption('comparison');
  await page.getByLabel('Second condition').selectOption('baseline');
  await page.getByRole('button', { name: 'Run study' }).click();
  await expect(page).toHaveURL(/\/account\/studio\?studyId=[0-9a-f-]{36}$/);
  const savedUrl = page.url();
  const exact = page.getByRole('table', { name: 'Study evidence' });
  await expect(exact).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText('Baseline minus Comparison')).toBeVisible();
  await expect(page.getByRole('img', { name: '-1 incidents per monitored hour; 95% paired bootstrap interval -1 to -1' }))
    .toBeVisible();
  await expect(exact.getByRole('row', { name: /Mean paired difference/ })).toContainText('10 complete pairs');
  await expect(exact.getByRole('row', { name: /Permutation test p-value/ })).toContainText('0.001953125');
  await expect(exact.getByRole('row', { name: /Baseline mean participant incident rate/ }))
    .toContainText('0 incidents per monitored hour');

  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  const savedRow = page.getByRole('listitem').filter({ hasText: 'Synthetic paired comparison' });
  await savedRow.first().getByRole('button', { name: 'Open study' }).click();
  await expect(page).toHaveURL(savedUrl);
  await page.reload();
  await expect(exact.getByRole('row', { name: /Mean paired difference/ })).toContainText('-1 incidents per monitored hour');

  const other = await browser.newContext();
  try {
    const otherPage = await other.newPage();
    await connectDriver(otherPage, 'studio-b');
    await otherPage.goto(savedUrl);
    await expect(otherPage.getByRole('region', { name: 'Study result' }).getByRole('alert')).toContainText('This study is unavailable.');
    await expect(otherPage.getByRole('table', { name: 'Study evidence' })).toHaveCount(0);
  } finally {
    await other.close();
  }

  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  await page.getByLabel('Dataset').selectOption('synthetic-paired-small-group');
  await page.getByLabel('First condition').selectOption('baseline');
  await page.getByLabel('Second condition').selectOption('comparison');
  await page.getByRole('button', { name: 'Run study' }).click();
  await expect(page.getByText('Inference requires at least 10 complete eligible pairs.', { exact: false }))
    .toBeVisible({ timeout: 40_000 });
  await expect(exact.getByRole('row', { name: /Baseline mean participant incident rate/ })).toContainText('10 participants');
  await expect(exact.getByRole('row', { name: /Comparison mean participant incident rate/ }))
    .toContainText('Hidden to protect participant privacy.');
  await expect(exact.getByRole('row', { name: /Permutation test p-value/ })).toHaveCount(0);
  await expect(page.getByText('9 complete pairs')).toHaveCount(0);
});
