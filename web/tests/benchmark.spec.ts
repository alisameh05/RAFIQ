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
