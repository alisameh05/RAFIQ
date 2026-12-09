import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { analysisFixtureApi, analysisFixtureOrigin, installAnalysisAccount, respondToPreflight, signInFixture } from './analysis-fixture';

test.beforeEach(() => {
  test.skip(!analysisFixtureOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the signed-in web fixture.');
});

test('benchmark retains exact figures through keyboard selection and retries', async ({ page }) => {
  const snapshot = JSON.parse(await readFile('../server/fixture/mcp_synthetic_benchmark.json', 'utf8'));
  const behavior = snapshot.classes[0];
  behavior.fp = 0;
  behavior.precision.value = 1;
  behavior.recall = { status: 'unavailable', reason: 'No eligible reference samples' };
  behavior.unusableFrameCount = 'withheld';
  let status = 503;
  await signInFixture(page, 'benchmark-a');
  await installAnalysisAccount(page);
  await page.route(analysisFixtureApi + '/analysis/benchmark*', route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({ status, headers: { 'access-control-allow-origin': analysisFixtureOrigin! },
      json: status === 200 ? { state: 'approved', result: snapshot } : { code: 'benchmark_read_failed' } });
  });
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(analysisFixtureOrigin + '/account/benchmark');
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Benchmark results could not be loaded.');
  status = 200;
  await page.getByRole('button', { name: 'Retry' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Detection by behavior' })).toBeVisible();
  const comparison = page.getByRole('region', { name: 'Detection by behavior' });
  await expect(comparison.getByText('Unavailable (No eligible reference samples)', { exact: true })).toBeVisible();
  const select = comparison.getByRole('button', { name: 'Drowsiness' });
  await select.press('Enter');
  await expect(select).toBeFocused();
  await expect(page.getByRole('button', { name: 'False positives 0' })).toBeVisible();
  await expect(page.getByText('Unusable frames · Withheld')).toBeVisible();
  await page.getByText('View data', { exact: true }).press('Enter');
  const table = page.getByRole('region', { name: 'Benchmark exact values' });
  await expect(table.getByRole('row', { name: /False positives/ }).getByRole('cell').first()).toHaveText('0');
  await expect(table.getByRole('row', { name: /Recall/ })).toContainText('Unavailable (No eligible reference samples)');
  await expect(table.getByRole('row', { name: /Unusable frames/ })).toContainText('Withheld');
  await expect(page.getByText('950 ms', { exact: true }).first()).toBeVisible();
  await expect(table.getByRole('row', { name: /Warning delay · p95/ })).toContainText('950 ms');
  await expect(table.getByRole('row', { name: /False warnings/ })).toContainText('1 warning over 2 monitored hours');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

for (const [state, message] of [
  ['pending', 'Benchmark results are awaiting approval.'],
  ['withheld', 'This benchmark release is withheld.'],
  ['missing', 'This benchmark release is unavailable.'],
]) {
  test('benchmark shows ' + state + ' without figures', async ({ page }) => {
    await signInFixture(page, 'benchmark-a');
    await installAnalysisAccount(page);
    await page.route(analysisFixtureApi + '/analysis/benchmark*', route => route.request().method() === 'OPTIONS'
      ? respondToPreflight(route)
      : route.fulfill({ headers: { 'access-control-allow-origin': analysisFixtureOrigin! }, json: { state } }));
    await page.goto(analysisFixtureOrigin + '/account/benchmark?releaseId=synthetic-controlled-release-v1');
    await expect(page.getByRole('status')).toHaveText(message);
    await expect(page.getByRole('heading', { name: 'Detection by behavior' })).toHaveCount(0);
  });
}

test('benchmark displays all five held-out behaviors and reflows at 320 px', async ({ page }) => {
  const base = JSON.parse(await readFile('../server/fixture/mcp_synthetic_benchmark.json', 'utf8'));
  const extraClass = (behavior: string, tp: number, fp: number, tn: number, fn: number) => ({
    behavior,
    tp,
    fp,
    tn,
    fn,
    unusableFrameCount: 0,
    precision: { status: 'available', value: tp / (tp + fp), unit: 'ratio', denominator: tp + fp, sampleSize: tp + fp + tn + fn, reason: null },
    recall: { status: 'available', value: tp / (tp + fn), unit: 'ratio', denominator: tp + fn, sampleSize: tp + fp + tn + fn, reason: null },
    f1: { status: 'available', value: (2 * tp) / (2 * tp + fp + fn), unit: 'ratio', denominator: 2 * tp + fp + fn, sampleSize: tp + fp + tn + fn, reason: null },
    accuracy: { status: 'available', value: (tp + tn) / (tp + fp + tn + fn), unit: 'ratio', denominator: tp + fp + tn + fn, sampleSize: tp + fp + tn + fn, reason: null },
    coverage: { status: 'available', value: 0.95, unit: 'ratio', denominator: 100, sampleSize: 100, reason: null },
  });
  const snapshot = {
    ...base,
    releaseId: 'heldout-candidate-preview',
    scope: 'Controlled stationary held-out evaluation',
    sample: 5,
    sampleUnit: 'participants',
    monitoredHours: 5,
    falseWarningsPerHour: { status: 'available', value: 1, unit: 'perHour', denominator: 5, sampleSize: 5, reason: null },
    warningDelayP95Ms: { status: 'available', value: 420, unit: 'ms', denominator: null, sampleSize: 100, reason: null },
    warningDelay: [
      { statistic: 'p50', metric: { status: 'available', value: 220, unit: 'ms', denominator: null, sampleSize: 100, reason: null } },
      { statistic: 'p95', metric: { status: 'available', value: 420, unit: 'ms', denominator: null, sampleSize: 100, reason: null } },
      { statistic: 'maximum', metric: { status: 'available', value: 640, unit: 'ms', denominator: null, sampleSize: 100, reason: null } },
    ],
    classes: [
      extraClass('drowsiness', 95, 5, 890, 10),
      extraClass('distraction', 90, 10, 890, 10),
      extraClass('phoneUse', 88, 12, 890, 10),
      extraClass('eating', 86, 14, 890, 10),
      extraClass('drinking', 85, 10, 895, 10),
    ],
  };

  await signInFixture(page, 'benchmark-a');
  await installAnalysisAccount(page);
  await page.route(analysisFixtureApi + '/analysis/benchmark*', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route)
    : route.fulfill({ headers: { 'access-control-allow-origin': analysisFixtureOrigin! }, json: { state: 'approved', result: snapshot } }));
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto(analysisFixtureOrigin + '/account/benchmark');
  await expect(page.getByText('5 monitored hours · 5 participants')).toBeVisible();
  const comparison = page.getByRole('region', { name: 'Detection by behavior' });
  await comparison.getByRole('button', { name: 'Drinking' }).press('Enter');
  await expect(page.getByRole('table', { name: /Drinking/ })).toBeVisible();
  await comparison.getByLabel('Measure').selectOption('f1');
  await expect(comparison.getByRole('list').getByText('F1 score').first()).toBeVisible();
  await page.getByText('View data', { exact: true }).press('Enter');
  const table = page.getByRole('region', { name: 'Benchmark exact values' });
  await expect(table.getByRole('columnheader', { name: 'Drinking' })).toBeVisible();
  await expect(table.getByRole('row', { name: /False warnings/ })).toContainText('5 warnings over 5 monitored hours');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
