import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  analysisFixtureApi, analysisFixtureOrigin, corsHeaders, installAnalysisAccount, respondToPreflight, signInFixture,
} from './analysis-fixture';

test('D06 keeps review status and actions readable at every session breakpoint', async ({ page }, info) => {
  test.skip(!analysisFixtureOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'session-history-pen');
  await installAnalysisAccount(page);
  const items = ['ready', 'pending', 'unavailable', 'ready', 'ready', 'pending'].map((analyticsState, index) => ({
    sessionId: randomUUID(), state: 'ended', analyticsState, finalizationKind: 'normal',
    startedAt: new Date(Date.UTC(2026, 10, 24 - index, 9, 42)).toISOString(),
    endedAt: new Date(Date.UTC(2026, 10, 24 - index, 9, 54)).toISOString(),
    versions: { catalog: 'fixture-1', model: 'fixture-1', policy: 'fixture-1' },
    lastDurableObservationMs: 720000,
  }));
  const gate = Promise.withResolvers<void>();
  await page.route(analysisFixtureApi + '/sessions?**', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    await gate.promise;
    await route.fulfill({ headers: corsHeaders, json: { items, nextCursor: 'older' } });
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 875 });
  await page.goto(analysisFixtureOrigin + '/account/sessions');
  await expect(page.getByText('Loading sessions…')).toBeVisible();
  await expect(page.getByText('Review status')).toBeVisible();
  await page.screenshot({ path: info.outputPath('AXgTB.png') });
  gate.resolve();
  await expect(page.getByRole('status', { name: 'Processing' })).toHaveCount(2);
  await expect(page.getByRole('link', { name: /View details for/ })).toHaveCount(3);
  for (const [width, zoom] of [[1440, 1], [1024, 1], [390, 1], [320, 1], [1440, 2]]) {
    await page.setViewportSize({ width, height: 875 });
    await page.locator('html').evaluate((root, scale) => { root.style.zoom = String(scale); }, zoom);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').length)).toBe(0);
    await page.screenshot({ fullPage: true, path: info.outputPath(`sessions-${width}-${zoom}.png`) });
  }
});
