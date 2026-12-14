import { expect, test, type Page, type Route } from '@playwright/test';
import { corsHeaders, installAnalysisAccount, respondToPreflight, signInFixture } from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const api = 'https://accounts.example.test/api/v1';
const reportId = 'report-snapshot-1';

type Json = Record<string, unknown>;

function row(jobId: string, state: string, extra: Json = {}) {
  return {
    job: { jobId, state, reasonCode: null, updatedAt: '2026-11-25T11:42:00Z' },
    reportId: state === 'ready' ? reportId + '-' + jobId : null,
    kind: 'session', createdAt: '2026-11-25T11:42:00Z', expiresAt: null, ...extra,
  };
}

const mixedRows = [
  row('job-queued', 'queued'),
  row('job-processing', 'processing', { kind: 'personalTrend', createdAt: '2026-11-25T10:18:00Z' }),
  row('job-ready', 'ready', { kind: 'personalTrend', createdAt: '2026-11-24T17:30:00Z' }),
  row('job-revision', 'revisionRequired', { createdAt: '2026-11-23T09:05:00Z' }),
  { ...row('job-blocked', 'blocked', { createdAt: '2026-11-22T09:05:00Z' }),
    job: { jobId: 'job-blocked', state: 'blocked', reasonCode: 'revoked', updatedAt: '2026-11-22T09:05:00Z' } },
  row('job-failed', 'failed', { createdAt: '2026-11-21T09:05:00Z' }),
  row('job-expired', 'expired', { createdAt: '2026-11-20T09:05:00Z' }),
  row('job-withdrawn', 'withdrawn', { createdAt: '2026-11-19T09:05:00Z' }),
];

const snapshot = {
  reportId, kind: 'personalTrend', title: 'Alert patterns across your synthetic drives',
  createdAt: '2026-11-17T07:00:00Z', expiresAt: '2026-12-17T07:00:00Z', version: '2',
  templateVersion: 'trend-template-1', inputVersion: 'report-input-1',
  scope: { from: '2026-11-03', through: '2026-11-16', timeZone: 'Africa/Cairo' },
  findings: [{
    claim: 'Synthetic coverage stayed above the review threshold.',
    evidenceIds: ['evidence-1'],
    figures: [{
      label: 'Mean usable coverage', method: 'Mean of per-session usable coverage.',
      metric: { status: 'ready', value: 0.82, unit: 'ratio', sampleSize: 2, denominator: 2, reason: null },
      provenance: { inputRevision: 'synthetic-trend-1', methodVersion: 'method-1', analysisVersion: 'analysis-1', observationUnit: 'session' },
      denominatorUnit: 'sessions', sourceSessionIds: ['session-a'],
    }],
  }],
  sources: [{ label: 'Selected controlled session', sessionId: 'session-a', inputRevision: 'synthetic-trend-1', methodVersion: 'method-1' }],
  limitations: ['Figures describe recorded synthetic driving only.'],
  benchmark: {
    releaseId: '2026.10', scope: 'held-out synthetic sample', datasetVersion: 'dataset-1',
    falseWarningsPerHour: { status: 'ready', value: 1.2, unit: 'false warnings/h' },
    classes: [{ behavior: 'drowsiness', precision: { status: 'ready', value: 0.9, unit: 'ratio' } }],
    limitations: ['Benchmark conditions may differ from your sessions.'],
  },
};

async function json(page: Page, url: string | RegExp, respond: (route: Route) => Promise<void> | void) {
  await page.route(url, route => route.request().method() === 'OPTIONS' ? respondToPreflight(route) : respond(route));
}

test.beforeEach(async ({ page }) => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'pen-reports');
  await installAnalysisAccount(page, { accountId: 'pen-reports' });
});

