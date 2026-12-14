import { expect, test } from '@playwright/test';
import { signInFixture, installAnalysisAccount, respondToPreflight, corsHeaders } from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const api = 'https://accounts.example.test/api/v1';

test.beforeEach(async ({ page }) => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'pen-driver');
  await installAnalysisAccount(page, { accountId: 'pen-driver' });
});

test('D01 keeps navigation, Start and review actions available on an empty dashboard', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(api + '/dashboard', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: { state: 'empty', latestReady: null, newestPending: null } }));
  await page.goto(origin + '/account/dashboard');
  const nav = page.getByRole('navigation', { name: 'Driver workspace' });
  await expect(nav).toHaveCSS('height', '76px');
  await expect(nav.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('link', { name: 'Start session' })).toHaveCSS('background-color', 'rgb(255, 252, 225)');
  await expect(page.getByText('No sessions yet.', { exact: true })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
});

test('D02 stationary setup reflows while Start remains guarded', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(api + '/account/readiness', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: {
      destination: 'readiness', accountId: 'pen-driver', acceptedVersion: 'controlled-use-1',
    } }));
  await page.route(api + '/account/preferences', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: {
      cameraDeviceId: null, warningAudio: false, warningVisibility: 'default',
    } }));
  await page.route(api + '/account/controlled-use', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: {
      stationary: 'Setup while stationary.', supervised: 'Use approved supervision.',
      camera: 'Check the camera.', recording: 'Clips are optional.',
    } }));
  await page.goto(origin + '/account/readiness');
  await expect(page.getByRole('heading', { name: 'Stationary readiness' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start session' })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);
  await page.getByText('Review controlled-use conditions').click();
  await expect(page.getByText('Clips are optional.')).toBeVisible();
  await page.getByRole('radio', { name: 'Supervised simulator' }).check();
  await expect(page.getByText('Supervisor authorization required.')).toBeVisible();
  for (const width of [900, 360]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('readiness-' + width + '.png'), fullPage: true });
  }
});

test('D01 shows a validated review and preserves millisecond boundaries on zoom', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const sessionId = 'facead00-0000-4000-8000-000000000001';
  const versions = { catalog: 'fixture-1', model: 'fixture-1', policy: 'fixture-1' };
  const latestReady = {
    sessionId, versions, state: 'ended', analyticsState: 'ready', lastDurableObservationMs: null,
    startedAt: '2026-11-29T10:00:00Z', endedAt: '2026-11-29T10:00:30Z',
  };
  await page.route(api + '/dashboard', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: {
      state: 'ready', latestReady, newestPending: null,
    } }));
  await page.route(api + '/sessions/' + sessionId + '/analytics', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, json: {
      state: 'ready', reason: null, result: {
        sessionId, versions, behaviors: ['drowsiness'], limitations: [],
        metrics: [
          { code: 'monitoredMs', value: 30000, unit: 'ms', denominator: null },
          { code: 'usableMs', value: 20000, unit: 'ms', denominator: null },
        ],
        provenance: {
          inputRevision: 'fixture-input-1', methodVersion: 'fixture-method-1', analysisVersion: 'fixture-analysis-1',
          observationUnit: 'session', seed: null, validation: {
            independentRerun: true, matchingCounts: true, maxAbsoluteError: 0, reviewer: 'fixture-reviewer',
            reviewedAt: latestReady.endedAt, publicationRevision: 'fixture-publication-1',
          },
        },
      },
    } }));
  await page.route(api + '/account/session-context**', route => route.request().method() === 'OPTIONS'
    ? respondToPreflight(route) : route.fulfill({ headers: corsHeaders, status: 503, json: {} }));
  await page.goto(origin + '/account/dashboard');
  await expect(page.getByText('Emergency history is unavailable.')).toBeVisible();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(page.locator('output')).toHaveText('00:07.500–00:22.500');
  await expectPenLayout(page, page.locator('.entry'), info);
});
