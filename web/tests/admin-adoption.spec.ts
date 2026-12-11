import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  respondToPreflight,
} from './analysis-fixture';

const adminApi = 'https://accounts.example.test/api/v1/admin';

test.beforeEach(() => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated local web fixture.');
});

async function installSignedInAdminClerk(
  page: Page,
  {
    driver = 'admin-metrics',
    email = 'metrics@example.net',
  }: { driver?: string; email?: string } = {},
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
    const listeners = new Set<(res: object) => void>();
    const clerk = {
      loaded: true,
      ...resources,
      __internal_lastEmittedResources: resources,
      on(event: string, listener: (status: string) => void) {
        if (event === 'status') queueMicrotask(() => listener('ready'));
      },
      off() {},
      addListener(listener: (res: object) => void) {
        listeners.add(listener);
        queueMicrotask(() => listener(resources));
        return () => listeners.delete(listener);
      },
      async signOut({ redirectUrl }: { redirectUrl: string }) {
        document.cookie = '__session=; path=/; max-age=0';
        document.cookie = '__client_uat=; path=/; max-age=0';
        window.location.assign(redirectUrl);
      },
    };
    Object.defineProperty(window, 'Clerk', {
      configurable: true,
      get: () => clerk,
      set: () => {},
    });
  }, { userId, sessionId, token, email });
}

function makeAdoptionResponse({
  from = '2026-11-01',
  through = '2026-11-30',
  cohortComplete = false,
  suppressedMiddle = true,
  expiredTotal = false,
}: {
  from?: string;
  through?: string;
  cohortComplete?: boolean;
  suppressedMiddle?: boolean;
  expiredTotal?: boolean;
} = {}) {
  return {
    timeZone: 'UTC',
    from,
    through,
    publicationRevision: 'pub-test-1',
    coverageThrough: '2026-11-30T23:59:00Z',
    cohortComplete,
    cards: {
      signups: { status: 'available', value: 40, unit: 'count', denominator: null, sampleSize: 40, reason: null },
      verified: { status: 'available', value: 25, unit: 'count', denominator: null, sampleSize: 25, reason: null },
      firstSession: { status: 'available', value: 15, unit: 'count', denominator: null, sampleSize: 15, reason: null },
      activeDrivers: expiredTotal
        ? { status: 'unavailable', value: null, unit: 'count', denominator: null, sampleSize: null, reason: 'expired' }
        : { status: 'available', value: 24, unit: 'count', denominator: null, sampleSize: 24, reason: null },
      completedSessions: { status: 'available', value: 41, unit: 'count', denominator: null, sampleSize: 41, reason: null },
    },
    funnel: {
      verificationConversion: { status: 'available', value: 0.625, unit: 'ratio', denominator: 40, sampleSize: 40, reason: null },
      firstSessionConversion: { status: 'available', value: 0.6, unit: 'ratio', denominator: 25, sampleSize: 25, reason: null },
    },
    trend: [
      {
        from: '2026-11-01',
        through: '2026-11-01',
        activeDrivers: { status: 'available', value: 10, unit: 'count', denominator: null, sampleSize: 10, reason: null },
        completedSessions: { status: 'available', value: 14, unit: 'count', denominator: null, sampleSize: 14, reason: null },
      },
      {
        from: '2026-11-02',
        through: '2026-11-02',
        activeDrivers: suppressedMiddle
          ? { status: 'suppressed', value: null, unit: 'count', denominator: null, sampleSize: null, reason: 'suppressed' }
          : { status: 'available', value: 12, unit: 'count', denominator: null, sampleSize: 12, reason: null },
        completedSessions: suppressedMiddle
          ? { status: 'suppressed', value: null, unit: 'count', denominator: null, sampleSize: null, reason: 'suppressed' }
          : { status: 'available', value: 16, unit: 'count', denominator: null, sampleSize: 16, reason: null },
      },
      {
        from: '2026-11-03',
        through: '2026-11-03',
        activeDrivers: { status: 'available', value: 14, unit: 'count', denominator: null, sampleSize: 14, reason: null },
        completedSessions: { status: 'available', value: 27, unit: 'count', denominator: null, sampleSize: 27, reason: null },
      },
    ],
  };
}