test('D17 mixed reports use Pen status cues, staggered rows and the MCP authoring card', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let pageTwo = 0;
  await json(page, /\/api\/v1\/reports\?limit=25(&cursor=.*)?$/, route => {
    if (route.request().url().includes('cursor=')) {
      pageTwo += 1;
      return pageTwo === 1
        ? route.fulfill({ headers: corsHeaders, status: 503, json: {} })
        : route.fulfill({ headers: corsHeaders, json: { items: [row('job-older', 'ready', { createdAt: '2026-11-01T08:00:00Z' })], nextCursor: null } });
    }
    return route.fulfill({ headers: corsHeaders, json: { items: mixedRows, nextCursor: 'cursor-2' } });
  });
  await page.goto(origin + '/account/reports');

  const nav = page.getByRole('navigation', { name: 'Driver workspace' });
  await expect(nav.getByRole('link', { name: 'Reports' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 1, name: 'Reports' })).toHaveCSS('font-size', '52px');
  const statuses = page.locator('.report-status');
  await expect(statuses).toHaveText(['Queued', 'Processing', 'Ready to review', 'Needs revision',
    'Publication blocked', 'Generation failed', 'Expired', 'Withdrawn']);
  await expect(page.locator('[data-job="job-ready"] .report-status')).toHaveCSS('color', 'rgb(171, 255, 132)');
  await expect(page.locator('[data-job="job-withdrawn"] .report-status')).toHaveCSS('color', 'rgb(187, 186, 166)');
  await expect(page.locator('[data-job="job-failed"] .report-status')).toHaveCSS('color', 'rgb(255, 172, 92)');
  const arc = page.locator('[data-job="job-processing"] svg[role=status] circle');
  await expect(arc).toHaveCSS('stroke', 'rgb(0, 186, 226)');
  await expect(arc).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.report-status svg[role=status]')).toHaveCount(1);
  await expect(page.locator('[data-job="job-blocked"]')).toContainText('Authorize the agent again in Connections.');
  await expect(page.locator('[data-job="job-blocked"]').getByRole('link', { name: 'Open Connections' })).toBeVisible();
  await expect(page.locator('[data-job="job-queued"]').getByRole('link')).toHaveCount(0);
  // Ended reports keep only their lifecycle status.
  await expect(page.locator('[data-job="job-withdrawn"] .report-name')).toHaveText('Report');
  await expect(page.locator('[data-job="job-expired"] time')).toHaveCount(0);

  const help = page.getByRole('button', { name: 'How reports work' });
  await expect(help).toHaveAttribute('aria-expanded', 'false');
  await help.press('Enter');
  await expect(help).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('For corrections or a new version, ask the agent in your external client.')).toBeVisible();
  await expect(page.locator('.reports-authoring')).toHaveCSS('background-color', 'rgb(25, 28, 25)');
  await help.press('Enter');

  await expectPenLayout(page, page.locator('.entry'), info);

  await page.getByRole('button', { name: 'Load more reports' }).press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'Couldn’t load more reports' })).toBeVisible();
  await expect(page.locator('[data-job]')).toHaveCount(8);
  await page.getByRole('button', { name: 'Retry' }).press('Enter');
  await expect(page.locator('[data-job]')).toHaveCount(9);
  await expect(page.getByRole('button', { name: 'Load more reports' })).toHaveCount(0);
});

test('D17 processing rows animate the compact arc when motion is allowed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await json(page, api + '/reports?limit=25', route =>
    route.fulfill({ headers: corsHeaders, json: {
      items: [row('job-processing', 'processing'), row('job-future', 'archivedByServer')], nextCursor: null,
    } }));
  await page.goto(origin + '/account/reports');
  const arc = page.locator('[data-job="job-processing"] svg[role=status] circle');
  await expect(arc).toHaveCSS('animation-duration', '1s');
  await expect(page.locator('.reports-rows li').first()).toHaveCSS('opacity', '1');
  await expect(page.locator('[data-job="job-future"] .report-status')).toHaveText('Status unavailable');
});

