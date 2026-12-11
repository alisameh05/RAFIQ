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
  {
    driver = 'admin-audit-owner',
    email = 'owner171@example.net',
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
        primaryEmailAddress: { id: 'idn_admin171', emailAddress: email },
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
    Object.defineProperty(window, 'Clerk', { configurable: true, value: clerk });
  }, { userId, sessionId, token, email });
}

async function checkViewportReflow(page: Page, width: number, zoom = 1) {
  await page.setViewportSize({ width, height: 800 });
  if (zoom !== 1) {
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, zoom);
  }
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  if (zoom !== 1) {
    await page.evaluate(() => {
      document.documentElement.style.zoom = '';
    });
  }
}

test.beforeEach(() => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated local web fixture.');
});

test('A09 non-Owner Staff with all three grants is excluded from Audit nav and denied on deep link', async ({
  page,
}) => {
  await installSignedInAdminClerk(page, { driver: 'admin-audit-staff', email: 'staff171@example.net' });

  await page.route(`${adminApi}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1\/admin/, '');
    if (path === '/entry') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'active',
          adminId: '8e3a6200-4d85-4abd-a790-000000000201',
          role: 'staff',
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
        }),
      });
    }
    if (path === '/session') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          adminId: '8e3a6200-4d85-4abd-a790-000000000201',
          role: 'staff',
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
          freshMfa: true,
        }),
      });
    }
    if (path === '/health') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({ cutoff: new Date().toISOString(), signals: [], delivery: [] }),
      });
    }
    if (path.startsWith('/audit')) {
      throw new Error('Non-owner staff must not fetch audit endpoints');
    }
    return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
  });

  await page.goto(`${origin}/admin/health`);
  await expect(page.getByRole('heading', { level: 1, name: 'Service Health' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Audit' })).toHaveCount(0);

  await page.goto(`${origin}/admin/audit`);
  await expect(page.getByRole('heading', { level: 1, name: 'You no longer have access to Audit.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open Service Health' })).toBeVisible();
});

test('A09 Owner filtering, date validation, conditional Details, cursor paging, expired cursor, error recovery, and reflow', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installSignedInAdminClerk(page);

  const ownerId = '8e3a6200-4d85-4abd-a790-000000000101';
  const revokedStaffId = '8e3a6200-4d85-4abd-a790-000000000202';
  const driverId = '8e3a6200-4d85-4abd-a790-000000000301';

  const now = new Date();
  const todayYmd = now.toISOString().slice(0, 10);
  const equalTs = new Date(now.getTime() - 60 * 60 * 1000).toISOString();

  const page1Items = [
    {
      actorId: ownerId,
      action: 'admin_support_suspend',
      outcome: 'succeeded',
      at: equalTs,
      requestId: 'req-suspend-1',
      targetReference: `account:${driverId}`,
      reasonCode: 'controlledUseEligibility',
    },
    {
      actorId: revokedStaffId,
      action: 'admin_support_lookup',
      outcome: 'failed',
      at: equalTs,
      requestId: 'req-lookup-miss-1',
      targetReference: null,
      reasonCode: 'not_found',
    },
    {
      actorId: revokedStaffId,
      action: 'admin_audit_read',
      outcome: 'denied',
      at: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
      requestId: '',
      targetReference: null,
      reasonCode: null,
    },
  ];
  const page2Items = [
    {
      actorId: ownerId,
      action: 'admin_invite_create',
      outcome: 'succeeded',
      at: new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString(),
      requestId: 'req-invite-2',
      targetReference: 'invite:8e3a6200-4d85-4abd-a790-000000000401',
      reasonCode: null,
    },
  ];

  let failOptionsOnce = true;
  let failAudit429Once = false;
  let forceExpiredCursor = false;
  let delayFirstAudit = true;
  const auditQueries: Array<Record<string, string>> = [];

  await page.route(`${adminApi}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1\/admin/, '');

    if (path === '/entry') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'active',
          adminId: ownerId,
          role: 'owner',
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
        }),
      });
    }
    if (path === '/session') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          adminId: ownerId,
          role: 'owner',
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
          freshMfa: true,
        }),
      });
    }
    if (path === '/audit/options') {
      if (failOptionsOnce) {
        failOptionsOnce = false;
        return route.fulfill({
          status: 503,
          headers: corsHeaders,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'admin_unavailable', title: 'Unavailable', status: 503 }),
        });
      }
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          actors: [
            { actorId: ownerId, role: 'owner', state: 'active' },
            { actorId: revokedStaffId, role: 'staff', state: 'revoked' },
          ],
          actions: [
            { action: 'admin_invite_create', label: 'Create staff invitation' },
            { action: 'admin_support_lookup', label: 'Look up driver account' },
            { action: 'admin_support_suspend', label: 'Suspend driver account' },
            { action: 'admin_audit_read', label: 'Read audit history' },
          ],
        }),
      });
    }
    if (path === '/audit') {
      if (delayFirstAudit) {
        delayFirstAudit = false;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (failAudit429Once) {
        failAudit429Once = false;
        return route.fulfill({
          status: 429,
          headers: { ...corsHeaders, 'Retry-After': '1', 'Access-Control-Expose-Headers': 'Retry-After' },
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'rate_limited', title: 'Too many requests', status: 429 }),
        });
      }
      const queryObj = Object.fromEntries(url.searchParams.entries());
      auditQueries.push(queryObj);

      if (queryObj.cursor === 'cursor_page_2') {
        if (forceExpiredCursor) {
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            contentType: 'application/json',
            body: JSON.stringify({ items: [], nextCursor: null }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ items: page2Items, nextCursor: null }),
        });
      }
      if (queryObj.outcome === 'denied' && queryObj.actorId === ownerId) {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ items: [], nextCursor: null }),
        });
      }
      if (queryObj.actorId === revokedStaffId) {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ items: [page1Items[1]], nextCursor: null }),
        });
      }
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({ items: page1Items, nextCursor: 'cursor_page_2' }),
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
  });

  await page.goto(`${origin}/admin/audit`);
  await expect(page.getByRole('heading', { level: 1, name: 'Audit' })).toBeVisible();
  await expect(page.getByText('Audit records are retained for 90 days.')).toBeVisible();

  // Static loading status appears while initial read is in flight, then settles
  await expect(page.getByText('Loading audit records…')).toBeVisible();
  await expect(page.getByText('3 records on this page')).toBeVisible();
  await expect(page.getByText(/Newest first · Display time zone:/)).toBeVisible();

  // Independent actor-options failure did not block table, and retries cleanly
  await expect(page.getByText('Couldn’t load staff options.')).toBeVisible();
  await page.locator('.admin-audit-inline-error').getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('Couldn’t load staff options.')).toHaveCount(0);

  // Table shows No target shown on missing target, and Details only on rows with reasonCode or requestId
  await expect(page.getByText('No target shown')).toHaveCount(2);
  const detailButtons = page.locator('.admin-audit-details-btn');
  await expect(detailButtons).toHaveCount(2);

  // Keyboard toggle of Details button opens companion row without exposing details on default rows
  await detailButtons.first().focus();
  await page.keyboard.press('Enter');
  await expect(detailButtons.first()).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('Controlled-use conditions or eligibility breach')).toBeVisible();
  await expect(page.getByText('req-suspend-1')).toBeVisible();

  // Paging Older records closes open details and enables Newer records
  await page.getByRole('button', { name: 'Older records' }).click();
  await expect(page.getByText('1 record on this page')).toBeVisible();
  await expect(page.getByText('Controlled-use conditions or eligibility breach')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Newer records' })).toBeEnabled();

  // Paging Newer records returns to Page 1
  await page.getByRole('button', { name: 'Newer records' }).click();
  await expect(page.getByText('3 records on this page')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Newer records' })).toBeDisabled();

  // Expired cursor on Older records offers Return to newest records
  forceExpiredCursor = true;
  await page.getByRole('button', { name: 'Older records' }).click();
  await expect(page.locator('.admin-audit-results .admin-panel')).toContainText(
    'Older records are no longer available in this view.',
  );
  await page.getByRole('button', { name: 'Return to newest records' }).click();
  await expect(page.getByText('3 records on this page')).toBeVisible();

  // Draft changes do not submit until Apply filters, and show compact applied summary
  const initialQueryCount = auditQueries.length;
  await page.getByLabel('Staff member').selectOption(revokedStaffId);
  await expect(page.getByText('Showing applied filters:')).toBeVisible();
  expect(auditQueries.length).toBe(initialQueryCount);

  // Date validation inline errors keep last confirmed result visible and focus invalid field
  await page.getByLabel('Date').selectOption('custom');
  await page.getByLabel('From').fill('2099-01-01');
  await page.getByLabel('Through').fill('2099-01-02');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.locator('#audit-date-error')).toBeVisible();
  await expect(page.getByLabel('From')).toBeFocused();
  expect(auditQueries.length).toBe(initialQueryCount);

  // Valid custom date + revoked staff filter submits UTC [from, before)
  await page.getByLabel('From').fill(todayYmd);
  await page.getByLabel('Through').fill(todayYmd);
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByText('1 record on this page')).toBeVisible();
  const lastQuery = auditQueries[auditQueries.length - 1];
  expect(lastQuery.actorId).toBe(revokedStaffId);
  expect(lastQuery.from).toBeTruthy();
  expect(lastQuery.before).toBeTruthy();

  // Filtered empty + Clear filters
  await page.getByLabel('Staff member').selectOption(ownerId);
  await page.getByLabel('Outcome').selectOption('denied');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByText('No audit records match these filters.')).toBeVisible();
  await page.locator('.admin-audit-results').getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('3 records on this page')).toBeVisible();

  // 429 retry recovery
  failAudit429Once = true;
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.locator('.admin-audit-results').getByRole('alert')).toContainText('Couldn’t load audit records.');
  await page.waitForTimeout(1100);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('3 records on this page')).toBeVisible();

  // Reflow checks at 1440px, 1024px, 320px, and 640px at 200% zoom
  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 320);
  await checkViewportReflow(page, 640, 2);
});

