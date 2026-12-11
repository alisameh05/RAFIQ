import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  respondToPreflight,
} from './analysis-fixture';

const adminApi = 'https://accounts.example.test/api/v1/admin';

async function installClerkSignInMock(page: Page, initialEmail = 'omar@example.net') {
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.addInitScript(({ initialEmail }) => {
    class ProviderError {
      static kind = 'ClerkAPIResponseError';
      errors;
      constructor(code: string, readonly status = 400, readonly retryAfter = 0) {
        this.errors = [{ code }];
      }
    }
    const ok = { error: null };
    const fail = (code: string, status?: number, retryAfter?: number) => ({
      error: new ProviderError(code, status, retryAfter),
    });

    const signIn = {
      status: 'needs_identifier',
      supportedSecondFactors: [{ strategy: 'email_code', safeIdentifier: initialEmail }],
      async reset() {
        signIn.status = 'needs_identifier';
        return ok;
      },
      async password({ emailAddress, password }: { emailAddress: string; password: string }) {
        if (password !== 'Staff-Road-42') return fail('form_password_incorrect');
        signIn.status = 'complete';
        signIn.supportedSecondFactors = [{ strategy: 'email_code', safeIdentifier: emailAddress }];
        return ok;
      },
      mfa: {
        async sendEmailCode() {
          return ok;
        },
        async verifyEmailCode() {
          signIn.status = 'complete';
          return ok;
        },
      },
      async finalize({
        navigate,
      }: {
        navigate: (state: { session: object; decorateUrl: (path: string) => string }) => void;
      }) {
        document.cookie = '__session=signed_in_staff; path=/';
        document.cookie = '__client_uat=' + Math.floor(Date.now() / 1000) + '; path=/';
        navigate({ session: {}, decorateUrl: (path) => path });
        return ok;
      },
    };

    const client = { signIn, sessions: [] };
    const resources = { client, session: null, user: null, organization: null };
    const snapshot = { signIn, fetchStatus: 'idle', errors: {} };
    Object.defineProperty(window, 'Clerk', {
      configurable: true,
      value: {
        loaded: true,
        ...resources,
        __internal_lastEmittedResources: resources,
        __internal_state: {
          signInSignal: () => snapshot,
          __internal_effect(effect: () => void) {
            effect();
            return () => {};
          },
        },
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
  }, { initialEmail });
}

async function installSignedInAdminClerk(
  page: Page,
  {
    driver = 'admin-omar',
    email = 'omar@example.net',
  }: { driver?: string; email?: string } = {},
) {
  const { userId, sessionId, token, now } = fixtureIdentity(driver);
  await page.context().addCookies([
    { url: origin!, name: '__session', value: token },
    { url: origin!, name: '__client_uat', value: String(now) },
  ]);
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.addInitScript(({ userId, sessionId, token, email }) => {
    const buildResources = (uId: string, sId: string, tok: string, mail: string) => {
      const session = {
        id: sId,
        status: 'active',
        getToken: async () => tok,
        lastActiveToken: { jwt: { claims: { sub: uId, sid: sId, sts: 'active' } } },
      };
      return {
        client: { sessions: [session] },
        session,
        organization: null,
        user: {
          id: uId,
          deleteSelfEnabled: false,
          primaryEmailAddress: { id: 'idn_admin', emailAddress: mail },
        },
      };
    };

    let resources = buildResources(userId, sessionId, token, email);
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
    window.addEventListener('rafiq-admin-switch', (event) => {
      const detail = (event as CustomEvent<{ userId: string; sessionId: string; token: string; email: string }>).detail;
      resources = buildResources(detail.userId, detail.sessionId, detail.token, detail.email);
      Object.assign(clerk, resources, { __internal_lastEmittedResources: resources });
      for (const listener of listeners) listener(resources);
    });
  }, { userId, sessionId, token, email });
  return { userId, sessionId, token };
}

async function checkViewportReflowAndFocus(page: Page, width: number, zoom = 1) {
  await page.setViewportSize({ width, height: 800 });
  if (zoom !== 1) {
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, zoom);
  }
  try {
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    const heading = page.getByRole('heading', { level: 1 });
    await heading.focus();
    await page.keyboard.press('Tab');
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      const style = el ? getComputedStyle(el) : null;
      return {
        tag: el?.tagName ?? '',
        matches: Boolean(el?.matches(':focus-visible')),
        outlineStyle: style?.outlineStyle ?? 'none',
        outlineWidth: style?.outlineWidth ?? '0px',
      };
    });
    expect(focusInfo.matches).toBe(true);
    expect(focusInfo.outlineStyle).not.toBe('none');
    expect(focusInfo.outlineWidth).not.toBe('0px');
  } finally {
    if (zoom !== 1) {
      await page.evaluate(() => {
        document.documentElement.style.zoom = '';
      });
    }
  }
}

