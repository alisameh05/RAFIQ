import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi, analysisFixtureOrigin, corsHeaders, fixtureIdentity, installAnalysisAccount,
  respondToPreflight, signInFixture,
} from './analysis-fixture';

const base = analysisFixtureApi + '/analysis/studio';
const runId = '13000000-1111-4444-8000-000000000010';
const hiddenId = '13000000-1111-4444-8000-000000000009';
const unavailableId = '13000000-1111-4444-8000-000000000001';
const when = '2026-12-07T10:00:00Z';
const conditions = [{ conditionId: 'baseline', label: 'Baseline' }, { conditionId: 'comparison', label: 'Comparison' }];
const catalog = {
  datasetId: 'synthetic-paired', version: 'fixture-1', name: 'Synthetic paired comparison', conditions,
  observationUnit: 'completeParticipantPair', methods: ['pairedPermutation'],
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
  await expectExportPending(page);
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
  await expect(page.getByText('Inference requires at least 10 complete eligible pairs. Available descriptive evidence appears below.')).toBeVisible();
  await expect(page.getByRole('row', { name: 'Comparison mean participant incident rate' })).toContainText('Hidden to protect participant privacy.');
  await expect(page.getByRole('img', { name: /bootstrap interval/ })).toHaveCount(0);
  await expect(page.getByText('0.001953125')).toHaveCount(0);
  await expect(page.getByText('9 complete pairs')).toHaveCount(0);
  await expectExportPending(page);
  await page.goto(analysisFixtureOrigin + '/account/studio?studyId=' + unavailableId);
  await expect(page.getByRole('region', { name: 'Study result' }).getByRole('alert')).toContainText('This study is unavailable.');
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export aggregate' })).toHaveCount(0);
});

const approvedFormat = 'rafiq-studio-aggregate-json-v1';
const approvedFile = JSON.stringify({
  format: approvedFormat, run: { jobId: runId }, groups, inference: result.inference, limitations: result.limitations,
}, null, 2) + '\n';

type ExportReply = { status: number; body: string; contentType?: string };

async function openApprovedStudy(page: Page, driver: string, reply: (call: number) => ExportReply | Promise<ExportReply>) {
  await signInFixture(page, driver);
  await installAnalysisAccount(page);
  const calls = { count: 0 };
  await page.route(base + '/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (new URL(route.request().url()).pathname.endsWith('/export')) {
      const next = await reply(++calls.count);
      return route.fulfill({ status: next.status, body: next.body, contentType: next.contentType ?? 'application/json' });
    }
    return route.fulfill({ json: { ...completed, result: { ...result, exportAvailable: true } } });
  });
  await page.goto(analysisFixtureOrigin + '/account/studio?studyId=' + runId);
  const button = page.getByRole('button', { name: 'Export aggregate' });
  await expect(button).toHaveAttribute('aria-disabled', 'false');
  await expect(page.getByText('Aggregate downloads aren’t available yet.')).toHaveCount(0);
  return { button, calls };
}

test('downloads the approved aggregate exactly once per request', async ({ page }) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { button, calls } = await openApprovedStudy(page, 'studio-export', async (call) => {
    if (call === 1) return { status: 500, body: '{"code":"request_failed"}' };
    await gate;
    return { status: 200, body: approvedFile, contentType: 'application/json; charset=utf-8' };
  });
  await page.getByText('Method details', { exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'The download couldn’t be prepared. Try again.' })).toBeVisible();
  await expect(button).toBeFocused();

  const started = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Preparing download…')).toBeVisible();
  await expect(button).toHaveAttribute('aria-disabled', 'true');
  await button.click({ force: true });
  await button.press('Space');
  release();
  const download = await started;
  expect(download.suggestedFilename()).toBe(`rafiq-studio-aggregate-${runId}.json`);
  expect(await readFile(await download.path(), 'utf8')).toBe(approvedFile);
  await expect(page.getByText('Download started.')).toBeVisible();
  expect(calls.count).toBe(2);
  await expect(button).toBeFocused();
});