test('A09 mid-view Owner revocation clears rows, open details, pending requests, and prevents Back restoration', async ({
  page,
}) => {
  await installSignedInAdminClerk(page);
  const ownerId = '8e3a6200-4d85-4abd-a790-000000000101';
  let ownerRole: 'owner' | 'staff' = 'owner';

  await page.route(`${adminApi}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1\/admin/, '');

    if (path === '/entry') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'active',
          adminId: ownerId,
          role: ownerRole,
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
        }),
      });
    }
    if (path === '/session') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          adminId: ownerId,
          role: ownerRole,
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
          freshMfa: true,
        }),
      });
    }
    if (path === '/health') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({ cutoff: new Date().toISOString(), signals: [], delivery: [] }),
      });
    }
    if (path === '/audit/options') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          actors: [{ actorId: ownerId, role: 'owner', state: 'active' }],
          actions: [{ action: 'admin_support_suspend', label: 'Suspend driver account' }],
        }),
      });
    }
    if (path === '/audit') {
      if (url.searchParams.get('cursor') === 'cursor_page_2') {
        await new Promise((r) => setTimeout(r, 120));
        return route.fulfill({
          status: 403,
          headers: corsHeaders,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'owner_required', title: 'Owner access is required', status: 403 }),
        });
      }
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              actorId: ownerId,
              action: 'admin_support_suspend',
              outcome: 'succeeded',
              at: new Date().toISOString(),
              requestId: 'req-revoke-test-1',
              targetReference: 'account:8e3a6200-4d85-4abd-a790-000000000301',
              reasonCode: 'controlledUseEligibility',
            },
          ],
          nextCursor: 'cursor_page_2',
        }),
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
  });

  await page.goto(`${origin}/admin/audit`);
  await expect(page.getByText('1 record on this page')).toBeVisible();

  // Open Details before mid-view Owner revocation
  await page.getByRole('button', { name: /Details for/ }).click();
  await expect(page.getByText('req-revoke-test-1')).toBeVisible();

  // Revoke Owner role in backend and trigger Older records (pending request loses Owner authority)
  ownerRole = 'staff';
  await page.getByRole('button', { name: 'Older records' }).click();

  // Immediately clears rows/details and redirects away from Audit
  await expect(page.getByText('req-revoke-test-1')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: 'Service Health' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Audit' })).toHaveCount(0);

  // Visiting or navigating back to /admin/audit re-authorizes and refuses to restore protected audit content
  await page.goto(`${origin}/admin/audit`);
  await expect(page.getByRole('heading', { level: 1, name: 'You no longer have access to Audit.' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: 'Service Health' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { level: 1, name: 'You no longer have access to Audit.' })).toBeVisible();
  await expect(page.getByText('req-revoke-test-1')).toHaveCount(0);
});
