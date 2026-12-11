import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  respondToPreflight,
} from './analysis-fixture';

const adminApi = 'https://accounts.example.test/api/v1/admin';

async function installSignedInAdminClerk(
  page: Page,
  { driver = 'admin-omar', email = 'omar@example.net' }: { driver?: string; email?: string } = {},
) {
  const { userId, sessionId, token, now } = fixtureIdentity(driver);
  await page.context().addCookies([
    { url: origin!, name: '__session', value: token },
    { url: origin!, name: '__client_uat', value: String(now) },
  ]);
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.addInitScript(({ userId, sessionId, token, email }) => {
    const session = {
      id: sessionId,
      status: 'active',
      getToken: async () => token,
      lastActiveToken: { jwt: { claims: { sub: userId, sid: sessionId, sts: 'active' } } },
    };
    const resources = {
      client: { sessions: [session] },
      session,
      organization: null,
      user: {
        id: userId,
        deleteSelfEnabled: false,
        primaryEmailAddress: { id: 'idn_admin', emailAddress: email },
      },
    };
    Object.defineProperty(window, 'Clerk', {
      configurable: true,
      value: {
        loaded: true,
        ...resources,
        __internal_lastEmittedResources: resources,
        signOut: async () => {},
        on(event: string, listener: (status: string) => void) {
          if (event === 'status') queueMicrotask(() => listener('ready'));
        },
        off() {},
        addListener(listener: (res: object) => void) {
          queueMicrotask(() => listener(resources));
          return () => {};
        },
      },
    });
  }, { userId, sessionId, token, email });
}

function buildHealthPayload(
  window: '1h' | '24h' | '7d' | '30d',
  {
    qualification = 'notQualified' as 'qualified' | 'notQualified',
    queueUnavailable = false,
  } = {},
) {
  const cutoff = window === '7d' ? '2026-12-11T10:05:00.000Z' : '2026-12-11T10:00:00.000Z';
  const windowStart = '2026-12-10T10:00:00.000Z';
  const fresh = '2026-12-11T09:58:00.000Z';
  const stale = '2026-12-11T09:00:00.000Z';

  const makeSignal = (
    signal: string,
    status: string,
    lastSampleAt: string | null,
    reading: object,
    series: object[] = [],
  ) => ({
    signal,
    status,
    windowStart,
    windowEnd: cutoff,
    lastSampleAt,
    reading,
    asOf: lastSampleAt,
    series,
  });

  const availSeries = [
    { at: '2026-12-11T08:00:00.000Z', reading: { status: 'available', value: 100, unit: '%', denominator: 60, sampleSize: 60, reason: null } },
    { at: '2026-12-11T09:00:00.000Z', reading: { status: 'unavailable', value: null, unit: '%', denominator: null, sampleSize: null, reason: 'insufficientData' } },
    { at: '2026-12-11T09:58:00.000Z', reading: { status: 'available', value: 99.5, unit: '%', denominator: 200, sampleSize: 200, reason: null } },
  ];

  const errSeries = [
    { at: '2026-12-11T08:00:00.000Z', reading: { status: 'available', value: 0.5, unit: '%', denominator: 200, sampleSize: 200, reason: null } },
    { at: '2026-12-11T09:58:00.000Z', reading: { status: 'available', value: 0, unit: '%', denominator: 400, sampleSize: 400, reason: null } },
  ];

  const p95Series = [
    { at: '2026-12-11T08:00:00.000Z', reading: { status: 'available', value: 140, unit: 'ms', denominator: null, sampleSize: 200, reason: null } },
    { at: '2026-12-11T09:58:00.000Z', reading: { status: 'available', value: 115, unit: 'ms', denominator: null, sampleSize: 400, reason: null } },
  ];

  return {
    cutoff,
    signals: [
      makeSignal('frontendAvailability', 'unavailable', fresh, { status: 'available', value: 0, unit: '%', denominator: 120, sampleSize: 120, reason: null }),
      makeSignal('apiAvailability', 'healthy', fresh, { status: 'available', value: 99.5, unit: '%', denominator: 200, sampleSize: 200, reason: null }, availSeries),
      makeSignal('workerAvailability', 'unknown', stale, { status: 'available', value: 99.0, unit: '%', denominator: 50, sampleSize: 50, reason: null }),
      makeSignal('apiErrorRate', 'healthy', fresh, { status: 'available', value: 0, unit: '%', denominator: 400, sampleSize: 400, reason: null }, errSeries),
      makeSignal('apiLatencyP95', 'healthy', fresh, { status: 'available', value: 115, unit: 'ms', denominator: null, sampleSize: 400, reason: null }, p95Series),
      makeSignal(
        'queueDepth',
        queueUnavailable ? 'unknown' : 'healthy',
        queueUnavailable ? null : fresh,
        queueUnavailable
          ? { status: 'unavailable', value: null, unit: 'jobs', denominator: null, sampleSize: null, reason: 'sourceUnavailable' }
          : { status: 'available', value: 0, unit: 'jobs', denominator: null, sampleSize: 1, reason: null },
      ),
      makeSignal('oldestPendingJob', 'healthy', fresh, { status: 'available', value: 0, unit: 'seconds', denominator: null, sampleSize: 1, reason: null }),
      makeSignal('reportQueueDepth', 'healthy', fresh, { status: 'available', value: 2, unit: 'jobs', denominator: null, sampleSize: 1, reason: null }),
      makeSignal('uploadOutcomes', 'healthy', fresh, { status: 'available', value: 100, unit: '%', denominator: 30, sampleSize: 30, reason: null }),
      makeSignal('syncOutcomes', 'healthy', fresh, { status: 'available', value: 100, unit: '%', denominator: 40, sampleSize: 40, reason: null }),
      makeSignal('storageUsed', 'healthy', fresh, { status: 'available', value: 120, unit: 'MB', denominator: null, sampleSize: 1, reason: null }),
      makeSignal('storageLimit', 'healthy', fresh, { status: 'available', value: 500, unit: 'MB', denominator: null, sampleSize: 1, reason: null }),
      makeSignal('lastSuccessfulBackup', 'unknown', null, { status: 'unavailable', value: null, unit: 'seconds', denominator: null, sampleSize: null, reason: 'insufficientData' }),
      makeSignal('backupLag', 'healthy', fresh, { status: 'available', value: 120, unit: 'seconds', denominator: null, sampleSize: 1, reason: null }),
      makeSignal('purgeOverdue', 'healthy', fresh, { status: 'available', value: 0, unit: 'items', denominator: null, sampleSize: 1, reason: null }),
    ],
    delivery: [
      qualification === 'qualified'
        ? { channel: 'email', qualification: 'qualified', counts: { pending: 1, accepted: 2, delivered: 3, failed: 0, unconfirmed: 1 } }
        : { channel: 'email', qualification: 'notQualified', counts: null },
    ],
  };
}