test('D17 first use, loading, read failure and access-removed states match Pen', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let calls = 0;
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await json(page, api + '/reports?limit=25', async route => {
    calls += 1;
    if (calls === 1) {
      await held;
      return route.fulfill({ headers: corsHeaders, status: 500, json: {} });
    }
    if (calls === 2) return route.fulfill({ headers: corsHeaders, json: { items: [row('job-a', 'ready')], nextCursor: null } });
    return route.fulfill({ headers: corsHeaders, json: { items: [], nextCursor: null } });
  });
  await page.goto(origin + '/account/reports');
  await expect(page.getByRole('status').filter({ hasText: 'Loading reports…' })).toBeVisible();
  await expect(page.locator('.reports-placeholder')).toHaveCount(3);
  await page.screenshot({ path: info.outputPath('d17-loading.png'), fullPage: true });
  release();

  await expect(page.getByRole('alert').filter({ hasText: 'Couldn’t load reports' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).press('Enter');
  await expect(page.locator('[data-job="job-a"]')).toBeVisible();

  // Window focus rechecks the list; a row that disappears announces the access change.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: 'No reports available' })).toBeVisible();
  await expect(page.locator('.reports-message')).toHaveText('A report is no longer available.');
  await expect(page.locator('p[role=status][aria-live=polite]')).toContainText('A report is no longer available.');
  await expect(page.getByRole('link', { name: 'Open Connections' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'How reports work' })).toHaveCount(0);
  await expectPenLayout(page, page.locator('.entry'), info);
});

test('D18 continuous report, evidence and independent PDF and Word exports', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await json(page, api + '/reports?limit=25', route => route.fulfill({ headers: corsHeaders, json: {
    items: [{ ...row('job-ready', 'ready'), reportId }], nextCursor: null,
  } }));
  await json(page, api + '/reports/' + reportId, route => route.fulfill({ headers: corsHeaders, json: snapshot }));
  const statusPolls: Record<string, number> = { pdf: 0, docx: 0 };
  const starts: Record<string, number> = { pdf: 0, docx: 0 };
  await json(page, api + '/reports/' + reportId + '/exports', async route => {
    const format = route.request().postDataJSON().format as 'pdf' | 'docx';
    starts[format] += 1;
    expect(route.request().headers()['idempotency-key']).toBeTruthy();
    await route.fulfill({ headers: corsHeaders, status: 202, json: {
      exportId: 'export-' + format, format, statusPath: '/api/v1/reports/' + reportId + '/exports/export-' + format,
      job: { jobId: 'export-job-' + format, state: 'queued', updatedAt: snapshot.createdAt, reasonCode: null },
    } });
  });
  await json(page, new RegExp('/api/v1/reports/' + reportId + '/exports/export-(pdf|docx)$'), route => {
    const format = route.request().url().endsWith('pdf') ? 'pdf' : 'docx';
    statusPolls[format] += 1;
    const job = { jobId: 'export-job-' + format, updatedAt: snapshot.createdAt, reasonCode: null };
    if (format === 'docx') {
      return route.fulfill({ headers: corsHeaders, json: { format, job: { ...job, state: 'failed' }, download: null } });
    }
    return route.fulfill({ headers: corsHeaders, json: statusPolls.pdf < 3
      ? { format, job: { ...job, state: 'processing' }, download: null }
      : { format, job: { ...job, state: 'ready' }, download: {
        path: '/api/v1/reports/' + reportId + '/exports/export-pdf/download', expiresAt: '2026-11-17T07:05:00Z',
      } } });
  });
  const pdfBytes = Buffer.from('%PDF-1.7\n% synthetic fixture\n');
  await json(page, api + '/reports/' + reportId + '/exports/export-pdf/download', route => route.fulfill({
    headers: { ...corsHeaders, 'content-type': 'application/pdf', 'content-length': String(pdfBytes.length) }, body: pdfBytes,
  }));

  await page.goto(origin + '/account/reports');
  await page.locator('[data-job="job-ready"]').getByRole('link', { name: /Review report/ }).press('Enter');
  await expect(page).toHaveURL(/\/account\/report\?id=/);
  await expect(page.getByRole('heading', { level: 2, name: snapshot.title })).toBeVisible();
  await expect(page.getByText('Personal trend report · Version 2')).toBeVisible();
  const outline = page.getByRole('navigation', { name: 'On this report' });
  await expect(outline.getByRole('link')).toHaveText(['Findings', 'Methods', 'Sources', 'Limitations', 'Benchmark summary']);
  await expect(outline.getByRole('link', { name: 'Findings' })).toHaveAttribute('aria-current', 'location');
  await expect(page.locator('.report-figure-value')).toHaveCSS('color', 'rgb(171, 255, 132)');
  await expect(page.locator('.report-callout[data-tone=validated]')).toContainText('approved sources');
  await expect(page.locator('.report-callout[data-tone=limits]')).toContainText('recorded synthetic driving only');
  await expect(page.getByRole('table', { name: 'Benchmark by behavior' })).toBeVisible();

  const evidence = page.getByRole('button', { name: 'Show evidence for finding 1' });
  await evidence.press('Enter');
  await expect(page.getByRole('button', { name: 'Hide evidence for finding 1' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('synthetic-trend-1').first()).toBeVisible();
  await page.getByRole('link', { name: 'View source: Selected controlled session' }).press('Enter');
  await expect(page).toHaveURL(/#report-source-1$/);
  await page.getByRole('button', { name: 'Hide evidence for finding 1' }).press('Enter');

  const exportMenu = page.getByRole('button', { name: 'Export', exact: true });
  await expect(exportMenu).toHaveCSS('background-color', 'rgb(255, 252, 225)');
  await exportMenu.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Export PDF' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(exportMenu).toBeFocused();
  await exportMenu.press('Enter');
  await page.getByRole('menuitem', { name: 'Export PDF' }).press('Enter');
  const pdfGroup = page.getByRole('group', { name: 'PDF export' });
  const wordGroup = page.getByRole('group', { name: 'Word export' });
  await expect(pdfGroup.getByRole('status').filter({ hasText: 'Preparing PDF…' })).toBeVisible();
  await expect(pdfGroup.locator('svg[role=status] circle')).toHaveCSS('stroke', 'rgb(0, 186, 226)');
  // A second PDF request while one is preparing is ignored; focus returns to Export.
  await exportMenu.press('Enter');
  await page.getByRole('menuitem', { name: 'Export PDF' }).press('Enter');
  await expect(exportMenu).toBeFocused();
  await exportMenu.press('Enter');
  await page.getByRole('menuitem', { name: 'Export Word (.docx)' }).press('Enter');
  await expect(wordGroup.getByRole('status').filter({ hasText: 'Couldn’t prepare Word document' })).toBeVisible();
  await expect(wordGroup.getByText('Your report is still available.')).toBeVisible();
  await expect(wordGroup.getByRole('button', { name: 'Retry Word export' })).toBeVisible();
  await expect(pdfGroup.getByRole('status').filter({ hasText: 'PDF ready to download' })).toBeVisible({ timeout: 10_000 });
  await expect(pdfGroup.locator('svg[role=status]')).toHaveCount(0);
  expect(starts).toEqual({ pdf: 1, docx: 1 });

  const download = page.waitForEvent('download');
  await pdfGroup.getByRole('button', { name: 'Download PDF' }).press('Enter');
  expect((await download).suggestedFilename()).toBe('rafiq-report.pdf');
  await expect(pdfGroup.getByRole('status').filter({ hasText: 'Download started' })).toBeVisible();
  await expect(pdfGroup.getByText('Your browser shows the transfer progress.')).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);

  await page.getByRole('link', { name: 'Back to reports' }).first().press('Enter');
  await expect(page.locator('[data-job="job-ready"]').getByRole('link', { name: /Review report/ })).toBeFocused();
});

test('D18 loading, read failure, offline, expired and withdrawn states keep safe recovery', async ({ page, context }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let mode: 'hold' | 'offline' | 'ok' | 'expired' | 'withdrawn' = 'hold';
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await json(page, api + '/reports/' + reportId, async route => {
    if (mode === 'hold') {
      await held;
      return route.fulfill({ headers: corsHeaders, status: 500, json: {} });
    }
    if (mode === 'offline') return route.abort('internetdisconnected');
    if (mode === 'expired' || mode === 'withdrawn') {
      return route.fulfill({ headers: corsHeaders, status: 404, json: { code: 'report_' + mode } });
    }
    return route.fulfill({ headers: corsHeaders, json: snapshot });
  });
  await page.goto(origin + '/account/report?id=' + reportId);
  const scanner = page.getByRole('status', { name: 'Loading report…' });
  await expect(scanner).toBeVisible();
  await expect(scanner).toHaveCSS('background-image', /scanner-still\.png/);
  await page.screenshot({ path: info.outputPath('d18-loading.png'), fullPage: true });
  release();
  await expect(page.getByRole('heading', { name: 'Couldn’t load report' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Try again to open the report.' })).toBeVisible();

  mode = 'offline';
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Retry' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible();
  await expect(page.getByText('Reconnect to load the report.')).toBeVisible();
  await page.screenshot({ path: info.outputPath('d18-offline.png'), fullPage: true });
  // Reconnecting retries automatically.
  mode = 'ok';
  await context.setOffline(false);
  await expect(page.getByRole('heading', { level: 2, name: snapshot.title })).toBeVisible();

  // Returning to the tab revalidates: a withdrawn source closes the snapshot and its export controls.
  mode = 'withdrawn';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: 'Report withdrawn' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open Connections' })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);

  mode = 'expired';
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Report expired' })).toBeFocused();
  await expect(page.getByText('Hosted access to this report has ended.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to reports' })).toBeVisible();
});

test('D18 expired export links recover per format and reflow at 390 and 320', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await json(page, api + '/reports/' + reportId, route => route.fulfill({ headers: corsHeaders, json: snapshot }));
  await json(page, api + '/reports/' + reportId + '/exports', route => route.fulfill({ headers: corsHeaders, json: {
    exportId: 'export-pdf', format: 'pdf',
    job: { jobId: 'export-job-pdf', state: 'ready', updatedAt: snapshot.createdAt, reasonCode: null },
    download: { path: '/api/v1/reports/' + reportId + '/exports/export-pdf/download', expiresAt: '2026-11-17T07:05:00Z' },
  } }));
  await json(page, api + '/reports/' + reportId + '/exports/export-pdf/download', route =>
    route.fulfill({ headers: corsHeaders, status: 404, json: { code: 'resource_unavailable' } }));
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(origin + '/account/report?id=' + reportId);
  const toggle = page.getByRole('button', { name: 'On this report' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('navigation', { name: 'On this report' }).getByRole('link')).toHaveCount(0);
  await toggle.press('Enter');
  await expect(page.getByRole('navigation', { name: 'On this report' }).getByRole('link')).toHaveCount(5);

  await page.getByRole('button', { name: 'Export', exact: true }).press('Enter');
  await page.getByRole('menuitem', { name: 'Export PDF' }).press('Enter');
  const pdfGroup = page.getByRole('group', { name: 'PDF export' });
  await pdfGroup.getByRole('button', { name: 'Download PDF' }).press('Enter');
  await expect(pdfGroup.getByRole('status').filter({ hasText: 'PDF download link expired' })).toBeVisible();
  await expect(pdfGroup.getByText('Request a fresh link for this report.')).toBeVisible();
  await expect(pdfGroup.getByRole('button', { name: 'Get new PDF link' })).toHaveCSS('border-top-color', 'rgb(0, 186, 226)');
  await expect(pdfGroup.getByRole('button', { name: 'Get new PDF link' })).toBeFocused();
  await expect(page.getByRole('group', { name: 'Word export' }).getByRole('status')).toHaveText('');

  await page.getByRole('link', { name: 'Skip to report' }).focus();
  await expect(page.getByRole('link', { name: 'Skip to report' })).toBeInViewport();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('d18-reflow-' + width + '.png'), fullPage: true });
  }
});
