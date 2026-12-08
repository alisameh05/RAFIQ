
import { expect, test } from '@playwright/test';
import { analysisFixtureApi, analysisFixtureOrigin, corsHeaders, fixtureIdentity, installAnalysisAccount,
  respondToPreflight, signInFixture } from './analysis-fixture';

test.beforeEach(() => {
  test.skip(!analysisFixtureOrigin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the signed-in web fixture.');
});

const versions = { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' };
const options = [1, 2, 3, 4, 5].map(index => ({
  sessionId: '3b923560-1234-1234-1234-00000000000' + index,
  startedAt: '2026-12-0' + (index + 1) + 'T12:00:00Z',
  localDate: '2026-12-0' + (index + 1), status: 'ready', versions, inputRevision: 'source-' + index,
}));

const metrics = { sessions: 1, monitoredMs: 900000, usableMs: 900000, coverage: 1, incidents: 2,
  incidentRate: 8, warnings: 1, warningRate: 4, behaviorMs: 45000, behaviorShare: 0.05, observableSessions: 1 };

test('D09 applies keyboard filters, keeps exact trend values, and recovers comparisons', async ({ page }) => {
  const token = await signInFixture(page, 'overview-a');
  await installAnalysisAccount(page);
  const driverB = fixtureIdentity('overview-b');
  let deleted = '';
  let pauseSevenDays = true;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  await page.route(analysisFixtureApi + '/analysis/personal-overview', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const request = route.request();
    const { scope } = request.postDataJSON();
    const firstDriver = request.headers().authorization === 'Bearer ' + token;
    const candidates = firstDriver ? options.filter(item => item.sessionId !== deleted) : [];
    const selected = scope.sessionIds?.length
      ? candidates.filter(item => scope.sessionIds.includes(item.sessionId)) : candidates;
    const invalidSessionIds = (scope.sessionIds ?? []).filter((id: string) => !selected.some(item => item.sessionId === id));
    const from = scope.range.from ?? ({ last7Days: '2026-12-02', last30Days: '2026-11-09',
      allHistory: '2026-12-02' } as Record<string, string>)[scope.range.kind];
    const through = scope.range.through ?? '2026-12-08';
    const common = { scope: { ...scope, sessionIds: scope.sessionIds ?? [],
      behaviors: scope.behaviors?.length ? scope.behaviors : ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'] },
    periodFrom: from, periodThrough: through, today: '2026-12-08',
    grouping: 'day', counts: { ready: selected.length, syncing: 0, unavailable: 0 },
    options: candidates, invalidSessionIds, sourceIds: selected.map(item => item.sessionId),
    sourceRevision: selected.map(item => item.inputRevision).join(',') || 'empty' };
    const result = { kpis: { ...metrics, sessions: selected.length },
      trend: [{ ...metrics, from: '2026-12-01', through: '2026-12-01' }],
      behaviors: [{ behavior: 'drowsiness', usableMs: 900000, coverage: 1, eligibleSessions: 1,
        detectedSessions: 1, sessionShare: 1, count: 2, durationMs: 45000 }],
      comparison: scope.sessionIds?.length ? selected.map(item => ({ sessionId: item.sessionId, kpis: metrics, behaviors: [] })) : [],
      provenance: { methodVersion: 'personal-overview-v1', inputRevision: 'r1', independentRerun: true, observationUnit: 'session' } };
    if (scope.range.kind === 'last7Days' && pauseSevenDays) {
      pauseSevenDays = false;
      await blocked;
    }
    await route.fulfill({ headers: corsHeaders, json: invalidSessionIds.length ? { ...common, state: 'unavailable' }
      : !selected.length ? { ...common, state: 'empty' } : { ...common, state: 'ready', result } }).catch(() => {});
  });
  await page.setViewportSize({ width: 390, height: 760 });
  await page.goto(analysisFixtureOrigin + '/account/overview');
  await expect(page.getByRole('heading', { name: 'Personal Overview' })).toBeVisible();
  const snapshot = page.getByRole('region', { name: 'Applied scope' });
  await expect(snapshot).toContainText('Last 30 days');
  const value = page.getByRole('button', { name: /2026-12-01.*8 incidents per monitored hour/ });
  await value.press('Enter');
  await expect(value).toBeFocused();
  await page.getByText('View trend data', { exact: true }).press('Enter');
  await expect(page.getByRole('table', { name: 'Trend exact values' }).getByRole('cell', { name: '8 incidents per monitored hour' })).toBeVisible();
  await page.getByRole('radio', { name: 'Warnings per monitored hour' }).press('Space');
  await expect(page.getByRole('table', { name: 'Trend exact values' }).getByRole('cell', { name: '4 warnings per monitored hour' })).toBeVisible();

  await page.getByRole('radio', { name: 'Last 7 days' }).press('Space');
  await page.getByRole('checkbox', { name: 'Drowsiness' }).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Updating' })).toContainText('Last 7 days');
  await expect(snapshot).toContainText('Last 30 days');
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await expect(snapshot).toContainText('Last 30 days');
  release();
  await expect(snapshot).toContainText('Last 30 days');

  const sessions = page.getByRole('group', { name: 'Sessions', exact: true });
  await sessions.getByText('All eligible sessions', { exact: true }).press('Enter');
  await sessions.getByRole('checkbox').nth(0).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(page.getByText('Choose at least 2 sessions to compare.')).toBeVisible();
  for (const count of [2, 3, 4]) {
    await sessions.getByRole('checkbox').nth(count - 1).press('Space');
    await page.getByRole('button', { name: 'Apply' }).press('Enter');
    await expect(page.getByRole('table', { name: 'Selected session metrics' }).getByRole('link',
      { name: /Open session detail/ })).toHaveCount(count);
  }
  await sessions.getByRole('checkbox').nth(4).press('Space');
  await expect(page.getByText('Up to 4 sessions can be compared. Remove a session to make room.')).toBeVisible();

  deleted = options[0].sessionId;
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(page.getByText(/no longer available/).first()).toBeVisible();
  await expect(page.getByRole('table', { name: 'Selected session metrics' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove unavailable selections' }).press('Enter');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(page.getByRole('table', { name: 'Selected session metrics' }).getByRole('link',
    { name: /Open session detail/ })).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const detailLink = page.getByRole('table', { name: 'Selected session metrics' }).getByRole('link',
    { name: /Open session detail/ }).first();
  await detailLink.press('Enter');
  await expect(page).toHaveURL(/\/account\/detail\?session=/);
  await page.goBack();
  await expect(detailLink).toBeFocused();
  await expect(snapshot).toContainText('3 selected sessions');

  await page.getByRole('radio', { name: 'Custom range' }).press('Space');
  await page.getByLabel('From', { exact: true }).fill('2026-12-03');
  await page.getByLabel('Through', { exact: true }).fill('2026-12-03');
  await expect(page.getByText(/outside date range/i)).toHaveCount(2);
  await page.getByRole('button', { name: 'Remove unavailable selections' }).press('Enter');
  if (!await sessions.locator('details').evaluate(node => node instanceof HTMLDetailsElement && node.open)) await sessions.locator('summary').press('Enter');
  await expect(sessions.getByRole('checkbox')).toHaveCount(1);
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(page.getByText('Choose at least 2 sessions to compare.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await page.getByRole('radio', { name: 'All available history' }).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(snapshot).toContainText('All available history');

  await installAnalysisAccount(page, { accountId: 'overview-driver-b' });
  await page.evaluate(({ userId, sessionId, token }) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail: { userId, sessionId, token } }));
  }, driverB);
  await expect(page.getByRole('table', { name: 'Selected session metrics' })).toHaveCount(0);
  await expect(sessions.getByRole('checkbox')).toHaveCount(0);
});
