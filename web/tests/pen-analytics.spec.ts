import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  analysisFixtureApi as api, analysisFixtureOrigin as origin, corsHeaders,
  installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

const eligibleSource = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  startedAt: '2026-11-20T14:04:30Z',
  sourceRevision: 'sha256:' + '1'.repeat(64),
  seriesVersion: 'fixture-what-if-series-v1',
  versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' },
  adjustableBehaviors: ['drowsiness', 'distraction'],
  hasReferenceLabels: true,
  thresholds: [
    { behavior: 'drowsiness', min: 0, max: 1, step: 0.01, precision: 2, initial: 0.80 },
    { behavior: 'distraction', min: 0, max: 1, step: 0.01, precision: 2, initial: 0.72 },
  ],
};

test.beforeEach(async ({ page }) => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'pen-analytics');
  await installAnalysisAccount(page, { accountId: 'pen-analytics' });
});

test('D12 What-If setup and D13 labeled/unlabeled results match Pen layout, loaders and reduced motion', async ({ page }, info) => {
  const labeledRunId = '55555555-5555-4555-8555-555555555551';
  const unlabeledRunId = '55555555-5555-4555-8555-555555555552';
  const processingRunId = '55555555-5555-4555-8555-555555555553';
  const inputRevision = 'sha256:' + '9'.repeat(64);
  const input = {
    source: eligibleSource,
    inputRevision,
    methodVersion: 'fixture-score-replay-v1',
    analysisVersion: 'what-if-result-v1',
    scope: [
      { behavior: 'drowsiness', sampleSize: 100, observableMs: 720000 },
      { behavior: 'distraction', sampleSize: 100, observableMs: 720000 },
    ],
    cadenceMs: 100,
    baseline: [
      { behavior: 'drowsiness', score: 0.80 },
      { behavior: 'distraction', score: 0.72 },
    ],
    thresholds: [
      { behavior: 'drowsiness', score: 0.75 },
      { behavior: 'distraction', score: 0.68 },
    ],
  };
  const labeledRun = {
    job: { jobId: labeledRunId, state: 'ready', updatedAt: eligibleSource.startedAt },
    statusPath: '/api/v1/analysis/what-if/runs/' + labeledRunId,
    createdAt: eligibleSource.startedAt,
    input,
    result: {
      inputRevision,
      reproduced: true,
      comparison: [
        {
          behavior: 'drowsiness',
          sampleSize: 100,
          observableMs: 720000,
          baseline: { positiveSamples: 10, episodes: 2, episodesPerHour: 10 },
          simulated: { positiveSamples: 14, episodes: 3, episodesPerHour: 15 },
          quality: {
            sampleSize: 100,
            baseline: { precision: 0.8, recall: 0.4, accuracy: 0.86, falseAlarms: 2, missedDetections: 12, predictedPositive: 10, referencePositive: 20 },
            simulated: { precision: 0.75, recall: 0.6, accuracy: 0.88, falseAlarms: 4, missedDetections: 8, predictedPositive: 16, referencePositive: 20 },
          },
        },
        {
          behavior: 'distraction',
          sampleSize: 100,
          observableMs: 720000,
          baseline: { positiveSamples: 5, episodes: 1, episodesPerHour: 5 },
          simulated: { positiveSamples: 8, episodes: 2, episodesPerHour: 10 },
          quality: null,
        },
      ],
    },
  };
  const unlabeledRun = {
    ...labeledRun,
    job: { jobId: unlabeledRunId, state: 'ready', updatedAt: eligibleSource.startedAt },
    statusPath: '/api/v1/analysis/what-if/runs/' + unlabeledRunId,
    input: {
      ...input,
      scope: [input.scope[0]],
      baseline: [input.baseline[0]],
      thresholds: [input.thresholds[0]],
    },
    result: {
      inputRevision,
      reproduced: true,
      comparison: [{
        behavior: 'drowsiness',
        sampleSize: 100,
        observableMs: 720000,
        baseline: { positiveSamples: 10, episodes: 2, episodesPerHour: 10 },
        simulated: { positiveSamples: 14, episodes: 3, episodesPerHour: 15 },
        quality: null,
      }],
    },
  };
  const processingRun = {
    ...labeledRun,
    job: { jobId: processingRunId, state: 'processing', updatedAt: eligibleSource.startedAt },
    statusPath: '/api/v1/analysis/what-if/runs/' + processingRunId,
    result: null,
  };

  await page.route(api + '/analysis/what-if/**', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/v1/analysis/what-if/sources') {
      return route.fulfill({ headers: corsHeaders, json: { items: [eligibleSource], nextCursor: null } });
    }
    if (pathname === '/api/v1/analysis/what-if/sources/' + eligibleSource.sessionId) {
      return route.fulfill({ headers: corsHeaders, json: eligibleSource });
    }
    if (pathname === '/api/v1/analysis/what-if/runs') {
      return route.fulfill({ headers: corsHeaders, json: {
        items: [{ ...labeledRun, result: null }, { ...unlabeledRun, result: null }],
        nextCursor: null,
      } });
    }
    if (pathname.endsWith(labeledRunId)) return route.fulfill({ headers: corsHeaders, json: labeledRun });
    if (pathname.endsWith(unlabeledRunId)) return route.fulfill({ headers: corsHeaders, json: unlabeledRun });
    if (pathname.endsWith(processingRunId)) return route.fulfill({ headers: corsHeaders, json: processingRun });
    return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'resource_unavailable' } });
  });

  // D12 setup with reduced motion
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(origin + '/account/what-if?sessionId=' + eligibleSource.sessionId);
  await expect(page.getByRole('heading', { name: 'What-If', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Start session' })).toHaveCSS('background-color', 'rgb(255, 252, 225)');
  await expect(page.getByRole('textbox', { name: 'Drowsiness exact threshold' })).toHaveValue('0.80');
  await expect(page.getByRole('region', { name: 'Saved comparisons' }).getByRole('link')).toHaveCount(2);
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('d12-setup-1440.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath('d12-setup-390.png'), fullPage: true, animations: 'disabled' });

  // D13 processing state with FaceScannerLoader (static under reduced motion, playing under no-preference)
  await page.goto(origin + '/account/what-if?runId=' + processingRunId);
  const scanner = page.getByRole('status', { name: 'Running R score replay' });
  await expect(scanner).toBeVisible();
  await expect(scanner).toHaveCSS('background-image', /scanner-still\.png/);
  await expect(scanner.locator('svg')).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(scanner.locator('svg')).toBeVisible();

  // D13 labeled & unlabeled result frames
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(origin + '/account/what-if?runId=' + labeledRunId);
  await expect(page.getByRole('table', { name: 'Drowsiness reference-label comparison' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Threshold-positive episodes by behavior' })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('d13-labeled-1440.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath('d13-labeled-390.png'), fullPage: true, animations: 'disabled' });

  await page.goto(origin + '/account/what-if?runId=' + unlabeledRunId);
  await expect(page.getByText('Reference labels unavailable', { exact: true })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
});

test('D14 Experiment Studio and D15 paired/independent results match Pen layout, RcI4y disclosure, banners and CompactArcLoader', async ({ page }, info) => {
  const pairedId = '66666666-6666-4666-8666-666666666661';
  const suppressedId = '66666666-6666-4666-8666-666666666662';
  const independentId = '66666666-6666-4666-8666-666666666663';
  const pairedDataset = {
    datasetId: 'synthetic-paired',
    version: 'fixture-1',
    name: 'Prompt timing study',
    conditions: [
      { conditionId: 'standard', label: 'Standard prompts' },
      { conditionId: 'quiet', label: 'Quiet prompts' },
    ],
    methods: ['pairedPermutation'],
  };
  const independentDataset = {
    datasetId: 'synthetic-independent',
    version: 'fixture-1',
    name: 'Independent arms study',
    conditions: [
      { conditionId: 'standard', label: 'Standard prompts' },
      { conditionId: 'quiet', label: 'Quiet prompts' },
    ],
    methods: ['fishersExact'],
  };
  const pairedRun = {
    job: { jobId: pairedId, state: 'ready' },
    acceptedInputs: {
      datasetId: pairedDataset.datasetId,
      version: pairedDataset.version,
      method: 'pairedPermutation',
      conditionIds: ['standard', 'quiet'],
      datasetName: pairedDataset.name,
      conditions: pairedDataset.conditions,
      methodVersion: 'paired-exact-sign-flip-v1',
      analysisVersion: 'paired-study-result-v1',
    },
    createdAt: '2026-12-07T10:00:00Z',
    retryable: false,
    result: {
      groups: [
        { conditionId: 'standard', measure: { status: 'available', value: 1.2, sampleSize: 24 } },
        { conditionId: 'quiet', measure: { status: 'available', value: 0.8, sampleSize: 24 } },
      ],
      inference: { estimate: { value: -0.4, sampleSize: 24 }, interval: { lower: -0.68, upper: -0.12 }, pValue: 0.008 },
      limitations: ['Synthetic controlled evidence.'],
      provenance: { inputRevision: 'synthetic-immutable-reference' },
      exportAvailable: true,
    },
  };
  const suppressedRun = {
    ...pairedRun,
    job: { jobId: suppressedId, state: 'ready' },
    result: {
      groups: [
        { conditionId: 'standard', measure: { status: 'available', value: 1.0, sampleSize: 10 } },
        { conditionId: 'quiet', measure: { status: 'suppressed', value: null, sampleSize: null } },
      ],
      inference: null,
      limitations: ['Small group suppressed.'],
      provenance: { inputRevision: 'synthetic-immutable-reference' },
      exportAvailable: false,
    },
  };
  const independentRun = {
    job: { jobId: independentId, state: 'ready' },
    acceptedInputs: {
      datasetId: independentDataset.datasetId,
      version: independentDataset.version,
      method: 'fishersExact',
      conditionIds: ['quiet', 'standard'],
      datasetName: independentDataset.name,
      conditions: [independentDataset.conditions[1], independentDataset.conditions[0]],
      methodVersion: 'fisher-exact-wilson-v1',
      analysisVersion: 'independent-study-result-v1',
    },
    createdAt: '2026-12-07T10:00:00Z',
    retryable: false,
    result: {
      groups: [
        { conditionId: 'quiet', measure: { status: 'available', value: 11 / 30, sampleSize: 30 }, incidentParticipants: 11,
          interval: { lower: 0.218739, upper: 0.544864 } },
        { conditionId: 'standard', measure: { status: 'available', value: 5 / 24, sampleSize: 24 }, incidentParticipants: 5,
          interval: { lower: 0.092448, upper: 0.404705 } },
      ],
      inference: { pValue: 0.243317 },
      limitations: ['Synthetic independent controlled evidence.'],
      provenance: { inputRevision: 'synthetic-immutable-reference' },
      exportAvailable: true,
    },
  };

  let releaseExport: () => void = () => undefined;
  const exportGate = new Promise<void>((resolve) => { releaseExport = resolve; });

  await page.route(api + '/analysis/studio/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/datasets')) {
      return route.fulfill({ headers: corsHeaders, json: { items: [pairedDataset, independentDataset], nextCursor: null } });
    }
    if (pathname.endsWith('/runs')) {
      return route.fulfill({ headers: corsHeaders, json: { items: [pairedRun, suppressedRun], nextCursor: null } });
    }
    if (pathname.endsWith('/export')) {
      await exportGate;
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          format: 'rafiq-studio-aggregate-json-v1',
          run: { jobId: pairedId },
          groups: pairedRun.result.groups,
          inference: pairedRun.result.inference,
          limitations: pairedRun.result.limitations,
        }),
      });
    }
    if (pathname.endsWith(pairedId)) return route.fulfill({ headers: corsHeaders, json: pairedRun });
    if (pathname.endsWith(suppressedId)) return route.fulfill({ headers: corsHeaders, json: suppressedRun });
    if (pathname.endsWith(independentId)) return route.fulfill({ headers: corsHeaders, json: independentRun });
    return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'resource_unavailable' } });
  });

  // D14 setup across paired & independent + 960px reflow
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(origin + '/account/studio');
  await page.getByLabel('Dataset').selectOption(pairedDataset.datasetId);
  await expect(page.getByText('Seed 20261120', { exact: true })).toBeVisible();
  await page.getByText('Method details', { exact: true }).click();
  await expect(page.getByText(/10,000 draws/)).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('d14-setup-1440.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath('d14-setup-390.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 960, height: 900 });
  await page.getByLabel('Dataset').selectOption(independentDataset.datasetId);
  await expect(page.getByText('Independent groups · Synthetic fixture')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  // D15 paired result + RcI4y disclosure + CompactArcLoader export
  await page.goto(origin + '/account/studio?studyId=' + pairedId);
  await expect(page.getByRole('heading', { name: 'Study result' })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('d15-paired-1440.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath('d15-paired-390.png'), fullPage: true, animations: 'disabled' });
  await page.getByRole('button', { name: 'Export aggregate' }).click();
  const arc = page.getByRole('status', { name: 'Preparing aggregate export' });
  await expect(arc).toBeVisible();
  await expect(arc.locator('circle')).toHaveCSS('animation-name', 'none');
  const dl = page.waitForEvent('download');
  releaseExport();
  await dl;
  await expect(arc).toHaveCount(0);

  // D15 independent-groups result (ProportionPlot + Wilson intervals)
  await page.goto(origin + '/account/studio?studyId=' + independentId);
  await expect(page.getByText('Quiet prompts → Standard prompts')).toBeVisible();
  await expect(page.getByRole('img', { name: /Quiet prompts.*95% Wilson interval/ })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('d15-independent-1440.png'), fullPage: true, animations: 'disabled' });

  // D15 suppressed / withheld inference banners
  await page.goto(origin + '/account/studio?studyId=' + suppressedId);
  await expect(page.getByText('Inference requires at least 10 complete eligible pairs. Available descriptive evidence appears below.')).toBeVisible();
  await expect(page.getByText(/Disclosure protection active/)).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
});