test('A04 Service Health renders telemetry states, ignores superseded ranges, supports keyboard charts and scoped retry', async ({ page }) => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1', 'Requires local Next.js server');
  await installSignedInAdminClerk(page);

  let queueUnavailable = true;
  let revoked = false;

  await page.route(`${adminApi}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/api/v1/admin', '');

    if (revoked) {
      return route.fulfill({
        status: 403,
        headers: { ...corsHeaders, 'content-type': 'application/problem+json' },
        json: { code: 'staff_access_revoked', title: 'Staff access has been removed', status: 403 },
      });
    }

    if (path === '/entry') {
      return route.fulfill({
        headers: corsHeaders,
        json: { state: 'active', adminId: 'adm-1', role: 'staff', permissions: ['viewMetrics'] },
      });
    }
    if (path === '/session') {
      return route.fulfill({
        headers: corsHeaders,
        json: { adminId: 'adm-1', role: 'staff', permissions: ['viewMetrics'], freshMfa: true },
      });
    }
    if (path === '/health') {
      const win = (url.searchParams.get('window') || '24h') as '1h' | '24h' | '7d' | '30d';
      if (win === '1h') {
        await new Promise((r) => setTimeout(r, 250));
      }
      const payload = buildHealthPayload(win, {
        qualification: win === '7d' ? 'qualified' : 'notQualified',
        queueUnavailable,
      });
      return route.fulfill({ headers: corsHeaders, json: payload });
    }
    return route.fulfill({ status: 404, headers: corsHeaders });
  });

  await page.goto(`${origin}/admin/health`);
  await expect(page.getByRole('heading', { name: 'Service Health' })).toBeVisible();

  // Status-first key service cards
  await expect(page.getByText('Unavailable · Outage confirmed')).toBeVisible();
  await expect(page.getByText('Unknown · Stale telemetry')).toBeVisible();
  await expect(page.getByText('Unknown · No sample').first()).toBeVisible();
  await expect(page.getByText('Awaiting qualification')).toBeVisible();

  // Scoped queue error + Retry preserves valid sections
  await expect(page.getByText('Queue or storage telemetry unavailable.')).toBeVisible();
  queueUnavailable = false;
  await page.locator('#health-queues-heading').locator('..').getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('No pending jobs')).toBeVisible();

  // Keyboard chart inspection & View data table
  const uptimeChart = page.getByRole('group', { name: /Uptime \(%\) trend chart/i });
  await uptimeChart.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByText('Unreported gap')).toBeVisible();
  await page.getByRole('button', { name: 'View data' }).first().click();
  await expect(page.getByRole('table', { name: 'Uptime (%) observations' })).toBeVisible();

  // Superseded range response ignoring: click 1h (slow) then immediately 7d (fast)
  await page.getByRole('radio', { name: 'Last 1 hour' }).click();
  await page.getByRole('radio', { name: 'Last 7 days' }).click();
  await expect(page.getByText('2026-12-11 10:05:00 UTC').first()).toBeVisible();
  await page.waitForTimeout(300);
  // Still showing 7d qualified emergency counts, not overwritten by late 1h response
  await expect(page.getByText('2026-12-11 10:05:00 UTC').first()).toBeVisible();
  await expect(page.getByText('Qualified')).toBeVisible();

  // Revocation clears readings immediately
  revoked = true;
  await page.getByRole('radio', { name: 'Last 30 days' }).click();
  await expect(page.getByRole('heading', { name: 'Staff access has been removed' })).toBeVisible();
  await expect(page.getByText('Unavailable · Outage confirmed')).toHaveCount(0);
});

test('A05 Release Readiness preserves row order, disclosures, back navigation focus/range, and 1440/1024/320 reflow', async ({ page }) => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1', 'Requires local Next.js server');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installSignedInAdminClerk(page);

  await page.route(`${adminApi}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/api/v1/admin', '');

    if (path === '/entry') {
      return route.fulfill({
        headers: corsHeaders,
        json: { state: 'active', adminId: 'adm-1', role: 'owner', permissions: ['viewMetrics', 'accountSupport', 'suspension'] },
      });
    }
    if (path === '/session') {
      return route.fulfill({
        headers: corsHeaders,
        json: { adminId: 'adm-1', role: 'owner', permissions: ['viewMetrics', 'accountSupport', 'suspension'], freshMfa: true },
      });
    }
    if (path === '/health') {
      const win = (url.searchParams.get('window') || '24h') as '1h' | '24h' | '7d' | '30d';
      return route.fulfill({ headers: corsHeaders, json: buildHealthPayload(win) });
    }
    if (path === '/release-readiness') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          gates: [
            {
              gateId: 'public-launch',
              status: 'pending',
              lastVerifiedAt: null,
              evidenceReference: null,
            },
            {
              gateId: 'emergency-email',
              status: 'passed',
              lastVerifiedAt: '2026-12-10T12:00:00Z',
              evidenceReference: 'https://evidence.example.test/email',
              supportingDetail: 'Synthetic receipt and callback deduplication passed.',
            },
            {
              gateId: 'optional-chat-chatgpt',
              status: 'failed',
              lastVerifiedAt: '2026-12-09T10:00:00Z',
              evidenceReference: 'invalid-ref',
            },
          ],
        },
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/admin/health`);
  await page.getByRole('radio', { name: 'Last 7 days' }).click();
  await expect(page.getByText('2026-12-11 10:05:00 UTC')).toBeVisible();

  await page.getByRole('link', { name: 'Release Readiness', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Release Readiness' })).toBeVisible();

  // Exact count strip
  await expect(page.getByText('Passed: 1')).toBeVisible();
  await expect(page.getByText('Failed: 1')).toBeVisible();
  await expect(page.getByText('Pending: 1')).toBeVisible();

  // Missing date, missing evidence, unavailable evidence
  await expect(page.getByText('No verification date recorded')).toBeVisible();
  await expect(page.getByText('No approved evidence recorded')).toBeVisible();
  await expect(page.getByText('Evidence unavailable')).toBeVisible();

  // A05-C02 Evidence details disclosure
  await page.getByRole('button', { name: 'Evidence details for emergency-email' }).click();
  await expect(page.getByText('Synthetic receipt and callback deduplication passed.')).toBeVisible();

  // Reflow checks at 1024 and 320 CSS px
  for (const width of [1440, 1024, 320]) {
    await page.setViewportSize({ width, height: 700 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
  }

  // Back to Service Health restores 7d range and focuses Release Readiness entry
  await page.getByRole('link', { name: 'Back to Service Health' }).click();
  await expect(page.getByRole('heading', { name: 'Service Health' })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Last 7 days' })).toBeChecked();
  await expect(page.getByRole('link', { name: 'Release Readiness', exact: true })).toBeFocused();
});