test('A06 Adoption renders cards, funnel, disconnected charts, table parity, custom dates, retry, and reflow', async ({
  page,
}) => {
  await installSignedInAdminClerk(page);
  let failNextAdoption = false;
  let customApplied = false;

  await page.route(`${adminApi}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await respondToPreflight(route);
      return;
    }
    const url = new URL(req.url());
    if (url.pathname.endsWith('/entry')) {
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          state: 'active',
          adminId: '00000000-0000-0000-0000-000000000001',
          role: 'staff',
          permissions: ['viewMetrics'],
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/session')) {
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          adminId: '00000000-0000-0000-0000-000000000001',
          role: 'staff',
          permissions: ['viewMetrics'],
          freshMfa: false,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/adoption')) {
      if (failNextAdoption) {
        failNextAdoption = false;
        await route.fulfill({
          status: 503,
          headers: { ...corsHeaders, 'content-type': 'application/problem+json' },
          body: JSON.stringify({ title: 'Adoption worker temporarily unavailable', status: 503, code: 'unavailable' }),
        });
        return;
      }
      const body = req.postDataJSON() as { range?: { kind?: string; from?: string; through?: string } };
      if (body?.range?.kind === 'custom') {
        customApplied = true;
        await route.fulfill({
          status: 200,
          headers: { ...corsHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(
            makeAdoptionResponse({
              from: body.range.from,
              through: body.range.through,
              cohortComplete: true,
              expiredTotal: true,
            }),
          ),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(makeAdoptionResponse()),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: corsHeaders });
  });

  await page.goto(`${origin}/admin/adoption`);

  // Five ordered cards & Cohort in progress
  await expect(page.getByRole('heading', { level: 1, name: 'Adoption' })).toBeVisible();
  await expect(page.getByText('Cohort in progress').first()).toBeVisible();
  const cardHeadings = await page.locator('.admin-metric-card h3').allTextContents();
  expect(cardHeadings).toEqual([
    'Signups',
    'Verified accounts',
    'Drivers completing a first session',
    'Active drivers',
    'Completed sessions',
  ]);
  await expect(page.getByText('62.5% (25 of 40 signups)')).toBeVisible();
  await expect(page.getByText('60% (15 of 25 verified accounts)')).toBeVisible();

  // Disconnected chart: 3 points with middle suppressed -> 2 dots, 0 lines per chart!
  const activeChart = page.getByRole('group', { name: /Active drivers trend chart/ });
  await expect(activeChart.locator('circle.admin-chart-dot')).toHaveCount(2);
  await expect(activeChart.locator('line.admin-chart-line')).toHaveCount(0);

  // Keyboard navigation updates Exact-value readout to suppressed middle bucket
  await activeChart.focus();
  await page.keyboard.press('Home');
  await expect(page.getByRole('region', { name: 'Exact-value readout' })).toContainText('2026-11-01');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('region', { name: 'Exact-value readout' })).toContainText(
    'Hidden to protect participant privacy',
  );

  // View trend data accessible table parity
  await page.getByRole('button', { name: 'View trend data' }).click();
  const table = page.getByRole('table', { name: 'Adoption trend data' });
  await expect(table).toBeVisible();
  await expect(table).toContainText('Hidden to protect participant privacy');

  // Custom date editor: validation, Escape restores focus, Apply updates with Exact total unavailable
  const customBtn = page.getByRole('button', { name: 'Custom dates' });
  await customBtn.click();
  await page.getByLabel('From').fill('2026-11-10');
  await page.getByLabel('Through').fill('2026-11-01');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.entry-error[role="alert"]')).toContainText('From date must be on or before Through date.');
  await page.keyboard.press('Escape');
  await expect(customBtn).toBeFocused();

  await customBtn.click();
  await page.getByLabel('From').fill('2026-08-01');
  await page.getByLabel('Through').fill('2026-08-15');
  await page.getByRole('button', { name: 'Apply' }).click();
  expect(customApplied).toBe(true);
  await expect(page.getByText('Exact total unavailable')).toBeVisible();

  // Partial failure & Retry
  failNextAdoption = true;
  await page.getByRole('button', { name: 'Last 7 days' }).click();
  await expect(page.getByRole('alert', { name: 'Adoption read error' })).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('heading', { name: 'Signup cohort' })).toBeVisible();

  // Reflow checks at 1440, 1024, and 320 CSS px without page-wide horizontal scroll
  for (const width of [1440, 1024, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
  }
});

test('A06 Adoption clears state immediately on 403 permission loss and hides nav for non-metrics staff', async ({
  page,
}) => {
  await installSignedInAdminClerk(page, { driver: 'admin-support', email: 'support@example.net' });
  let revokeMetrics = false;

  await page.route(`${adminApi}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') {
      await respondToPreflight(route);
      return;
    }
    const url = new URL(req.url());
    if (url.pathname.endsWith('/entry')) {
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          state: 'active',
          adminId: '00000000-0000-0000-0000-000000000002',
          role: 'staff',
          permissions: revokeMetrics ? ['accountSupport'] : ['viewMetrics', 'accountSupport'],
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/session')) {
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          adminId: '00000000-0000-0000-0000-000000000002',
          role: 'staff',
          permissions: revokeMetrics ? ['accountSupport'] : ['viewMetrics', 'accountSupport'],
          freshMfa: false,
        }),
      });
      return;
    }
    if (url.pathname.endsWith('/adoption')) {
      if (revokeMetrics) {
        await route.fulfill({
          status: 403,
          headers: { ...corsHeaders, 'content-type': 'application/problem+json' },
          body: JSON.stringify({
            title: 'You do not have permission for this action',
            status: 403,
            code: 'insufficient_admin_permissions',
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(makeAdoptionResponse()),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: corsHeaders });
  });

  await page.goto(`${origin}/admin/adoption`);
  await expect(page.getByText('41')).toBeVisible();

  // Revoke viewMetrics and trigger a range change -> immediate clear + redirect to permitted section
  revokeMetrics = true;
  await page.getByRole('button', { name: 'Last 7 days' }).click();
  await expect(page.getByText('41')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Adoption' })).toHaveCount(0);
});