test('D16 Benchmark approved and awaiting-approval states match Pen layout, NumberTicker metrics and tables', async ({ page }, info) => {
  const snapshot = JSON.parse(await readFile('../server/fixture/mcp_synthetic_benchmark.json', 'utf8'));
  let state: 'approved' | 'pending' = 'approved';

  await page.route(api + '/analysis/benchmark*', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({
      headers: corsHeaders,
      json: state === 'approved' ? { state: 'approved', result: snapshot } : { state: 'pending' },
    });
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(origin + '/account/benchmark');
  await expect(page.getByRole('heading', { name: 'Benchmark', exact: true })).toBeVisible();
  await expect(page.getByText('Aggregate-only held-out evidence')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Detection by behavior' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Coverage and warnings' })).toBeVisible();
  await expect(page.getByText('90.0%', { exact: true })).toBeVisible();
  await expect(page.getByText('81.8%', { exact: true })).toBeVisible();
  await expect(page.getByText('83.3%', { exact: true })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: info.outputPath('d16-approved-1440.png'), fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: info.outputPath('d16-approved-390.png'), fullPage: true, animations: 'disabled' });

  // Expand Evaluation details and View data and confirm zero overflow at 320px and 400% zoom
  await page.getByText('Evaluation details', { exact: true }).click();
  await page.getByText('View data', { exact: true }).click();
  await expect(page.getByRole('region', { name: 'Benchmark exact values' })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { document.documentElement.style.zoom = '4'; });
  try {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    await page.evaluate(() => { document.documentElement.style.zoom = ''; });
  }

  // Awaiting approval state (AFkwT)
  state = 'pending';
  await page.goto(origin + '/account/benchmark?releaseId=pending-check');
  await expect(page.getByRole('status')).toHaveText('Benchmark results are awaiting approval.');
  await expectPenLayout(page, page.locator('.entry'), info);
});
