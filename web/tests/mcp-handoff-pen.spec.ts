import { expect, test } from '@playwright/test';
import {
  analysisFixtureApi, analysisFixtureOrigin as origin, corsHeaders,
  installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';
import type { ReportSnapshot } from '../app/account/report-contract';

const createdAt = '2026-12-01T12:00:00.000Z';
const reportId = 'report-x02-fixture';

test.beforeEach(async ({ page }) => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated web fixture.');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signInFixture(page, 'mcp-handoff');
  await installAnalysisAccount(page);
});

test('X02 refresh keeps focus and announces a revision without opening review', async ({ page }) => {
  let state = 'processing';
  const refresh = Promise.withResolvers<void>();
  await page.route(analysisFixtureApi + '/reports?*', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const nextState = state;
    if (nextState === 'revisionRequired') await refresh.promise;
    return route.fulfill({ headers: corsHeaders, json: {
      items: [{
        kind: 'session', createdAt, expiresAt: null, reportId: null,
        job: { jobId: 'synthetic-x02-job', state: nextState, reasonCode: null, updatedAt: createdAt },
      }],
      nextCursor: null,
    } });
  });
  await page.goto(origin + '/account/reports');
  await expect(page.locator('[data-state="processing"]')).toBeVisible();
  const button = page.getByRole('button', { name: 'How reports work' });
  await button.focus();
  state = 'revisionRequired';
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('[data-state="processing"]')).toBeVisible();
    await expect(button).toBeFocused();
  } finally {
    refresh.resolve();
  }
  await expect(page.getByRole('status').filter({ hasText: /Session report.*Needs revision\./ })).toHaveCount(1);
  await expect(page.getByText('Ask your external agent to correct and resubmit the draft.')).toBeVisible();
  await expect(button).toBeFocused();
  await expect(page.getByRole('link', { name: /Review report/ })).toHaveCount(0);
});

for (const withdrawn of [false, true]) {
  test('X02 failed export link rechecks ' + (withdrawn ? 'report withdrawal' : 'owner eligibility'), async ({ page }) => {
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    const snapshot: ReportSnapshot = {
      reportId, title: 'Synthetic X02 report', kind: 'session', createdAt, expiresAt, version: '1',
      templateVersion: 'session-summary-v1', inputVersion: '1', scope: null, findings: [], sources: [], limitations: [],
    };
    let downloaded = false;
    await page.route(analysisFixtureApi + '/reports/**', route => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/exports')) return route.fulfill({ headers: corsHeaders, json: {
        job: { state: 'ready' }, download: { path: '/api/v1/reports/' + reportId + '/download', expiresAt },
      } });
      if (path.endsWith('/download')) {
        downloaded = true;
        return route.fulfill({ headers: corsHeaders, status: 404, json: { code: 'resource_unavailable' } });
      }
      if (downloaded && withdrawn) {
        return route.fulfill({ headers: corsHeaders, status: 404, json: { code: 'report_withdrawn' } });
      }
      return route.fulfill({ headers: corsHeaders, json: snapshot });
    });
    await page.goto(origin + '/account/report?id=' + reportId);
    const exportButton = page.getByRole('button', { name: 'Export', exact: true });
    await exportButton.click();
    await page.getByRole('menuitem', { name: 'Export PDF' }).click();
    await page.getByRole('button', { name: 'Download PDF' }).press('Enter');
    if (withdrawn) {
      await expect(page.getByRole('heading', { name: 'Report withdrawn' })).toBeFocused();
      await expect(exportButton).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Get new PDF link' })).toHaveCount(0);
    } else {
      await expect(page.getByRole('status').filter({ hasText: 'PDF download link is unavailable.' })).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Get new PDF link' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Get new PDF link' })).toBeFocused();
    }
  });
}
