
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

test('D09 applies keyboard filters, keeps exact chart values, and recovers comparisons', async ({ page }) => {
  const token = await signInFixture(page, 'overview-a');
  await installAnalysisAccount(page);
  const driverB = fixtureIdentity('overview-b');
  let deleted = '';
  let pauseSevenDays = true;
  let compatibleVersions = true;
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
    const behaviors = common.scope.behaviors as string[];
    const dayMs = 86_400_000;
    const dayLabel = (time: number) => new Date(time).toISOString().slice(0, 10);
    const priorBounds = { from: dayLabel(2 * Date.parse(from) - Date.parse(through) - dayMs),
      through: dayLabel(Date.parse(from) - dayMs) };
    const withhold = scope.range.kind === 'allHistory' ? 'noPriorWindow' : scope.sessionIds?.length ? 'priorNoSessions'
      : !compatibleVersions ? 'versionsUnverified' : scope.range.kind === 'last7Days' ? 'priorLowCoverage' : null;
    const priorKpis = withhold === 'priorNoSessions'
      ? { sessions: 0, monitoredMs: 0, usableMs: 0, observableSessions: 0, incidents: null, warnings: null,
        incidentRate: null, warningRate: null, behaviorMs: null, behaviorShare: null, coverage: null }
      : { ...metrics, incidents: 0, warnings: 0, incidentRate: 0, warningRate: 0, behaviorMs: 0, behaviorShare: 0,
        ...(withhold === 'priorLowCoverage' ? { coverage: 0.89, usableMs: 801000 } : {}) };
    const result = { kpis: { ...metrics, sessions: selected.length },
      trend: [{ ...metrics, from: '2026-12-01', through: '2026-12-01' }],
      behaviors: behaviors.map(behavior => behavior === 'drowsiness'
        ? { behavior, usableMs: 900000, coverage: 1, eligibleSessions: 1,
          detectedSessions: 1, sessionShare: 1, count: 2, durationMs: 20000 }
        : behavior === 'phoneUse' ? { behavior, usableMs: 900000, coverage: 1, eligibleSessions: 2,
          detectedSessions: 1, sessionShare: 0.5, count: 1, durationMs: 30000 }
        : { behavior, usableMs: 0, coverage: 0, eligibleSessions: 0,
          detectedSessions: 0, sessionShare: null, count: null, durationMs: null }),
      overlaps: behaviors.flatMap((left, index) => behaviors.slice(index + 1).map(right => {
        const observed = left === 'drowsiness' && right === 'phoneUse';
        return { left, right, jointSessions: observed ? 2 : 0, incidents: observed ? 0 : null };
      })),
      bands: [0, 300000, 900000, 1800000, 3600000].map((start, index, starts) => ({
        fromMs: start, throughMs: starts[index + 1] ?? null,
        usableMs: index === 0 ? 270000 : 0, sessions: index <= 1 ? 2 : 0, incidents: index === 0 ? 2 : 0,
        observableSessions: index === 0 ? 2 : 0, monitoredMs: index === 0 ? 300000 : index === 1 ? 600000 : 0,
        coverage: index === 0 ? 0.9 : index === 1 ? 0 : null, incidentRate: index === 0 ? 24 : null,
      })),
      periodComparison: {
        prior: scope.range.kind === 'allHistory' ? null : { ...priorBounds, kpis: priorKpis },
        currentVersions: [options[0].versions],
        priorVersions: withhold === 'noPriorWindow' || withhold === 'priorNoSessions' ? []
          : [{ ...options[0].versions, model: compatibleVersions ? options[0].versions.model : 'other-model' }],
        findings: ['incidentRate', 'warningRate', 'behaviorShare'].map((metric, index) => ({
          metric, reason: withhold,
          absoluteChange: withhold ? null : [8, 4, 0.05][index],
          relativeChange: null,
        })),
      },
      comparison: scope.sessionIds?.length ? selected.map(item => ({ sessionId: item.sessionId, kpis: metrics, behaviors: [] })) : [],
      provenance: { methodVersion: 'personal-overview-v2', inputRevision: 'r1', independentRerun: true, observationUnit: 'session' } };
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

  const ranking = page.getByRole('region', { name: 'Behavior ranking' });
  await ranking.getByText('View ranking data').press('Enter');
  const exactRankings = ranking.getByRole('table', { name: 'Ranking exact values' });
  for (const [measure, first, value] of [
    ['Detection count', 'Drowsiness', '2 detections · 1 observable session'],
    ['Usable duration', 'Phone use', '30,000 ms · 2 observable sessions'],
    ['Share of eligible sessions', 'Drowsiness', '1 of 1 observable session (100% (1 ratio))'],
  ]) {
    await ranking.getByRole('radio', { name: measure }).press('Space');
    const chartItem = ranking.getByRole('list', { name: measure + ' ranking' }).getByRole('listitem').first();
    await expect(chartItem).toContainText(first);
    await expect(chartItem).toContainText(value);
    await expect(exactRankings.getByRole('row', { name: new RegExp(first) }).getByRole('cell', { name: value })).toBeVisible();
  }
  const overlap = page.getByRole('region', { name: 'Behavior overlap' });
  await expect(overlap.getByRole('definition').filter({ hasText: '0 overlaps · 2 jointly observable sessions' })).toBeVisible();
  await expect(overlap.getByRole('definition').filter({ hasText: 'Unavailable · 0 jointly observable sessions' }).first()).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(overlap.getByRole('table')).toBeVisible();
  await expect(overlap.getByRole('cell', { name: '0 overlaps · 2 jointly observable sessions' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 760 });

  const elapsed = page.getByRole('region', { name: 'Time since monitoring began' });
  await elapsed.getByText('View elapsed-time data').press('Enter');
  const listed = elapsed.getByRole('list').getByRole('listitem');
  const tabulated = elapsed.getByRole('row').filter({ has: page.getByRole('rowheader') });
  await expect(listed).toHaveCount(5);
  await expect(tabulated).toHaveCount(5);
  for (const index of [0, 1, 2, 3, 4]) {
    const rate = await tabulated.nth(index).getByRole('cell').first().innerText();
    const evidence = await tabulated.nth(index).getByRole('cell').last().innerText();
    await expect(listed.nth(index)).toContainText(rate);
    await expect(listed.nth(index)).toContainText(evidence);
  }
  const findings = page.getByRole('region', { name: 'Findings' });
  await expect(elapsed.getByRole('cell', { name: 'Unavailable · No usable observations for the selected behaviors' })).toBeVisible();
  await expect(findings.getByText('Prior period · 0 incidents per monitored hour')).toBeVisible();
  await expect(findings.getByText('Absolute change · +8 incidents per monitored hour')).toBeVisible();
  await page.setViewportSize({ width: 320, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 390, height: 760 });

  await page.getByRole('radio', { name: 'Last 7 days' }).press('Space');
  await page.getByRole('checkbox', { name: 'Drowsiness' }).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(page.getByRole('status').filter({ hasText: 'Updating' })).toContainText('Last 7 days');
  await expect(snapshot).toContainText('Last 30 days');
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await expect(snapshot).toContainText('Last 30 days');
  release();
  await expect(snapshot).toContainText('Last 30 days');
  await page.getByRole('radio', { name: 'Last 7 days' }).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(findings.getByText('Change unavailable · The prior period had less than 90% observation coverage.')).toHaveCount(3);
  await expect(findings.getByText('Selected period · 4 warnings per monitored hour')).toBeVisible();
  await expect(findings.getByText('2026-11-25 through 2026-12-01')).toBeVisible();
  compatibleVersions = false;
  await page.getByRole('checkbox', { name: 'Drowsiness' }).press('Space');
  await page.getByRole('button', { name: 'Apply' }).press('Enter');
  await expect(findings.getByText('Change unavailable · Version comparability is unverified for this measure.')).toHaveCount(3);
  await expect(findings.getByText('Prior period · 0 incidents per monitored hour')).toBeVisible();
  await overlap.getByRole('link', { name: 'Adjust behavior filters' }).press('Enter');
  await expect(page.getByRole('group', { name: 'Behaviors' })).toBeFocused();
  compatibleVersions = true;
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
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
    await expect(findings.getByText('Change unavailable · The prior period has no eligible completed sessions under the applied filters.'))
      .toHaveCount(3);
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
  await expect(findings.getByText('Change unavailable · There is no bounded prior window for this range.')).toHaveCount(3);
  await expect(findings.getByRole('heading', { name: 'Prior period' })).toHaveCount(0);

  await installAnalysisAccount(page, { accountId: 'overview-driver-b' });
  await page.evaluate(({ userId, sessionId, token }) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail: { userId, sessionId, token } }));
  }, driverB);
  await expect(page.getByRole('table', { name: 'Selected session metrics' })).toHaveCount(0);
  await expect(sessions.getByRole('checkbox')).toHaveCount(0);
});