test.beforeEach(() => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated local web fixture.');
});

test('A01 signed-out staff shell excludes public signup and admin nav and rejects non-admin drivers', async ({ page, browser }) => {
  await installClerkSignInMock(page, 'driver@example.net');
  await page.goto(origin + '/admin');
  await expect(page.getByRole('heading', { level: 1, name: 'Staff sign in' })).toBeVisible();
  await expect(page.getByText('Staff access is by invitation.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create account' })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Administration' })).toHaveCount(0);

  await page.getByLabel('Email address').fill('driver@example.net');
  await page.getByLabel('Password', { exact: true }).fill('wrong');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Check your email and password, then try again.');

  // Password reveal button toggles input type
  const pwInput = page.getByLabel('Password', { exact: true });
  await expect(pwInput).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(pwInput).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect(pwInput).toHaveAttribute('type', 'password');

  // Signed-in non-admin driver sees Staff access required with no admin nav
  const signedInContext = await browser.newContext();
  try {
    const signedInPage = await signedInContext.newPage();
    await installSignedInAdminClerk(signedInPage, { driver: 'non-admin', email: 'driver@example.net' });
    await signedInPage.route(adminApi + '/entry', (route) =>
      route.request().method() === 'OPTIONS'
        ? respondToPreflight(route)
        : route.fulfill({
            headers: { ...corsHeaders, 'cache-control': 'private, no-store' },
            json: { state: 'invitationRequired', adminId: null, role: null, permissions: [] },
          }),
    );
    await signedInPage.goto(origin + '/admin');
    await expect(signedInPage.getByRole('heading', { level: 1, name: 'Staff access required' })).toBeVisible();
    await expect(signedInPage.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await expect(signedInPage.getByRole('navigation', { name: 'Administration' })).toHaveCount(0);
  } finally {
    await signedInContext.close();
  }
});

test('A01 invitation states, A01-C01 reduced motion, identity switch abort, and reflow at 320px/200% zoom', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installSignedInAdminClerk(page, {
    driver: 'wrong-user',
    email: 'very.long.wrong.account.address+staging@subdomain.example.net',
  });

  let checkMode: 'hold' | 'wrongAccount' | 'used' | 'expired' | 'invalid' | 'fail' | 'eligible' = 'hold';
  const hold: { release: (() => void) | null } = { release: null };
  let redeemMode: 'ambiguous' | 'ok' = 'ambiguous';

  await page.route(adminApi + '/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(req.url()).pathname.replace('/api/v1/admin', '');
    if (path === '/invitations/check') {
      if (checkMode === 'hold') {
        await new Promise<void>((resolve) => {
          hold.release = resolve;
        });
        return route.fulfill({ headers: corsHeaders, json: { status: 'wrongAccount' } });
      }
      if (checkMode === 'fail') {
        return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'admin_unavailable', title: 'Unavailable' } });
      }
      return route.fulfill({ headers: corsHeaders, json: { status: checkMode } });
    }
    if (path === '/invitations/redemption') {
      if (redeemMode === 'ambiguous') {
        return route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'admin_unavailable', title: 'Timeout' } });
      }
      return route.fulfill({
        headers: corsHeaders,
        json: { state: 'enrollmentRequired', adminId: '00000000-0000-4000-8000-000000000014', role: 'staff', permissions: ['accountSupport'] },
      });
    }
    if (path === '/entry') {
      return route.fulfill({
        headers: corsHeaders,
        json:
          redeemMode === 'ok'
            ? { state: 'enrollmentRequired', adminId: '00000000-0000-4000-8000-000000000014', role: 'staff', permissions: ['accountSupport'] }
            : { state: 'invitationRequired', adminId: null, role: null, permissions: [] },
      });
    }
    if (path === '/mfa/enrollment') {
      return route.fulfill({
        status: 201,
        headers: corsHeaders,
        json: {
          enrollmentId: '00000000-0000-4000-8000-000000000016',
          setupUri: 'otpauth://totp/RAFIQ:omar@example.net?secret=JBSWY3DPEHPK3PXP&issuer=RAFIQ',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, json: {} });
  });

  await page.goto(origin + '/admin/invite/invite_fixture_b8');
  await expect(page.getByText('Checking invitation…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);

  // Switch identity while check is pending -> stale response ignored, new identity checked cleanly
  checkMode = 'wrongAccount';
  const switched = fixtureIdentity('other-user');
  await page.evaluate(
    ({ userId, sessionId, token }) => {
      window.dispatchEvent(
        new CustomEvent('rafiq-admin-switch', {
          detail: { userId, sessionId, token, email: 'very.long.wrong.account.address+staging@subdomain.example.net' },
        }),
      );
    },
    switched,
  );
  hold.release?.();
  await expect(page.getByRole('heading', { name: 'Use the account that received this invitation' })).toBeVisible();
  await expect(page.getByText('omar@example.net')).toHaveCount(0);
  await checkViewportReflowAndFocus(page, 320);
  await checkViewportReflowAndFocus(page, 390, 2);

  // Used / expired / temporary failure states
  for (const state of ['used', 'expired', 'invalid'] as const) {
    checkMode = state;
    await page.goto(origin + '/admin/invite/invite_fixture_b8');
    await expect(page.getByRole('heading', { name: 'This invitation is unavailable' })).toBeVisible();
    await expect(page.getByText('Contact a RAFIQ Owner for help with your invitation.')).toBeVisible();
    if (state === 'used') {
      await expect(page.getByRole('button', { name: 'Staff sign in' })).toBeVisible();
    }
  }

  checkMode = 'fail';
  await page.goto(origin + '/admin/invite/invite_fixture_b8');
  await expect(page.getByRole('heading', { name: 'We couldn’t check the invitation' })).toBeVisible();
  checkMode = 'eligible';
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('Invitation ready to accept')).toBeVisible();
  await expect(page.getByText('Next, set up your authenticator app.')).toBeVisible();

  // Ambiguous redemption failure resolves state before retrying into A02 enrollment
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(page.getByRole('heading', { name: 'We couldn’t confirm acceptance' })).toBeVisible();
  await page.getByRole('button', { name: 'Check invitation status' }).click();
  await expect(page.getByText('Invitation ready to accept')).toBeVisible();
  redeemMode = 'ok';
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Set up authenticator' })).toBeVisible();
});

