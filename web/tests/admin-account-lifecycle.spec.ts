import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  respondToPreflight,
  signInFixture,
} from './analysis-fixture';

const adminApi = 'https://accounts.example.test/api/v1/admin';
const cameraId = 'synthetic-integrated-camera';

async function installSignedInAdminClerk(
  page: Page,
  {
    driver = 'admin-lifecycle',
    email = 'admin170@example.net',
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
        primaryEmailAddress: { id: 'idn_admin170', emailAddress: email },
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

async function installSyntheticCamera(page: Page) {
  await page.addInitScript(({ cameraId }) => {
    const state = { mode: 'granted', stopped: 0 };
    Object.assign(window, { syntheticCamera: state });
    const originalContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (args[0] === '2d' && this.width === 160 && this.height === 120) {
        return {
          drawImage() {},
          getImageData() {
            const data = new Uint8ClampedArray(160 * 120 * 4);
            for (let index = 0; index < data.length; index += 4) {
              const shade = (index / 4) % 2 === 0 ? 200 : 40;
              data[index] = shade;
              data[index + 1] = shade;
              data[index + 2] = shade;
              data[index + 3] = 255;
            }
            return { data, width: 160, height: 120 };
          },
        };
      }
      return (originalContext as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext;
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'videoinput', deviceId: cameraId, label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints?.audio !== false) throw new Error('Recording must request camera only');
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      const stream = canvas.captureStream(12);
      if (context) window.setInterval(() => {
        context.fillStyle = context.fillStyle === '#808080' ? '#888888' : '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }, 100);
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => {
          state.stopped += 1;
          sessionStorage.setItem('syntheticCameraStopped', String(state.stopped));
          stop();
        };
      }
      return stream;
    };
  }, { cameraId });
}

test.beforeEach(() => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated local web fixture.');
});

test('A07 role gating, three-phase suspend/reinstate modal, recovery, mid-dialog permission drop, a11y, and reflow', async ({
  page,
}) => {
  await installSignedInAdminClerk(page);

  const accountId = '8e3a6200-4d85-4abd-a790-000000000170';
  const email = 'driver170@example.net';
  let currentAccountStatus: 'active' | 'restricted' = 'active';
  let actorRole: 'owner' | 'staff' = 'owner';
  let actorPermissions: Array<'accountSupport' | 'suspension'> = ['accountSupport', 'suspension'];
  let freshMfa = false;
  let forceFreshMfaOnNextCommit = false;
  let forceConflictOnNextCommit = false;
  let force404OnNextCommit = false;
  let forceDropSuspensionOnCommit = false;
  let forceRevokeAllOnNextRequest = false;
  let force503Count = 0;

  const commitCalls: Array<{ action: string; reasonCode: string; idemKey: string }> = [];

  await page.route(`${adminApi}/**`, async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await respondToPreflight(route);
      return;
    }
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1\/admin/, '');
    const headers = corsHeaders;

    if (forceRevokeAllOnNextRequest) {
      await route.fulfill({
        status: 403,
        headers,
        contentType: 'application/problem+json',
        body: JSON.stringify({ code: 'staff_access_revoked', title: 'Staff access revoked', status: 403 }),
      });
      return;
    }

    if (path === '/entry' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          state: 'active',
          adminId: '8e3a6200-4d85-4abd-a790-000000000999',
          role: actorRole,
          permissions: actorRole === 'owner' ? ['viewMetrics', 'accountSupport', 'suspension'] : actorPermissions,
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
          adminId: '8e3a6200-4d85-4abd-a790-000000000999',
          role: actorRole,
          permissions: actorRole === 'owner' ? ['viewMetrics', 'accountSupport', 'suspension'] : actorPermissions,
          freshMfa,
        }),
      });
      return;
    }

    if (path === '/mfa/verification' && request.method() === 'POST') {
      const body = request.postDataJSON() as { code: string };
      if (body.code === '401401') {
        await route.fulfill({
          status: 401,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'authentication_required', title: 'Sign in required', status: 401 }),
        });
        return;
      }
      if (body.code === '000000') {
        await route.fulfill({
          status: 403,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'invalid_totp', title: 'Invalid code', status: 403 }),
        });
        return;
      }
      freshMfa = true;
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({ state: 'active', freshMfa: true }),
      });
      return;
    }

    if (path === '/support/accounts/lookup' && request.method() === 'POST') {
      if (actorRole !== 'owner' && !actorPermissions.includes('accountSupport')) {
        await route.fulfill({
          status: 403,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'insufficient_admin_permissions', title: 'Forbidden', status: 403 }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          accountId,
          registeredEmail: email,
          verificationStatus: 'verified',
          accountStatus: currentAccountStatus,
          signedUpAt: '2026-11-09T13:10:00Z',
        }),
      });
      return;
    }

    if (path === `/support/accounts/${accountId}/status` && request.method() === 'PUT') {
      if (forceDropSuspensionOnCommit) {
        forceDropSuspensionOnCommit = false;
        actorPermissions = ['accountSupport'];
        await route.fulfill({
          status: 403,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'insufficient_admin_permissions', title: 'Forbidden', status: 403 }),
        });
        return;
      }
      if (force404OnNextCommit) {
        force404OnNextCommit = false;
        await route.fulfill({
          status: 404,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'account_not_found', title: 'Account not found', status: 404 }),
        });
        return;
      }
      if (forceFreshMfaOnNextCommit) {
        forceFreshMfaOnNextCommit = false;
        freshMfa = false;
        await route.fulfill({
          status: 403,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'fresh_mfa_required', title: 'Fresh verification required', status: 403 }),
        });
        return;
      }
      const idemKey = request.headers()['idempotency-key'] ?? '';
      const body = request.postDataJSON() as { action: 'suspend' | 'reinstate'; reasonCode: string };
      commitCalls.push({ action: body.action, reasonCode: body.reasonCode, idemKey });

      if (force503Count > 0) {
        force503Count -= 1;
        await route.fulfill({
          status: 503,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({ code: 'clerk_sync_failed', title: 'Provider unavailable', status: 503 }),
        });
        return;
      }

      if (forceConflictOnNextCommit) {
        forceConflictOnNextCommit = false;
        currentAccountStatus = 'restricted';
        await route.fulfill({
          status: 409,
          headers,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            code: 'account_lifecycle_conflict',
            title: 'Account already restricted',
            status: 409,
            current: {
              accountId,
              registeredEmail: email,
              verificationStatus: 'verified',
              accountStatus: 'restricted',
              signedUpAt: '2026-11-09T13:10:00Z',
            },
          }),
        });
        return;
      }

      currentAccountStatus = body.action === 'suspend' ? 'restricted' : 'active';
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({
          accountId,
          registeredEmail: email,
          verificationStatus: 'verified',
          accountStatus: currentAccountStatus,
          signedUpAt: '2026-11-09T13:10:00Z',
        }),
      });
      return;
    }

    await route.fulfill({ status: 404, headers, body: '{}' });
  });

  // 1. Owner access -> switch to Support+Suspension staff & 3-phase Suspend flow
  await page.goto(`${origin}/admin/support`);
  const lookupInput = page.getByLabel('Registered email or account ID');
  await lookupInput.fill(email);
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.getByRole('button', { name: 'Suspend account' })).toBeVisible();

  actorRole = 'staff';
  await page.goto(`${origin}/admin/support`);
  await lookupInput.fill(email);
  await page.getByRole('button', { name: 'Find account' }).click();

  await expect(page.getByText('Account record')).toBeVisible();
  const suspendTrigger = page.getByRole('button', { name: 'Suspend account' });
  await expect(suspendTrigger).toBeVisible();

  // Keyboard Escape dismissal & focus restoration
  await suspendTrigger.click();
  const dialog = page.getByRole('dialog', { name: 'Suspend account?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Suspend account?' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(suspendTrigger).toBeFocused();

  // Open again and check focus trap + exact A07 target/copy/placeholder + missing reason + reflow
  await suspendTrigger.click();
  await expect(dialog.getByText(email)).toBeVisible();
  await expect(dialog.getByText(accountId)).toBeVisible();
  await expect(dialog.getByText('Current status')).toHaveCount(0);
  await expect(
    dialog.getByText(
      'This removes hosted access immediately, stops sync, and invalidates existing hosted sessions and grants. A monitoring session already running offline keeps its local warnings within its existing limits.',
    ),
  ).toBeVisible();
  await expect(dialog.getByLabel('Reason').locator('option').first()).toHaveText('Select a reason.');

  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 640, 2);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Focus trap check: Shift+Tab from heading lands on last focusable button (Cancel)
  await dialog.getByRole('heading', { name: 'Suspend account?' }).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();

  // Reject empty reason
  await dialog.getByRole('button', { name: 'Continue to verification' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Select an approved reason before continuing.');
  await expect(dialog.getByLabel('Reason')).toHaveAttribute('aria-invalid', 'true');

  // Select approved reason -> Verify phase
  await dialog.getByLabel('Reason').selectOption('controlledUseEligibility');
  await dialog.getByRole('button', { name: 'Continue to verification' }).click();

  await expect(dialog.getByRole('heading', { name: 'Suspend account?' })).toBeFocused();
  await expect(dialog.getByText('Controlled-use conditions or eligibility breach')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Can’t use your authenticator?' })).toHaveAttribute('href', '/admin/recovery');

  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 320);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Invalid TOTP keeps selected reason & focuses OTP input
  const otpInput = dialog.getByLabel(/code/i).first();
  await otpInput.fill('000000');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(dialog.getByRole('alert')).toContainText('That code couldn’t be verified.');
  await expect(dialog.getByText('Controlled-use conditions or eligibility breach')).toBeVisible();

  // Valid TOTP -> Confirm phase
  await otpInput.fill('123456');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(dialog.getByText('Identity verified')).toBeVisible();
  await expect(dialog.getByText('Controlled-use conditions or eligibility breach')).toBeVisible();

  await checkViewportReflow(page, 1440);
  await checkViewportReflow(page, 1024);
  await checkViewportReflow(page, 320);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Ambiguous 503 retry preserves exact Idempotency-Key and reasonCode
  force503Count = 1;
  await dialog.getByRole('button', { name: 'Suspend account' }).click();
  await expect(dialog.getByRole('alert')).toContainText('We couldn’t confirm the account change');
  await dialog.getByRole('button', { name: 'Suspend account' }).click();

  await expect(dialog).toBeHidden();
  expect(commitCalls).toHaveLength(2);
  expect(commitCalls[0].action).toBe('suspend');
  expect(commitCalls[0].reasonCode).toBe('controlledUseEligibility');
  expect(commitCalls[1].idemKey).toBe(commitCalls[0].idemKey);

  await expect(page.getByText('Account suspended')).toBeVisible();
  await expect(page.getByText('Restricted', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Request recovery email' })).toHaveCount(0);
  const reinstateTrigger = page.getByRole('button', { name: 'Reinstate account' });
  await expect(reinstateTrigger).toBeVisible();
  await expect(reinstateTrigger).toBeFocused();

  // 2. Reinstate flow + fresh_mfa_required handling with reason preserved
  await reinstateTrigger.click();
  const reinstateDialog = page.getByRole('dialog', { name: 'Reinstate account?' });
  await expect(
    reinstateDialog.getByText(
      'The driver must sign in again to regain eligible hosted access and sync. Reconnecting an MCP client requires fresh consent.',
    ),
  ).toBeVisible();
  await reinstateDialog.getByLabel('Reason').selectOption('eligibilityVerified');
  await reinstateDialog.getByRole('button', { name: 'Continue to verification' }).click();
  await reinstateDialog.getByLabel(/code/i).first().fill('123456');
  await reinstateDialog.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(reinstateDialog.getByText('Identity verified')).toBeVisible();

  forceFreshMfaOnNextCommit = true;
  await reinstateDialog.getByRole('button', { name: 'Reinstate account' }).click();
  // Returned to Verify step with reason preserved
  await expect(reinstateDialog.getByText('Controlled-use eligibility confirmed')).toBeVisible();
  await reinstateDialog.getByLabel(/code/i).first().fill('123456');
  await reinstateDialog.getByRole('button', { name: 'Verify to continue' }).click();
  await reinstateDialog.getByRole('button', { name: 'Reinstate account' }).click();

  await expect(reinstateDialog).toBeHidden();
  await expect(page.getByText('Account reinstated')).toBeVisible();
  await expect(page.getByText('Active', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Request recovery email' })).toBeVisible();

  // 3. Conflict refresh (`409 account_lifecycle_conflict`) resets to updated Review
  await page.getByRole('button', { name: 'Suspend account' }).click();
  await dialog.getByLabel('Reason').selectOption('accountSecurityRisk');
  await dialog.getByRole('button', { name: 'Continue to verification' }).click();
  await dialog.getByLabel(/code/i).first().fill('123456');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  forceConflictOnNextCommit = true;
  await dialog.getByRole('button', { name: 'Suspend account' }).click();
  await expect(reinstateDialog).toBeVisible();
  await expect(reinstateDialog.getByRole('alert')).toContainText('Account status changed while you were working');

  // 4. Mid-dialog suspension permission loss closes ONLY modal and keeps Account Support open
  await page.getByRole('dialog', { name: 'Reinstate account?' }).getByLabel('Reason').selectOption('securityResolved');
  await page.getByRole('dialog', { name: 'Reinstate account?' }).getByRole('button', { name: 'Continue to verification' }).click();
  await page.getByRole('dialog', { name: 'Reinstate account?' }).getByLabel(/code/i).first().fill('123456');
  await page.getByRole('dialog', { name: 'Reinstate account?' }).getByRole('button', { name: 'Verify to continue' }).click();
  forceDropSuspensionOnCommit = true;
  await page.getByRole('dialog', { name: 'Reinstate account?' }).getByRole('button', { name: 'Reinstate account' }).click();

  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Your suspension permission was removed.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Support actions' })).toBeFocused();
  await expect(page.getByText('Account record')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reinstate account' })).toHaveCount(0);
  await expect(page.getByText('No support actions are available for this account.')).toBeVisible();

  // 5. Target unavailable (`404`) during commit clears record & focuses lookup
  actorPermissions = ['accountSupport', 'suspension'];
  currentAccountStatus = 'active';
  await page.goto(`${origin}/admin/support`);
  await page.getByLabel('Registered email or account ID').fill(email);
  await page.getByRole('button', { name: 'Find account' }).click();
  await page.getByRole('button', { name: 'Suspend account' }).click();
  await dialog.getByLabel('Reason').selectOption('misuseOrAbuse');
  await dialog.getByRole('button', { name: 'Continue to verification' }).click();
  await dialog.getByLabel(/code/i).first().fill('123456');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  force404OnNextCommit = true;
  await dialog.getByRole('button', { name: 'Suspend account' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('No account matches that email or account ID.')).toBeVisible();
  await expect(page.getByLabel('Registered email or account ID')).toBeFocused();

  // 6. Session loss (401) during Verify tears down immediately, then full staff revocation clears state
  await page.getByLabel('Registered email or account ID').fill(email);
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.getByText('Account record')).toBeVisible();
  await page.getByRole('button', { name: 'Suspend account' }).click();
  await dialog.getByLabel('Reason').selectOption('misuseOrAbuse');
  await dialog.getByRole('button', { name: 'Continue to verification' }).click();
  await dialog.getByLabel(/code/i).first().fill('401401');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(page.getByText('Account record')).toHaveCount(0);

  await page.goto(`${origin}/admin/support`);
  await page.getByLabel('Registered email or account ID').fill(email);
  await page.getByRole('button', { name: 'Find account' }).click();
  await expect(page.getByText('Account record')).toBeVisible();
  forceRevokeAllOnNextRequest = true;
  await page.getByRole('button', { name: 'Suspend account' }).click();
  await dialog.getByLabel('Reason').selectOption('misuseOrAbuse');
  await dialog.getByRole('button', { name: 'Continue to verification' }).click();
  await dialog.getByLabel(/code/i).first().fill('123456');
  await dialog.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(page.getByText('Account record')).toHaveCount(0);
});

test('Suspension-only staff cannot open Account Support', async ({ page }) => {
  await installSignedInAdminClerk(page, { driver: 'susp-only', email: 'susponly@example.net' });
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
          adminId: '8e3a6200-4d85-4abd-a790-000000000888',
          role: 'staff',
          permissions: ['suspension'],
        }),
      });
    }
    if (path === '/session') {
      return route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          adminId: '8e3a6200-4d85-4abd-a790-000000000888',
          role: 'staff',
          permissions: ['suspension'],
          freshMfa: false,
        }),
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, body: '{}' });
  });

  await page.goto(`${origin}/admin/support`);
  await expect(page.getByLabel('Registered email or account ID')).toHaveCount(0);
});

