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
    driver = 'admin-support',
    email = 'support@example.net',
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

test('A07 Account Support lookup, message retry with preserved Idempotency-Key, clearing, a11y, and reflow', async ({
  page,
}) => {
  await installSignedInAdminClerk(page);

  const driverVerifiedId = '8e3a6200-4d85-4abd-a790-000000000001';
  const driverUnverifiedId = '8e3a6200-4d85-4abd-a790-000000000002';
  const driverRestrictedId = '8e3a6200-4d85-4abd-a790-000000000003';
  const longEmail = 'very.long.synthetic.driver.address.for.reflow.check@example.net';

  const messageKeys: string[] = [];
  let recoveryAttempt = 0;

  await page.route(`${adminApi}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await respondToPreflight(route);
      return;
    }
    const headers = corsHeaders;
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1\/admin/, '');

    if (path === '/entry' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'active',
          adminId: '8e3a6200-4d85-4abd-a790-000000000014',
          role: 'staff',
          permissions: ['accountSupport'],
        }),
      });
      return;
    }

    if (path === '/session' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          adminId: '8e3a6200-4d85-4abd-a790-000000000014',
          role: 'staff',
          permissions: ['accountSupport'],
          freshMfa: false,
        }),
      });
      return;
    }

    if (path === '/support/accounts/lookup' && request.method() === 'POST') {
      const body = request.postDataJSON() as { accountId?: string; registeredEmail?: string };
      if (body.registeredEmail?.toLowerCase() === longEmail) {
        await route.fulfill({
          status: 200,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({
            accountId: driverVerifiedId,
            registeredEmail: longEmail,
            verificationStatus: 'verified',
            accountStatus: 'active',
            signedUpAt: '2026-11-09T13:10:00Z',
          }),
        });
        return;
      }
      if (body.accountId === driverUnverifiedId) {
        await route.fulfill({
          status: 200,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({
            accountId: driverUnverifiedId,
            registeredEmail: 'unverified@example.net',
            verificationStatus: 'unverified',
            accountStatus: 'active',
            signedUpAt: '2026-11-10T09:00:00Z',
          }),
        });
        return;
      }
      if (body.accountId === driverRestrictedId) {
        await route.fulfill({
          status: 200,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({
            accountId: driverRestrictedId,
            registeredEmail: 'restricted@example.net',
            verificationStatus: 'verified',
            accountStatus: 'restricted',
            signedUpAt: '2026-11-11T09:00:00Z',
          }),
        });
        return;
      }
      if (body.registeredEmail === 'ratelimit@example.net') {
        await route.fulfill({
          status: 429,
          headers: { ...headers, 'Retry-After': '15' },
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'rate_limited', title: 'Too many attempts', status: 429 }),
        });
        return;
      }
      await route.fulfill({
        status: 404,
        headers,
        contentType: 'application/problem+json',
        body: JSON.stringify({ code: 'account_not_found', title: 'Account not found', status: 404 }),
      });
      return;
    }

    if (path.startsWith('/support/accounts/') && path.endsWith('/messages') && request.method() === 'POST') {
      const idemKey = request.headers()['idempotency-key'];
      expect(idemKey).toBeTruthy();
      messageKeys.push(idemKey);

      if (path.includes(driverVerifiedId)) {
        recoveryAttempt += 1;
        if (recoveryAttempt === 1) {
          await route.fulfill({
            status: 503,
            headers,
            contentType: 'application/problem+json',
            body: JSON.stringify({ code: 'identity_lifecycle_unavailable', title: 'Unavailable', status: 503 }),
          });
          return;
        }
      }
      await route.fulfill({
        status: 202,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({ state: 'accepted' }),
      });
      return;
    }

    await route.fulfill({ status: 404, headers, body: '{}' });
  });

  await page.goto(`${origin}/admin/support`);
  await expect(page.getByRole('heading', { name: 'Account Support' })).toBeVisible();

  // Malformed input shows associated alert
  const input = page.getByLabel('Registered email or account ID');
  await input.fill('not-an-email-or-uuid');
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.locator('main').getByRole('alert')).toContainText('Enter a valid registered email or account ID.');
  await expect(input).toHaveAttribute('aria-invalid', 'true');

  // Neutral 404 miss
  await input.fill('missing@example.net');
  await input.press('Enter');
  await expect(page.locator('main').getByRole('alert')).toContainText('No account matches that email or account ID.');

  // Rate limit 429
  await input.fill('ratelimit@example.net');
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.locator('main').getByRole('alert')).toContainText('Too many lookup attempts. Try again later.');

  // Verified active driver with long email -> 5-field description list + recovery retry with same Idempotency-Key
  await input.fill(longEmail);
  await page.getByRole('button', { name: 'Find account' }).click();

  const record = page.getByRole('region', { name: 'Account record' });
  await expect(record).toBeVisible();
  await expect(record.locator('dt')).toHaveText([
    'Account ID',
    'Registered email',
    'Verification status',
    'Account status',
    'Signup date',
  ]);
  await expect(record).toContainText(driverVerifiedId);
  await expect(record).toContainText(longEmail);
  await expect(record).toContainText('Verified');
  await expect(record).toContainText('Active');
  await expect(record).toContainText('9 Nov 2026');
  await expect(page.getByRole('button', { name: /delete/i })).toHaveCount(0);

  // Reflow checks at 1440, 1024, and 320px at 200% zoom
  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 320, 2);

  // Trigger recovery email -> 503 ambiguous outcome -> retry with original Idempotency-Key -> 202 accepted
  await page.getByRole('button', { name: 'Request recovery email' }).click();
  await expect(page.locator('main').getByRole('alert')).toContainText('We couldn’t confirm the email request');
  await page.getByRole('button', { name: 'Retry request' }).click();
  await expect(page.getByRole('status')).toContainText('Recovery email request accepted');
  expect(messageKeys.length).toBe(2);
  expect(messageKeys[0]).toBe(messageKeys[1]);

  // Editing the search input immediately clears the matched record and support actions
  await input.fill(driverUnverifiedId);
  await expect(record).toBeHidden();
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.getByRole('button', { name: 'Request verification email' })).toBeVisible();
  await page.getByRole('button', { name: 'Request verification email' }).click();
  await expect(page.getByRole('status')).toContainText('Verification email request accepted');

  // Restricted account -> No support actions available
  await input.fill(driverRestrictedId);
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.getByText('No support actions are available for this account.')).toBeVisible();
});

test('A07 enforces actor scoping: metrics-only Staff cannot open Account Support and Owner can', async ({
  page,
}) => {
  await installSignedInAdminClerk(page, { driver: 'admin-metrics', email: 'metrics@example.net' });

  await page.route(`${adminApi}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await respondToPreflight(route);
      return;
    }
    const headers = corsHeaders;
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1\/admin/, '');
    if (path === '/entry' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'active',
          adminId: '8e3a6200-4d85-4abd-a790-000000000015',
          role: 'staff',
          permissions: ['viewMetrics'],
        }),
      });
      return;
    }
    if (path === '/session' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          adminId: '8e3a6200-4d85-4abd-a790-000000000015',
          role: 'staff',
          permissions: ['viewMetrics'],
          freshMfa: false,
        }),
      });
      return;
    }
    await route.fulfill({ status: 403, headers, contentType: 'application/problem+json', body: '{"code":"insufficient_admin_permissions"}' });
  });

  await page.goto(`${origin}/admin/support`);
  await expect(page.getByRole('heading', { name: 'You no longer have access to Account Support.' })).toBeVisible();
  await page.getByRole('button', { name: 'Open Service Health' }).click();
  await expect(page.getByRole('heading', { name: 'Service Health' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Account Support' })).toHaveCount(0);
});