test('A02 three-step enrollment, OTP paste/leading zeros, copy fallback, step-up without auto-commit, scoped landing, and teardown', async ({ page }) => {
  await installSignedInAdminClerk(page, { driver: 'admin-omar', email: 'omar@example.net' });

  let adminState: 'enrollmentRequired' | 'active' | 'revoked' = 'enrollmentRequired';
  let permissions: Array<'viewMetrics' | 'accountSupport' | 'suspension'> = ['accountSupport'];
  let role: 'owner' | 'staff' = 'staff';
  let invitePosts = 0;
  let verifyAttempts = 0;

  await page.route(adminApi + '/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(req.url()).pathname.replace('/api/v1/admin', '');
    if (path === '/entry') {
      if (adminState === 'revoked') {
        return route.fulfill({
          headers: corsHeaders,
          json: { state: 'accessRevoked', adminId: '00000000-0000-4000-8000-000000000014', role, permissions: [] },
        });
      }
      return route.fulfill({
        headers: corsHeaders,
        json: { state: adminState, adminId: '00000000-0000-4000-8000-000000000014', role, permissions },
      });
    }
    if (path === '/session') {
      return route.fulfill({
        headers: corsHeaders,
        json: { adminId: '00000000-0000-4000-8000-000000000014', role, permissions, freshMfa: true },
      });
    }
    if (path === '/mfa/enrollment') {
      return route.fulfill({
        status: 201,
        headers: corsHeaders,
        json: {
          enrollmentId: '00000000-0000-4000-8000-000000000016',
          setupUri: 'otpauth://totp/RAFIQ:omar@example.net?secret=JBSWY3DPEHPK3PXP&issuer=RAFIQ',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      });
    }
    if (path === '/mfa/enrollment/verification') {
      const body = req.postDataJSON() as { code: string };
      verifyAttempts++;
      if (body.code === '999999') {
        return route.fulfill({
          status: 422,
          headers: corsHeaders,
          json: { code: 'invalid_totp_code', title: 'Invalid code' },
        });
      }
      if (body.code === '888888') {
        return route.fulfill({
          status: 429,
          headers: { ...corsHeaders, 'retry-after': '1' },
          json: { code: 'rate_limited', title: 'Too many attempts' },
        });
      }
      expect(body.code).toBe('004219');
      adminState = 'active';
      return route.fulfill({
        headers: corsHeaders,
        json: { codes: ['ABCD-EFGH-2345', 'JKLM-NPQR-6789'] },
      });
    }
    if (path === '/mfa/verification') {
      return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
    }
    if (path === '/invitations') {
      invitePosts++;
      return route.fulfill({
        status: 201,
        headers: corsHeaders,
        json: {
          inviteId: '00000000-0000-4000-8000-000000000099',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          invitationPath: '/admin/invite/invite_new_99',
        },
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, json: {} });
  });

  // Override clipboard to fail first, then succeed
  await page.addInitScript(() => {
    let failCopy = true;
    Object.defineProperty(window, '__setCopyShouldFail', {
      value: (v: boolean) => { failCopy = v; },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          if (failCopy) throw new Error('denied');
        },
      },
    });
  });

  await page.goto(origin + '/admin');
  await expect(page.getByRole('heading', { level: 1, name: 'Set up authenticator' })).toBeVisible();
  await expect(page.getByText('Step 1 of 3 · Connect authenticator')).toBeVisible();
  await expect(page.getByRole('img', { name: 'Authenticator setup QR code' })).toBeVisible();

  // Manual setup key disclosure
  await page.getByText('Enter a setup key instead').click();
  await expect(page.getByText('JBSWY3DPEHPK3PXP')).toBeVisible();

  // No secrets or setupUri leaked into URL or persistent storage
  expect(page.url()).not.toContain('JBSWY3DPEHPK3PXP');
  const storageDump = await page.evaluate(() => JSON.stringify({ local: localStorage, session: sessionStorage }));
  expect(storageDump).not.toContain('JBSWY3DPEHPK3PXP');

  // Step 2: Verify code with single native labeled 6-slot OTP input
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Verify code' })).toBeFocused();
  const otpInput = page.getByLabel('Authenticator code');
  await expect(otpInput).toHaveCount(1);
  const slotLayout = await page.locator('.entry-code').evaluate((el) => ({
    display: getComputedStyle(el).display,
    slots: el.querySelectorAll('span').length,
  }));
  expect(slotLayout).toEqual({ display: 'grid', slots: 6 });

  // Incomplete code
  await otpInput.fill('12');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Enter all 6 digits.');
  await expect(otpInput).toBeFocused();

  // Rejected code clears input & refocuses
  await otpInput.fill('999 999');
  await expect(otpInput).toHaveValue('999999');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('This code didn’t work. Enter a new code from your authenticator app.');
  await expect(otpInput).toHaveValue('');

  // Rate limit displays Retry-After seconds, announces wait end, and rechecks authority before retry
  await otpInput.fill('888888');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Too many attempts. Try a new code in 1 second.');
  await expect(page.getByText('Wait complete. You can try a new code now.')).toBeVisible();

  // Valid code with leading zeros ("004 219") succeeds
  await otpInput.fill('004 219');
  await expect(otpInput).toHaveValue('004219');
  await page.getByRole('button', { name: 'Verify' }).click();
  expect(verifyAttempts).toBe(3);

  // Step 3: Save recovery codes, copy fallback/success, unchecked ack error
  await expect(page.getByRole('heading', { level: 2, name: 'Save recovery codes' })).toBeFocused();
  await expect(page.getByText('ABCD-EFGH-2345')).toBeVisible();
  await page.getByRole('button', { name: 'Copy recovery codes' }).click();
  await expect(page.getByText('Couldn’t copy. Select the codes to copy them manually.')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __setCopyShouldFail: (v: boolean) => void }).__setCopyShouldFail(false));
  await page.getByRole('button', { name: 'Copy recovery codes' }).click();
  await expect(page.getByText('Recovery codes copied')).toBeVisible();

  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Confirm that you have saved your recovery codes before continuing.');
  await page.getByLabel('I’ve saved my recovery codes').check();
  await page.getByRole('button', { name: 'Continue' }).click();

  // Support-only Staff lands on Account Support (/admin/support)
  await expect(page).toHaveURL(origin + '/admin/support');
  await expect(page.getByRole('heading', { level: 1, name: 'Account Support' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Service Health' })).toHaveCount(0);

  // Zero-permitted-views Staff sees sign-out state with no admin nav
  permissions = [];
  await page.goto(origin + '/admin');
  await expect(page.getByRole('heading', { level: 1, name: 'You don’t have access to any admin views' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Administration' })).toHaveCount(0);

  // Owner lands on Service Health (/admin/health), and step-up in /admin/staff returns Identity verified without auto-commit
  role = 'owner';
  permissions = ['viewMetrics', 'accountSupport', 'suspension'];
  await page.goto(origin + '/admin');
  await expect(page).toHaveURL(origin + '/admin/health');
  await expect(page.getByRole('heading', { level: 1, name: 'Service Health' })).toBeVisible();

  await page.goto(origin + '/admin/staff');
  await page.getByRole('button', { name: 'Invite staff' }).click();
  await page.getByLabel('Registered email').fill('newstaff@example.net');
  await page.getByRole('button', { name: 'Review invitation' }).click();
  await expect(page.getByText('Action: Invite staff')).toBeVisible();
  await expect(page.getByText('Permissions: Account support')).toBeVisible();
  await expect(page.getByText('Consequence: Grants staff access once the invitee verifies their identity and authenticator.')).toBeVisible();
  await page.getByLabel('Authenticator code').fill('123456');
  await page.getByRole('button', { name: 'Verify to continue' }).click();
  await expect(page.getByText('Identity verified')).toBeVisible();
  expect(invitePosts).toBe(0);
  await page.getByRole('button', { name: 'Create invitation' }).click();
  await expect(page.getByText('/admin/invite/invite_new_99')).toBeVisible();
  expect(invitePosts).toBe(1);
  await page.getByRole('button', { name: 'Done' }).click();

  // Immediate teardown on grant revocation
  adminState = 'revoked';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { level: 1, name: 'Staff access has been removed' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Administration' })).toHaveCount(0);

  // Viewport reflow across 1440 / 1024 / 390 / 320 and 200% zoom
  for (const width of [1440, 1024, 390, 320]) {
    await checkViewportReflowAndFocus(page, width);
  }
  await checkViewportReflowAndFocus(page, 1440, 2);
});

test('A02 returning sign-in challenge links to recovery and enforces invalid/rate-limit feedback before landing', async ({
  page,
}) => {
  await installSignedInAdminClerk(page, { driver: 'returning-owner', email: 'owner@example.net' });
  let challengeActive = false;

  await page.route(adminApi + '/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(req.url()).pathname.replace('/api/v1/admin', '');
    if (path === '/entry') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          state: challengeActive ? 'active' : 'challengeRequired',
          adminId: '00000000-0000-4000-8000-000000000001',
          role: 'owner',
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
        },
      });
    }
    if (path === '/session') {
      return route.fulfill({
        headers: corsHeaders,
        json: {
          adminId: '00000000-0000-4000-8000-000000000001',
          role: 'owner',
          permissions: ['viewMetrics', 'accountSupport', 'suspension'],
          freshMfa: true,
        },
      });
    }
    if (path === '/mfa/verification') {
      const body = req.postDataJSON() as { code: string };
      if (body.code === '999999') {
        return route.fulfill({
          status: 422,
          headers: corsHeaders,
          json: { code: 'invalid_totp_code', title: 'Invalid code' },
        });
      }
      if (body.code === '888888') {
        return route.fulfill({
          status: 429,
          headers: { ...corsHeaders, 'retry-after': '1' },
          json: { code: 'rate_limited', title: 'Too many attempts' },
        });
      }
      expect(body.code).toBe('004219');
      challengeActive = true;
      return route.fulfill({
        headers: corsHeaders,
        json: { verified: true, freshUntil: new Date(Date.now() + 900_000).toISOString() },
      });
    }
    return route.fulfill({ status: 404, headers: corsHeaders, json: { detail: 'Unhandled fixture path' } });
  });

  await page.goto(origin + '/admin');
  await expect(page.getByRole('heading', { level: 1, name: 'Verify your sign-in' })).toBeVisible();
  const recoveryLink = page.getByRole('link', { name: 'Can’t use your authenticator?' });
  await expect(recoveryLink).toHaveAttribute('href', '/admin/recovery');

  const otpInput = page.getByLabel('Authenticator code');
  await otpInput.fill('999999');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('This code didn’t work. Enter a new code from your authenticator app.');

  await otpInput.fill('888888');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveText('Too many attempts. Try a new code in 1 second.');
  await expect(page.getByText('Wait complete. You can try a new code now.')).toBeVisible();

  await otpInput.fill('004219');
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(origin + '/admin/health');
  await expect(page.getByRole('heading', { level: 1, name: 'Service Health' })).toBeVisible();
});