test('Driver session survives offline past 10s, transitions to P07 on reconnect keeping locked encrypted queue, recovers on reinstate, and clears M08 chat', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await installSyntheticCamera(page);
  await signInFixture(page, 'driver-lifecycle-170');

  const accountId = 'driver-life-170';
  let restricted = false;
  let networkOffline = false;
  let chatRestricted = false;
  let chatTurnCount = 0;
  let deviceIdBound = '';
  let activeSessionId = '';
  const unwrapCalls: number[] = [];

  await page.route(`${api}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return respondToPreflight(route);
    if (networkOffline) {
      return route.abort('internetdisconnected');
    }

    const url = new URL(req.url());
    const path = url.pathname;

    if (restricted) {
      return route.fulfill({
        status: 403,
        headers: corsHeaders,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          code: 'account_restricted',
          title: 'Account restricted',
          status: 403,
          supportContact: 'support@example.net',
        }),
      });
    }

    if (path === '/api/v1/account') {
      return route.fulfill({ headers: corsHeaders, json: { accountId, status: 'active', verified: true } });
    }
    if (path === '/api/v1/account/readiness') {
      return route.fulfill({ headers: corsHeaders, json: { destination: 'readiness', accountId, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/workspace') {
      return route.fulfill({ headers: corsHeaders, json: { destination: 'dashboard', accountId, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/chat') {
      return route.fulfill({ headers: corsHeaders, json: { destination: 'chat', accountId, acceptedVersion: 'controlled-use-1' } });
    }
    if (path === '/api/v1/account/session-context') {
      const sid = url.searchParams.get('sessionId') ?? activeSessionId;
      return route.fulfill({
        headers: corsHeaders,
        json: {
          destination: url.searchParams.get('destination'),
          accountId,
          acceptedVersion: 'controlled-use-1',
          sessionId: sid,
          deviceId: deviceIdBound,
          state: 'active',
        },
      });
    }
    if (path === '/api/v1/account/preferences') {
      return route.fulfill({ headers: corsHeaders, json: { cameraDeviceId: cameraId, warningAudio: false, warningVisibility: 'default' } });
    }
    if (path === '/api/v1/recording-consent') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          revision: 'consent-0',
          settings: { enabled: false, behaviors: [], preSeconds: 3, postSeconds: 3 },
          catalog: {
            version: 'phase-1-fixture-1',
            behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking' },
          },
        },
      });
    }
    if (path === '/api/v1/emergency-contacts') {
      return route.fulfill({
        headers: corsHeaders,
        json: { contacts: [], maxContacts: 3, locationConsent: { decided: false, shareLocation: false } },
      });
    }
    if (path === '/api/v1/qualification/reaching') {
      return route.fulfill({
        headers: corsHeaders,
        json: { state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1', summary: 'Pending', gates: [] },
      });
    }
    if (path === '/api/v1/device-keys' && req.method() === 'PUT') {
      const body = req.postDataJSON() as Record<string, unknown>;
      deviceIdBound = String(body.deviceId ?? '');
      return route.fulfill({ headers: corsHeaders, json: body });
    }
    if (path === '/api/v1/device-keys/unwrap' && req.method() === 'POST') {
      const body = req.postDataJSON() as { wrappedKey: string };
      unwrapCalls.push(1);
      return route.fulfill({
        headers: corsHeaders,
        json: { dataKey: createHash('sha256').update(body.wrappedKey).digest('base64url') },
      });
    }
    if (path === '/api/v1/sessions' && req.method() === 'GET') {
      return route.fulfill({ headers: corsHeaders, json: { items: [], nextCursor: null } });
    }
    if (/^\/api\/v1\/sessions\/[^/]+\/incidents\/[^/]+$/.test(path) && req.method() === 'PUT') {
      return route.fulfill({ headers: corsHeaders, json: { state: 'registered' } });
    }
    const sessionMatch = /^\/api\/v1\/sessions\/([0-9a-f-]+)(?:\/(sync|finalization|analytics))?$/i.exec(path);
    if (sessionMatch) {
      const sid = sessionMatch[1];
      const sub = sessionMatch[2];
      if (!sub && req.method() === 'PUT') {
        const body = req.postDataJSON() as Record<string, unknown>;
        activeSessionId = sid;
        deviceIdBound = String(body.deviceId ?? '');
        return route.fulfill({
          status: 201,
          headers: corsHeaders,
          json: {
            sessionId: sid,
            startedAt: body.startedAt,
            endedAt: null,
            state: 'active',
            analyticsState: 'pending',
            lastDurableObservationMs: null,
            versions: body.versions,
          },
        });
      }
      if (!sub && req.method() === 'GET') {
        return route.fulfill({
          headers: corsHeaders,
          json: {
            sessionId: sid,
            startedAt: new Date().toISOString(),
            endedAt: null,
            state: 'active',
            analyticsState: 'pending',
            lastDurableObservationMs: null,
            versions: { catalog: 'phase-1-fixture-1', model: 'm1', policy: 'p1' },
          },
        });
      }
      if (sub === 'sync' && req.method() === 'GET') {
        return route.fulfill({ headers: corsHeaders, json: { sessionId: sid, receipts: [], durableItemIds: [] } });
      }
      if (sub === 'sync' && req.method() === 'PUT') {
        const body = req.postDataJSON() as { items?: Array<{ itemId: string }> };
        const receipts = (body.items ?? []).map((item) => ({
          itemId: item.itemId,
          status: 'committed',
          detail: null,
          durableAt: new Date().toISOString(),
        }));
        return route.fulfill({ headers: corsHeaders, json: { sessionId: sid, receipts } });
      }
    }

    // M08 Temporary Chat routes
    if (path === '/api/v1/connections/chat' && req.method() === 'GET') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          providers: [
            {
              provider: 'chatgpt',
              qualification: 'qualified',
              connection: 'connected',
              consent: 'granted',
              disclosureVersion: 'chat-disclosure-1',
              disclosure: 'Synthetic disclosure.',
            },
          ],
        },
      });
    }
    if (path === '/api/v1/connections/chat/chatgpt/messages' && req.method() === 'POST') {
      chatTurnCount += 1;
      const body = req.postDataJSON() as { conversationId: string };
      if (chatRestricted) {
        return route.fulfill({
          status: 403,
          headers: corsHeaders,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            code: 'account_restricted',
            title: 'Account restricted',
            status: 403,
            supportContact: 'support@example.net',
          }),
        });
      }
      return route.fulfill({
        headers: corsHeaders,
        json: {
          conversationId: body.conversationId,
          reply: `Chat response #${chatTurnCount}`,
          scope: [],
          generatedAt: '2026-11-25T10:00:00Z',
        },
      });
    }

    return route.fulfill({ status: 404, headers: corsHeaders, json: { code: 'resource_unavailable' } });
  });

  await page.goto(`${origin}/account/readiness`);
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false');
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(page).toHaveURL(/\/account\/session\?session=/);
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({ timeout: 15_000 });

  // Seed an additional offline record inside rafiq-private-store and go offline >10s (destinationRecheckInterval)
  await page.evaluate(async ({ accountId, sessionUuid }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('rafiq-private-store');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['items'], 'readwrite');
    tx.objectStore('items').put({
      key: `${accountId}:${sessionUuid}:offline-170`,
      ownerId: accountId,
      sessionId: sessionUuid,
      itemId: 'offline-170',
      kind: 'observation',
      payload: 'ZW5jcnlwdGVk',
      queuedAt: Date.now(),
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, { accountId, sessionUuid: activeSessionId || 'fallback-170' });

  // Go offline while monitoring session is active; wait >11s so 10s interval ticks without killing session
  networkOffline = true;
  await page.context().setOffline(true);
  await page.waitForTimeout(11_000);
  await expect(page.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();

  // Admin suspends account while driver was offline; driver reconnects
  restricted = true;
  networkOffline = false;
  await page.context().setOffline(false);

  // Expect immediate P07 transition with locked queued recording copy & support link
  await expect(page.getByRole('heading', { name: 'Account restricted' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('New sessions and hosted synchronization are blocked.')).toBeVisible();
  await expect(
    page.getByText('Queued recordings on this device remain encrypted and locked until your account is reinstated and you sign in again.'),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'support@example.net' })).toHaveAttribute(
    'href',
    'mailto:support@example.net',
  );

  // Encrypted queued records remain persisted in IndexedDB while P07 is active
  expect(unwrapCalls.length).toBeGreaterThan(0);
  const retainedItems = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('rafiq-private-store');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['items'], 'readonly');
    const all = await new Promise<unknown[]>((resolve, reject) => {
      const req = tx.objectStore('items').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return all.length;
  });
  expect(retainedItems).toBeGreaterThanOrEqual(1);

  // Reinstatement + fresh sign-in restores driver access & key unwrap works cleanly
  restricted = false;
  await signInFixture(page, 'driver-reinstated-170');
  await page.goto(`${origin}/account/readiness`);
  await expect(main.getByRole('button', { name: 'Enable camera' })).toBeVisible();

  // M08 Temporary Chat clears volatile state on 403 account_restricted and routes to P07
  await page.goto(`${origin}/account/chat?provider=chatgpt`);
  const promptInput = page.getByLabel('Your question');
  await promptInput.fill('How was my driving today?');
  await page.getByRole('button', { name: /send/i }).click();
  await expect(page.getByText('Chat response #1', { exact: true })).toBeVisible();

  chatRestricted = true;
  await promptInput.fill('Follow up after suspension');
  await page.getByRole('button', { name: /send/i }).click();
  await expect(page.getByRole('heading', { name: 'Account restricted' })).toBeVisible();
  await expect(page.getByText('Chat response #1')).toHaveCount(0);
});