for (const [name, reply, message] of [
  ['withheld by disclosure', { status: 409, body: '{"code":"study_export_withheld"}' },
    'This aggregate can’t be released. It isn’t available for download.'],
  ['not ready', { status: 409, body: '{"code":"study_export_not_ready"}' }, 'This result isn’t ready to download.'],
  ['approval withdrawn', { status: 409, body: '{"code":"study_export_unavailable"}' },
    'Aggregate downloads aren’t available yet.'],
  ['a different run', { status: 200, body: approvedFile.replace(runId, hiddenId) }, 'The download couldn’t be prepared. Try again.'],
  ['another format', { status: 200, body: approvedFile.replace(approvedFormat, 'other-format') },
    'The download couldn’t be prepared. Try again.'],
  ['a different media type', { status: 200, body: approvedFile, contentType: 'text/plain' },
    'The download couldn’t be prepared. Try again.'],
] as [string, ExportReply, string][]) {
  test(`hands no file to the browser when the release is ${name}`, async ({ page }) => {
    const { button } = await openApprovedStudy(page, 'studio-export-denied', () => reply);
    let downloads = 0;
    page.on('download', () => { downloads++; });
    await button.click();
    await expect(page.getByRole('status').filter({ hasText: message })).toBeVisible();
    await expect(button).toBeFocused();
    await page.waitForTimeout(250);
    expect(downloads).toBe(0);
  });
}

test('removes the evidence and export when the saved run is no longer available', async ({ page }) => {
  const { button } = await openApprovedStudy(page, 'studio-export-gone', () => ({
    status: 404, body: '{"code":"resource_unavailable"}',
  }));
  await button.click();
  await expect(page.getByRole('region', { name: 'Study result' }).getByRole('alert')).toContainText('This study is unavailable.');
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export aggregate' })).toHaveCount(0);
});

test('aborts an in-flight download on account switch or authority loss with zero bytes handed to the browser', async ({ page }) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let phase: 'switch' | 'revoked' = 'switch';
  let downloads = 0;
  page.on('download', () => { downloads++; });

  const ownerToken = await signInFixture(page, 'studio-export-owner');
  await installAnalysisAccount(page);
  await page.route(base + '/**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    if (request.headers().authorization !== 'Bearer ' + ownerToken) {
      return route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
    }
    if (new URL(request.url()).pathname.endsWith('/export')) {
      if (phase === 'revoked') return route.fulfill({ status: 401, json: { code: 'authentication_required' } });
      await gate;
      return route.fulfill({ status: 200, body: approvedFile, contentType: 'application/json' });
    }
    return route.fulfill({ json: { ...completed, result: { ...result, exportAvailable: true } } });
  });

  await page.goto(analysisFixtureOrigin + '/account/studio?studyId=' + runId);
  const button = page.getByRole('button', { name: 'Export aggregate' });
  await expect(button).toHaveAttribute('aria-disabled', 'false');
  await button.click();
  await expect(page.getByText('Preparing download…')).toBeVisible();
  const next = fixtureIdentity('studio-export-next');
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
  }, next);
  release();
  await expect(page.getByText('Download started.')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Study result' }).getByRole('alert')).toContainText('This study is unavailable.');
  await expect(page.getByRole('button', { name: 'Export aggregate' })).toHaveCount(0);
  expect(downloads).toBe(0);

  phase = 'revoked';
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
  }, { ...fixtureIdentity('studio-export-owner'), token: ownerToken });
  await expect(button).toHaveAttribute('aria-disabled', 'false');
  await button.click();
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export aggregate' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Return to sign in' })).toBeVisible();
  expect(downloads).toBe(0);
});

