import { expect, test } from '@playwright/test';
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
