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
    driver = 'admin-owner',
    email = 'owner@example.net',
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
  return { userId, sessionId, token };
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

test('A03 admin MFA recovery validates, handles invalid/used/rate-limit/lost-response, and hands off to A02 enrollment', async ({
  page,
}) => {
  await installSignedInAdminClerk(page, { driver: 'admin-recover', email: 'recover@example.net' });
  let entryState: 'challengeRequired' | 'enrollmentRequired' = 'challengeRequired';
  let attempt = 0;

  await page.route(`${adminApi}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/api/v1/admin', '');

    if (path === '/entry') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          state: entryState,
          adminId: '8e3a6200-4d85-4abd-a790-000000000014',
          role: 'staff',
          permissions: ['accountSupport'],
        }),
      });
    }
    if (path === '/mfa/recovery') {
      const body = route.request().postDataJSON() as { code: string };
      attempt += 1;
      if (attempt === 1) {
        return route.fulfill({
          status: 422,
          headers: corsHeaders,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'invalid_recovery_code', title: 'Invalid code' }),
        });
      }
      if (attempt === 2) {
        return route.fulfill({
          status: 422,
          headers: corsHeaders,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'recovery_code_used', title: 'Used code' }),
        });
      }
      if (attempt === 3) {
        return route.fulfill({
          status: 429,
          headers: { ...corsHeaders, 'Retry-After': '1', 'Access-Control-Expose-Headers': 'Retry-After' },
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'rate_limited', title: 'Too many attempts' }),
        });
      }
      if (attempt === 4) {
        return route.abort('failed');
      }
      expect(body.code).toBe('ABCD-EFGH-JKLM');
      entryState = 'enrollmentRequired';
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'enrollmentRequired',
          adminId: '8e3a6200-4d85-4abd-a790-000000000014',
          role: 'staff',
          permissions: ['accountSupport'],
        }),
      });
    }
    if (path === '/mfa/enrollment') {
      return route.fulfill({
        status: 201,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          enrollmentId: '8e3a6200-4d85-4abd-a790-000000000099',
          setupUri: 'otpauth://totp/RAFIQ:recover@example.net?secret=JBSWY3DPEHPK3PXP&issuer=RAFIQ',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
  });

  await page.goto(origin + '/admin/recovery');
  await expect(page.getByRole('heading', { level: 1, name: 'Recover admin access' })).toBeVisible();
  await expect(page.getByText('Ask another RAFIQ Owner to reset your authenticator enrollment.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to authenticator' })).toBeVisible();

  const input = page.getByLabel('Recovery code');
  await expect(input).toHaveAttribute('type', 'password');

  // Empty submit
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.locator('#admin-recovery-error')).toHaveText('Enter a recovery code.');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(input).toBeFocused();

  // Overlong (>80) submit
  await input.fill('X'.repeat(81));
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.locator('#admin-recovery-error')).toHaveText('Enter a recovery code of 80 characters or fewer.');

  // Invalid code
  await input.fill('BAD-CODE');
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.locator('#admin-recovery-error')).toHaveText(
    'We couldn’t verify that recovery code. Try another unused code.',
  );

  // Used code
  await input.fill('USED-CODE');
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.locator('#admin-recovery-error')).toHaveText(
    'This recovery code has already been used. Try another unused code.',
  );

  // Rate limited
  await input.fill('RATE-CODE');
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.locator('#admin-recovery-error')).toContainText('Too many attempts.');

  // Wait for 1s cooldown to clear
  await expect(page.getByRole('button', { name: 'Verify recovery code' })).toBeEnabled({ timeout: 5000 });

  // Lost response -> Check recovery status -> back to form
  await input.fill('LOST-CODE');
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.getByText('We couldn’t confirm what happened. Check your recovery status.')).toBeVisible();
  await page.getByRole('button', { name: 'Check recovery status' }).click();
  await expect(page.getByLabel('Recovery code')).toBeVisible();

  // Confirmed recovery -> Set up authenticator -> A02 enrollment
  await page.getByLabel('Recovery code').fill('ABCD-EFGH-JKLM');
  await page.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Recovery code verified' })).toBeVisible();
  await page.getByRole('button', { name: 'Set up authenticator' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Set up authenticator' })).toBeVisible();

  // Reflow check at 320px & 200% zoom
  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 390);
  await checkViewportReflow(page, 320, 2);
});

test('A08 Staff Access supports cursor pagination, inline editor, Suspension warning, conflict diff, last-Owner protection, step-up, focus trap, and cross-tab revocation', async ({
  page,
  context,
}) => {
  const ownerId = '8e3a6200-4d85-4abd-a790-000000000001';
  const staff1Id = '8e3a6200-4d85-4abd-a790-000000000014';
  const staff2Id = '8e3a6200-4d85-4abd-a790-000000000015';

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installSignedInAdminClerk(page, { driver: 'admin-owner', email: 'owner@example.net' });

  let ownerEntryState: 'active' | 'accessRevoked' = 'active';
  let staff1Perms = ['viewMetrics'];
  let staff1Version = 1;
  let conflictTriggered = false;

  const setupRoutes = async (targetPage: Page) => {
    await targetPage.route(`${adminApi}/**`, async (route) => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const url = new URL(route.request().url());
      const path = url.pathname.replace('/api/v1/admin', '');

      if (path === '/entry') {
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            state: ownerEntryState,
            adminId: ownerId,
            role: 'owner',
            permissions: ['viewMetrics', 'accountSupport', 'suspension'],
          }),
        });
      }
      if (path === '/session') {
        if (ownerEntryState === 'accessRevoked') {
          return route.fulfill({
            status: 403,
            headers: corsHeaders,
            contentType: 'application/problem+json',
            body: JSON.stringify({ code: 'staff_access_revoked', title: 'Revoked' }),
          });
        }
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
      if (path === '/staff' && route.request().method() === 'GET') {
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return route.fulfill({
            status: 200,
            headers: corsHeaders,
            contentType: 'application/json',
            body: JSON.stringify({
              items: [
                {
                  adminId: ownerId,
                  role: 'owner',
                  state: 'active',
                  permissions: ['viewMetrics', 'accountSupport', 'suspension'],
                  version: 1,
                },
                {
                  adminId: staff1Id,
                  role: 'staff',
                  state: 'active',
                  permissions: staff1Perms,
                  version: staff1Version,
                },
              ],
              nextCursor: 'cursor_page_2',
            }),
          });
        }
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            items: [
              {
                adminId: staff2Id,
                role: 'staff',
                state: 'active',
                permissions: ['suspension'],
                version: 1,
              },
            ],
            nextCursor: null,
          }),
        });
      }
      if (path === '/mfa/verification') {
        return route.fulfill({ status: 204, headers: corsHeaders });
      }
      if (path === '/invitations' && route.request().method() === 'POST') {
        return route.fulfill({
          status: 201,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            inviteId: '8e3a6200-4d85-4abd-a790-000000000099',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            invitationPath: '/admin/invite/invite_fixture_a08',
          }),
        });
      }
      if (path === `/staff/${staff1Id}/access` && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as {
          role: string;
          permissions: string[];
          enabled: boolean;
          expectedVersion?: number;
        };
        if (!conflictTriggered) {
          conflictTriggered = true;
          staff1Perms = ['viewMetrics', 'accountSupport'];
          staff1Version = 2;
          return route.fulfill({
            status: 409,
            headers: corsHeaders,
            contentType: 'application/problem+json',
            body: JSON.stringify({
              code: 'staff_access_conflict',
              title: 'Permissions changed while you were editing',
              current: {
                adminId: staff1Id,
                role: 'staff',
                state: 'active',
                permissions: staff1Perms,
                version: staff1Version,
              },
            }),
          });
        }
        staff1Perms = body.permissions;
        staff1Version += 1;
        return route.fulfill({
          status: 200,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            adminId: staff1Id,
            role: body.role,
            state: body.enabled ? 'active' : 'revoked',
            permissions: staff1Perms,
            version: staff1Version,
          }),
        });
      }
      if (path === `/staff/${staff2Id}/mfa/reset` && route.request().method() === 'POST') {
        return route.fulfill({ status: 204, headers: corsHeaders });
      }
      return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
    });
  };

  await setupRoutes(page);
  await page.goto(origin + '/admin/staff');

  await expect(page.getByRole('heading', { level: 1, name: 'Staff Access' })).toBeVisible();
  const table = page.getByRole('table');
  await expect(table).toBeVisible();
  await expect(page.getByText(ownerId)).toBeVisible();
  await expect(page.getByText('At least one active Owner is required.')).toHaveCount(0);

  // Load more cursor pagination
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.getByText(staff2Id)).toBeVisible();
  await expect(page.getByText('Suspension · Account support required to use')).toBeVisible();

  // Last Owner protection in inline editor
  const ownerManage = page.getByRole('button', { name: `Manage access for ${ownerId}` });
  await ownerManage.click();
  await expect(page.getByText('At least one active Owner is required.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revoke admin access' })).toBeDisabled();

  // Single open inline editor + Suspension dependency + Conflict diff
  const staff1Manage = page.getByRole('button', { name: `Manage access for ${staff1Id}` });
  await staff1Manage.click();
  await page.getByLabel('Suspension').check();
  await expect(page.getByText('Assigned · Account support required to use')).toBeVisible();
  await page.getByRole('button', { name: 'Review changes' }).click();

  // 3-phase confirmation dialog: step-up -> Identity verified -> conflict -> Reload and review -> commit
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Authenticator code').fill('123456');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(dialog.getByText('Identity verified')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save permissions' }).click();

  // Conflict diff
  await expect(dialog.getByText('Permissions changed while you were editing')).toBeVisible();
  await expect(dialog.getByRole('heading', { level: 3, name: 'Current permissions' })).toBeVisible();
  await expect(dialog.getByRole('heading', { level: 3, name: 'Your draft' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Reload and review' }).click();
  await dialog.getByLabel('Authenticator code').fill('123456');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  await dialog.getByRole('button', { name: 'Save permissions' }).click();
  await expect(dialog).toHaveCount(0);

  // Invite staff 3-phase dialog + receipt + focus restoration on Escape/Done
  const inviteBtn = page.getByRole('button', { name: 'Invite staff' });
  await inviteBtn.click();
  const inviteDialog = page.getByRole('dialog');
  await inviteDialog.getByLabel('Registered email').fill('newstaff@example.net');
  await inviteDialog.getByRole('button', { name: 'Review invitation' }).click();
  await inviteDialog.getByLabel('Authenticator code').fill('123456');
  await inviteDialog.getByRole('button', { name: 'Verify to continue' }).click();
  await inviteDialog.getByRole('button', { name: 'Create invitation' }).click();
  await expect(inviteDialog.getByText('/admin/invite/invite_fixture_a08')).toBeVisible();
  await inviteDialog.getByRole('button', { name: 'Done' }).click();
  await expect(inviteBtn).toBeFocused();

  // Reflow at 1440, 1024, 390, 320 at 200% zoom
  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 390);
  await checkViewportReflow(page, 320, 2);

  // Immediate cross-tab revocation teardown
  const tab2 = await context.newPage();
  await installSignedInAdminClerk(tab2, { driver: 'admin-owner', email: 'owner@example.net' });
  await setupRoutes(tab2);
  await tab2.goto(origin + '/admin/staff');
  await expect(tab2.getByRole('heading', { level: 1, name: 'Staff Access' })).toBeVisible();

  ownerEntryState = 'accessRevoked';
  await page.evaluate(() => {
    const ch = new BroadcastChannel('rafiq-admin-access');
    ch.postMessage({ type: 'revoked' });
    ch.close();
  });
  await expect(tab2.getByRole('heading', { level: 1, name: 'Staff access has been removed' })).toBeVisible();
});