async function connectDurableDriver(tab: Page, durableApi: string, driver: 'studio-a' | 'studio-b') {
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

test('ANA-05 runs and reopens signed-in paired and independent studies through PostgreSQL and R', async ({ page, browser }) => {
  const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
  test.skip(!durableApi, 'Requires the authenticated PostgreSQL browser fixture and R worker.');
  test.setTimeout(120_000);

  const connectDriver = (tab: Page, driver: 'studio-a' | 'studio-b') => connectDurableDriver(tab, durableApi!, driver);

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
  await expect(page.getByText('Inference requires at least 10 complete eligible pairs. Available descriptive evidence appears below.'))
    .toBeVisible({ timeout: 40_000 });
  await expect(exact.getByRole('row', { name: /Baseline mean participant incident rate/ })).toContainText('10 participants');
  await expect(exact.getByRole('row', { name: /Comparison mean participant incident rate/ }))
    .toContainText('Hidden to protect participant privacy.');
  await expect(exact.getByRole('row', { name: /Permutation test p-value/ })).toHaveCount(0);
  await expect(page.getByText('9 complete pairs')).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  const datasetPicker = page.getByLabel('Dataset');
  const first = page.getByLabel('First condition');
  const second = page.getByLabel('Second condition');
  await datasetPicker.selectOption('synthetic-independent');
  await expect(first).toHaveValue('');
  await expect(second).toHaveValue('');
  await expect(page.getByText('One participant in a single group')).toBeVisible();
  await first.selectOption('quiet');
  await second.selectOption('standard');
  await page.getByRole('button', { name: 'Run study' }).press('Enter');
  await expect(page.getByText('Quiet prompts → Standard prompts')).toBeVisible();
  await expect(page.getByText('Two-sided Fisher’s exact test · Exploratory · α = 0.05')).toBeVisible();
  await expectIndependentEvidence(page);
  await page.reload();
  await expectIndependentEvidence(page);

  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  await datasetPicker.selectOption('synthetic-independent-boundary');
  await first.selectOption('standard');
  await second.selectOption('quiet');
  await page.getByRole('button', { name: 'Run study' }).click();
  for (const [arm, edge, events, bounds] of [
    ['Standard prompts', '0%', 0, '0% to 27.75328%'],
    ['Quiet prompts', '100%', 10, '72.24672% to 100%'],
  ] as const) {
    const mark = page.getByRole('img', { name: `${arm}, ${edge}, ${events} of 10 participants; 95% Wilson interval ${bounds}` });
    await expect(mark).toBeVisible({ timeout: 40_000 });
    await expect(mark.locator('.studio-plot-estimate')).toHaveAttribute('style', `left: ${edge};`);
    await expect(exact.getByRole('row', { name: arm + ' 95% Wilson interval' })).toContainText(bounds);
  }

  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  await datasetPicker.selectOption('synthetic-independent-small-group');
  await first.selectOption('quiet');
  await second.selectOption('standard');
  await page.getByRole('button', { name: 'Run study' }).click();
  await expect(page.getByText('Inference requires at least 10 eligible participants per arm. Available descriptive evidence appears below.'))
    .toBeVisible({ timeout: 40_000 });
  await expect(exact.getByRole('row', { name: /Quiet prompts with at least one incident/ }))
    .toContainText('Hidden to protect participant privacy.');
  const zero = exact.getByRole('row', { name: /Standard prompts with at least one incident/ });
  await expect(zero.getByRole('cell')).toHaveText(['0%', '0 of 10 participants']);
  await expect(exact.getByRole('row', { name: /Wilson interval|Fisher’s exact test p-value/ })).toHaveCount(0);
  await expect(page.getByRole('img', { name: /Wilson interval/ })).toHaveCount(0);
});

async function expectIndependentEvidence(page: Page) {
  const exact = page.getByRole('table', { name: 'Study evidence' });
  await expect(exact).toBeVisible({ timeout: 40_000 });
  const quiet = exact.getByRole('row', { name: /Quiet prompts with at least one incident/ });
  const standard = exact.getByRole('row', { name: /Standard prompts with at least one incident/ });
  await expect(quiet.getByRole('cell')).toHaveText(['36.666667%', '11 of 30 participants']);
  await expect(standard.getByRole('cell')).toHaveText(['20.833333%', '5 of 24 participants']);
  await expect(exact.getByRole('row', { name: /Quiet prompts 95% Wilson interval/ })).toContainText('21.873921% to 54.486436%');
  await expect(exact.getByRole('row', { name: /Standard prompts 95% Wilson interval/ })).toContainText('9.244825% to 40.470453%');
  await expect(exact.getByRole('row', { name: /Fisher’s exact test p-value/ })).toContainText('0.2433168194');
  await expect(page.getByRole('img', {
    name: 'Quiet prompts, 36.666667%, 11 of 30 participants; 95% Wilson interval 21.873921% to 54.486436%',
  })).toBeVisible();
  await expect(page.getByRole('img', {
    name: 'Standard prompts, 20.833333%, 5 of 24 participants; 95% Wilson interval 9.244825% to 40.470453%',
  })).toBeVisible();
  await expectExportPending(page);
}

async function expectExportPending(page: Page) {
  const exportButton = page.getByRole('button', { name: 'Export aggregate' });
  await expect(exportButton).toBeDisabled();
  await expect(exportButton).toHaveAccessibleDescription('Aggregate downloads aren’t available yet.');
  await page.getByText('Method details', { exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(exportButton).toBeFocused();
}

test('ANA-05 downloads the approved paired and independent aggregates through PostgreSQL and R', async ({ page, request }) => {
  const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
  test.skip(!durableApi, 'Requires the authenticated PostgreSQL browser fixture and R worker.');
  test.setTimeout(180_000);
  const runs = `${durableApi}/api/v1/analysis/studio/runs`;
  const asDriver = (driver: string) => ({ headers: { 'x-rafiq-fixture-driver': driver } });
  const exact = page.getByRole('table', { name: 'Study evidence' });
  const exportButton = page.getByRole('button', { name: 'Export aggregate' });

  async function exportStudy(dataset: string, first: string, second: string) {
    if (await page.getByRole('button', { name: 'Back to Experiment Studio' }).isVisible()) {
      await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
    }
    await page.getByLabel('Dataset').selectOption(dataset);
    await page.getByLabel('First condition').selectOption(first);
    await page.getByLabel('Second condition').selectOption(second);
    await page.getByRole('button', { name: 'Run study' }).click();
    await expect(page).toHaveURL(/\/account\/studio\?studyId=[0-9a-f-]{36}$/);
    await expect(exact).toBeVisible({ timeout: 40_000 });
    await expect(exportButton).toHaveAttribute('aria-disabled', 'false');
    const id = new URL(page.url()).searchParams.get('studyId')!;
    const started = page.waitForEvent('download');
    await exportButton.click();
    const download = await started;
    expect(download.suggestedFilename()).toBe(`rafiq-studio-aggregate-${id}.json`);
    const bytes = await readFile(await download.path(), 'utf8');
    await expect(page.getByText('Download started.')).toBeVisible();
    const file = JSON.parse(bytes);
    const reply = await request.get(`${runs}/${id}`, asDriver('studio-a'));
    expect(reply.status()).toBe(200);
    const view = (await reply.json()).result;
    expect(file.format).toBe(approvedFormat);
    expect(file.run.jobId).toBe(id);
    for (const field of ['groups', 'inference', 'inferenceWithheldReason', 'limitations', 'provenance']) {
      expect(file[field]).toEqual(view[field]);
    }
    expect(bytes).not.toContain('participantKey');
    return { id, file };
  }

  expect((await request.put(durableApi + '/fixture/enable-synthetic-study-export')).status()).toBe(204);
  try {
    await connectDurableDriver(page, durableApi!, 'studio-a');
    await page.goto(analysisFixtureOrigin + '/account/studio');

    const paired = await exportStudy('synthetic-paired', 'comparison', 'baseline');
    expect(paired.file.method).toMatchObject({ method: 'pairedPermutation', methodVersion: 'paired-exact-sign-flip-v1' });
    expect(paired.file.provenance).toMatchObject({ seed: 20261120, observationUnit: 'completeParticipantPair' });
    expect(paired.file.inference.estimate).toMatchObject({ value: -1, sampleSize: 10 });
    expect(paired.file.inference).toMatchObject({ pValue: 0.001953125, bootstrapDraws: 10000, bootstrapSeed: 20261120 });
    await expect(page.getByText(`${paired.file.dataset.name} · ${paired.file.dataset.version}`)).toBeVisible();
    await expect(page.getByText('Baseline minus Comparison')).toBeVisible();
    await expect(page.getByRole('img', { name: '-1 incidents per monitored hour; 95% paired bootstrap interval -1 to -1' }))
      .toBeVisible();
    await expect(exact.getByRole('row', { name: /Mean paired difference/ })).toContainText('-1 incidents per monitored hour');
    await expect(exact.getByRole('row', { name: /Permutation test p-value/ })).toContainText('0.001953125');
    await page.getByText('Method details', { exact: true }).click();
    await expect(page.getByText(
      `Method version ${paired.file.method.methodVersion} · Analysis version ${paired.file.method.analysisVersion}`,
    )).toBeVisible();
    await expect(page.getByText(`Input revision ${paired.file.provenance.inputRevision}`)).toBeVisible();

    const partialPaired = await exportStudy('synthetic-paired-partial', 'baseline', 'comparison');
    expect(partialPaired.file.inference).toBeNull();
    expect(partialPaired.file.inferenceWithheldReason).toBe('insufficientData');
    expect(partialPaired.file.groups.map((group: { measure: { value: number; sampleSize: number } }) => [
      group.measure.value, group.measure.sampleSize,
    ])).toEqual([[0, 10], [1, 10]]);
    await expect(exact.getByRole('row', { name: /Baseline mean participant incident rate/ })).toContainText('10 participants');
    await expect(exact.getByRole('row', { name: /Permutation test p-value/ })).toHaveCount(0);

    const independent = await exportStudy('synthetic-independent', 'quiet', 'standard');
    const [quiet, standard] = independent.file.groups;
    expect([quiet.incidentParticipants, quiet.measure.denominator]).toEqual([11, 30]);
    expect([standard.incidentParticipants, standard.measure.denominator]).toEqual([5, 24]);
    expect(independent.file.provenance.methodVersion).toBe('fisher-exact-wilson-v1');
    expect(independent.file.inference.pValue).toBeCloseTo(0.243316819431284, 6);
    await expect(page.getByRole('img', {
      name: 'Quiet prompts, 36.666667%, 11 of 30 participants; 95% Wilson interval 21.873921% to 54.486436%',
    })).toBeVisible();
    await expect(exact.getByRole('row', { name: /Quiet prompts with at least one incident/ }).getByRole('cell'))
      .toHaveText(['36.666667%', '11 of 30 participants']);
    await page.getByText('Method details', { exact: true }).click();
    await expect(page.getByText(
      `Method version ${independent.file.method.methodVersion} · Analysis version ${independent.file.method.analysisVersion}`,
    )).toBeVisible();
    await expect(page.getByText(`Input revision ${independent.file.provenance.inputRevision}`)).toBeVisible();

    const boundaryIndependent = await exportStudy('synthetic-independent-boundary', 'standard', 'quiet');
    expect(boundaryIndependent.file.groups.map((group: { incidentParticipants: number; measure: { denominator: number } }) => [
      group.incidentParticipants, group.measure.denominator,
    ])).toEqual([[0, 10], [10, 10]]);
    expect(boundaryIndependent.file.inference.pValue).toBeCloseTo(0.000010825088225, 6);
    await expect(page.getByRole('img', { name: 'Standard prompts, 0%, 0 of 10 participants; 95% Wilson interval 0% to 27.75328%' }))
      .toBeVisible();
    await expect(page.getByRole('img', { name: 'Quiet prompts, 100%, 10 of 10 participants; 95% Wilson interval 72.24672% to 100%' }))
      .toBeVisible();

    const hiddenPaired = await exportStudy('synthetic-paired-small-group', 'baseline', 'comparison');
    expect(hiddenPaired.file.inference).toBeNull();
    expect(hiddenPaired.file.groups[1].measure).toMatchObject({ status: 'suppressed', value: null, sampleSize: null });
    await expect(exact.getByRole('row', { name: /Comparison mean participant incident rate/ }))
      .toContainText('Hidden to protect participant privacy.');

    const hiddenArm = await exportStudy('synthetic-independent-small-group', 'quiet', 'standard');
    expect(hiddenArm.file.inference).toBeNull();
    expect(hiddenArm.file.groups[0]).toMatchObject({ incidentParticipants: null, interval: null,
      measure: { status: 'suppressed', value: null, denominator: null, sampleSize: null } });
    expect(hiddenArm.file.groups[1].interval).toBeNull();
    await expect(exact.getByRole('row', { name: /Wilson interval|Fisher’s exact test p-value/ })).toHaveCount(0);

    // Another account, a changed ID and withdrawn approval receive a private problem and no aggregate bytes.
    for (const [driver, id, status, code] of [
      ['studio-b', paired.id, 404, 'resource_unavailable'],
      ['studio-a', '13000000-1111-4444-8000-0000000000ff', 404, 'resource_unavailable'],
      ['studio-a', 'not-a-run', 404, 'resource_unavailable'],
    ] as const) {
      const denied = await request.get(`${runs}/${id}/export`, asDriver(driver));
      expect(denied.status()).toBe(status);
      expect(denied.headers()['content-type']).toBe('application/problem+json');
      expect(denied.headers()['content-disposition']).toBeUndefined();
      const body = await denied.text();
      expect(JSON.parse(body).code).toBe(code);
      expect(body).not.toMatch(/groups|inference|provenance/);
    }
    expect((await request.put(durableApi + '/fixture/disable-synthetic-study-export')).status()).toBe(204);
    const pending = await request.get(`${runs}/${paired.id}/export`, asDriver('studio-a'));
    expect(pending.status()).toBe(409);
    expect(pending.headers()['content-type']).toBe('application/problem+json');
    const pendingBody = await pending.text();
    expect(JSON.parse(pendingBody).code).toBe('study_export_unavailable');
    expect(pendingBody).not.toMatch(/groups|inference|provenance/);
  } finally {
    await request.put(durableApi + '/fixture/disable-synthetic-study-export');
  }
});

test('switches design and restores an independent saved setup at 320 px', async ({ page }) => {
  await signInFixture(page, 'studio-independent');
  await installAnalysisAccount(page);
  const independent = {
    datasetId: 'synthetic-independent', version: 'fixture-1', name: 'Synthetic independent groups',
    conditions: [{ conditionId: 'standard', label: 'Standard prompts' }, { conditionId: 'quiet', label: 'Quiet prompts' }],
    methods: ['fishersExact'], observationUnit: 'participantInOneArm',
  };
  const input = { datasetId: independent.datasetId, version: independent.version, method: 'fishersExact',
    conditionIds: ['quiet', 'standard'] };
  const independentRun = {
    ...completed, acceptedInputs: { ...input, datasetName: independent.name, conditions: [...independent.conditions].reverse(),
      methodVersion: 'fisher-exact-wilson-v1', analysisVersion: 'independent-study-result-v1' },
    result: { ...result, groups: [
      { conditionId: 'quiet', measure: { status: 'available', value: 11 / 30, sampleSize: 30 }, incidentParticipants: 11,
        interval: { lower: 0.218739208061007, upper: 0.544864363452052 } },
      { conditionId: 'standard', measure: { status: 'available', value: 5 / 24, sampleSize: 24 }, incidentParticipants: 5,
        interval: { lower: 0.092448253528518, upper: 0.404704532531886 } },
    ], inference: { pValue: 0.243316819431284 } },
  };
  let submitted = false;
  let sourceAvailable = true;
  await page.route(base + '/**', (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/datasets')) return route.fulfill({ json: { items: [catalog, independent], nextCursor: null } });
    if (path.endsWith('/runs') && request.method() === 'POST') {
      expect(request.postDataJSON()).toEqual(input);
      submitted = true;
      return route.fulfill({ status: 202, json: independentRun });
    }
    if (path.endsWith('/runs')) return route.fulfill({ json: { items: submitted ? [independentRun] : [], nextCursor: null } });
    return sourceAvailable ? route.fulfill({ json: independentRun })
      : route.fulfill({ status: 404, json: { code: 'resource_unavailable' } });
  });

  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(analysisFixtureOrigin + '/account/studio');
  const dataset = page.getByLabel('Dataset');
  const first = page.getByLabel('First condition');
  const second = page.getByLabel('Second condition');
  await dataset.selectOption(catalog.datasetId);
  await first.selectOption('baseline');
  await second.selectOption('comparison');
  await dataset.selectOption(independent.datasetId);
  await expect(first).toHaveValue('');
  await expect(second).toHaveValue('');
  await expect(page.getByText('Independent groups · Synthetic fixture')).toBeVisible();
  await expect(page.getByText('One participant in a single group')).toBeVisible();
  await first.selectOption('quiet');
  await second.selectOption('quiet');
  await expect(page.getByRole('button', { name: 'Run study' })).toBeDisabled();
  await second.selectOption('standard');
  await page.getByRole('button', { name: 'Run study' }).press('Enter');
  await expect(page.getByText('Quiet prompts → Standard prompts')).toBeVisible();
  await expect(page.getByText('Two-sided Fisher’s exact test · Exploratory · α = 0.05')).toBeVisible();
  await expectIndependentEvidence(page);

  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  await dataset.selectOption(catalog.datasetId);
  await page.getByRole('button', { name: 'Use saved setup' }).click();
  await page.getByRole('button', { name: 'Replace with saved setup' }).click();
  await expect(dataset).toHaveValue(independent.datasetId);
  await expect(first).toHaveValue('quiet');
  await expect(second).toHaveValue('standard');
  await page.getByRole('button', { name: 'Open study' }).click();
  await expect(page).toHaveURL(new RegExp('studyId=' + runId + '$'));
  await page.reload();
  await expectIndependentEvidence(page);
  await page.getByText('Method details', { exact: true }).press('Enter');
  await expect(page.getByText('Input revision synthetic-immutable-reference')).toBeVisible();

  await page.getByRole('button', { name: 'Back to Experiment Studio' }).click();
  sourceAvailable = false;
  await page.getByRole('button', { name: 'Use saved setup' }).click();
  await expect(page.getByText('This saved setup is unavailable.')).toBeVisible();
  await expect(dataset).toHaveValue('');
});
