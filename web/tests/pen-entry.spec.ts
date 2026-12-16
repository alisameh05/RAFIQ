import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectPenLayout } from './pen-fidelity';

// P02–P05 Pen fidelity for #195. Runs against the local fixture with a synthetic Clerk
// client, so no provider, credential or driving data leaves the browser.
const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const google = process.env.RAFIQ_GOOGLE_FIXTURE;
const apple = process.env.RAFIQ_APPLE_FIXTURE;
const known = 'driver@example.net';

test.beforeEach(async ({ page }) => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated local web fixture.');
  // Motion assertions must not depend on the host's reduced-motion setting.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

type Mock = { holdPassword?: boolean; callbackAttempt?: string; activeSession?: boolean };

async function syntheticClerk(page: Page, options: Mock = {}) {
  // Provider fixtures run a development Clerk key, which expects its browser cookie.
  if (google || apple) {
    await page.context().addCookies([{ url: origin!, name: '__clerk_db_jwt', value: 'synthetic-development-browser' }]);
  }
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.addInitScript(({ known, holdPassword, callbackAttempt, activeSession }) => {
    class ProviderError {
      static kind = 'ClerkAPIResponseError';
      errors;
      constructor(code: string, readonly status = 400, readonly retryAfter = 0) {
        this.errors = [{ code }];
      }
    }
    const ok = { error: null };
    const fail = (code: string) => ({ error: new ProviderError(code) });
    const released = (name: string, held: boolean) => held
      ? new Promise<void>((resolve) => window.addEventListener(name, () => resolve(), { once: true }))
      : Promise.resolve();
    // A Google return held in flight, so the callback handoff can be observed before it settles.
    if (callbackAttempt && !sessionStorage.getItem('rafiq.google-attempt')) {
      sessionStorage.setItem('rafiq.google-attempt', JSON.stringify({
        query: 'attempt=' + callbackAttempt, signInId: 'sia_synthetic', startedAt: Date.now(),
      }));
    }
    const signIn = {
      id: callbackAttempt ? 'sia_synthetic' : null,
      async reload() { await released('synthetic-callback', true); return signIn; },
      status: 'needs_identifier',
      createdSessionId: null as string | null,
      firstFactorVerification: { error: null, status: null },
      supportedSecondFactors: [{ strategy: 'email_code', safeIdentifier: known }],
      async password({ emailAddress, password }: { emailAddress: string; password: string }) {
        await released('synthetic-password', holdPassword);
        if (activeSession) return fail('session_exists');
        if (emailAddress !== known || password !== 'Fixture-Road-42') return fail('form_password_incorrect');
        signIn.status = 'needs_second_factor';
        return ok;
      },
      async reset() { signIn.status = 'needs_identifier'; return ok; },
      async create() {
        // The provider button uses Clerk's throwing client resource rather than the { error } one.
        if (activeSession) throw new ProviderError('session_exists');
        return ok;
      },
      mfa: { async sendEmailCode() { return ok; }, async verifyEmailCode() { return fail('form_code_incorrect'); } },
      async finalize() { return ok; },
      resetPasswordEmailCode: {
        async sendCode() { return ok; },
        async verifyCode({ code }: { code: string }) {
          if (code === '222222') return fail('verification_expired');
          if (code !== '424242') return fail('form_code_incorrect');
          signIn.status = 'needs_new_password';
          return ok;
        },
        async submitPassword({ password }: { password: string }) {
          if (password === 'Breached-Road-42') return fail('form_password_pwned');
          if (password === 'Expired-Road-42') return fail('sign_in_attempt_expired');
          if (password === 'Offline-Road-42') throw new TypeError('Failed to fetch');
          signIn.status = 'complete';
          return ok;
        },
      },
    };
    const signUp = {
      status: null as string | null,
      emailAddress: null as string | null,
      hasPassword: false,
      unverifiedFields: [] as string[],
      verifications: {
        emailAddress: { strategy: null as string | null, status: null as string | null },
        async sendEmailCode() { signUp.verifications.emailAddress.strategy = 'email_code'; return ok; },
        async verifyEmailCode() { return fail('form_code_incorrect'); },
      },
      async password({ emailAddress, password }: { emailAddress: string; password: string }) {
        if (activeSession) return fail('session_exists');
        if (password.length < 8) return { error: Object.assign(new ProviderError('form_password_length_too_short'),
          { errors: [{ code: 'form_password_length_too_short', longMessage: 'Passwords must be 8 characters or more.' }] }) };
        signUp.emailAddress = emailAddress;
        signUp.hasPassword = true;
        signUp.unverifiedFields = ['email_address'];
        signUp.status = 'missing_requirements';
        return ok;
      },
      async update() { return ok; },
      async finalize() { return ok; },
    };
    const client = { signIn, signUp, sessions: [] };
    const resources = { client, session: null, user: null, organization: null };
    // Clerk reads these through useSyncExternalStore, so each snapshot must stay stable.
    const signInSnapshot = { signIn, fetchStatus: 'idle', errors: {} };
    const signUpSnapshot = { signUp, fetchStatus: 'idle', errors: {} };
    const clerk = {
      loaded: true, ...resources, __internal_lastEmittedResources: resources,
      __internal_state: {
        signInSignal: () => signInSnapshot,
        signUpSignal: () => signUpSnapshot,
        __internal_effect(effect: () => void) { effect(); return () => {}; },
      },
      on(event: string, listener: (status: string) => void) {
        if (event === 'status') queueMicrotask(() => listener('ready'));
      },
      off() {},
      buildUrlWithAuth(url: string) { return url; },
      addListener(listener: (state: object) => void) {
        queueMicrotask(() => listener(resources));
        return () => {};
      },
    };
    Object.defineProperty(window, 'Clerk', { value: clerk });
  }, { known, holdPassword: Boolean(options.holdPassword), callbackAttempt: options.callbackAttempt ?? '',
    activeSession: Boolean(options.activeSession) });
}

const rgb = { canvas: 'rgb(14, 16, 15)', ink: 'rgb(255, 252, 225)', field: 'rgb(24, 27, 24)', cyan: 'rgb(0, 186, 226)' };

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error('Expected a rendered element.');
  return bounds;
}

async function shot(page: Page, name: string) {
  const path = test.info().outputPath(name + '.png');
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await test.info().attach(name, { path, contentType: 'image/png' });
}

/** Desktop 1440 follows the 1672 canvas; 390 follows the stacked narrow frames. */
async function expectEntryGeometry(page: Page, field: Locator, action: Locator) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const art = page.locator('.pen-entry-artwork');
  await expect(art).toBeVisible();
  expect(Math.round((await box(art)).width)).toBe(758);
  const logo = page.getByRole('banner').getByRole('img', { name: 'RAFIQ' });
  const mark = await box(logo);
  expect([Math.round(mark.x), Math.round(mark.y), Math.round(mark.width)]).toEqual([54, 22, 236]);
  expect(Math.round((await box(field)).height)).toBe(60);
  expect(Math.round((await box(action)).height)).toBe(66);
  await expect(field).toHaveCSS('background-color', rgb.field);
  await expect(action).toHaveCSS('background-color', rgb.ink);
  await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-size', '68.904px');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(art).toBeHidden();
  const narrow = await box(logo);
  expect([Math.round(narrow.x), Math.round(narrow.y), Math.round(narrow.width)]).toEqual([20, 18, 236]);
  expect(Math.round((await box(field)).height)).toBe(52);
  expect(Math.round((await box(action)).height)).toBe(52);
  expect(Math.round((await box(field)).x)).toBe(24);
  await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-size', '39px');
  await page.setViewportSize({ width: 1440, height: 900 });
}

test.describe('local entry', () => {
  test.beforeEach(() => {
    test.skip(Boolean(google || apple), 'Provider fixtures cover P02 and provider states.');
  });

  test('P04 matches the Pen frame, animates RafiqLogo and reflows with reduced motion', async ({ page }, info) => {
    await syntheticClerk(page, { holdPassword: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/sign-in?entry=account');
    const root = page.locator('.pen-entry');
    await expectPenLayout(page, root, info);

    const email = page.getByLabel('Email address', { exact: true });
    const submit = page.getByRole('button', { name: 'Sign in', exact: true });
    await expectEntryGeometry(page, email, submit);
    await expect(page.getByText('Sign in to continue to your requested page.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Recover access' })).toBeVisible();
    await expect(page.locator('.pen-entry-or')).toHaveCount(0);
    await shot(page, 'p04-default-1440');

    const logo = page.getByRole('banner').getByRole('img', { name: 'RAFIQ' });
    await expect(logo.locator('mask')).toHaveCount(5);
    await expect.poll(() => logo.evaluate(svg => svg.getAnimations({ subtree: true })
      .filter(animation => animation.effect?.getTiming().duration === 4000).length)).toBe(2);

    // Submitting: the compact cyan arc spins inside the busy primary, then stops on completion.
    await email.fill(known);
    const password = page.getByLabel('Password', { exact: true });
    await password.fill('wrong-fixture-password');
    await password.press('Enter');
    const busy = page.getByRole('button', { name: 'Signing in…' });
    await expect(busy).toBeDisabled();
    const arc = busy.locator('svg[role=status] circle');
    await expect(arc).toHaveCSS('stroke', rgb.cyan);
    await expect(arc).toHaveCSS('animation-duration', '1s');
    await shot(page, 'p04-submitting-1440');
    await page.evaluate(() => window.dispatchEvent(new Event('synthetic-password')));
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('Check your email and password, then try again.');
    await expect(page.locator('.pen-entry svg[role=status]')).toHaveCount(0);
    await expect(password).toHaveAttribute('aria-invalid', 'true');
    await expect(password).toHaveCSS('border-color', 'rgb(255, 172, 92)');
    await shot(page, 'p04-rejected-1440');

    // Reveal toggle keeps the label exact and is keyboard operable.
    await password.fill('peek');
    const reveal = page.getByRole('button', { name: 'Show password' });
    await reveal.press('Enter');
    await expect(reveal).toHaveAttribute('aria-pressed', 'true');
    await expect(password).toHaveAttribute('type', 'text');

    await page.setViewportSize({ width: 390, height: 844 });
    await email.focus();
    await shot(page, 'p04-narrow-focus-390');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(logo.locator('mask')).toHaveCount(0);
    await expect(page.locator('.pen-entry h1 span span')).toHaveCount(0);
  });

  test('P03 challenge uses the six-box CodeInput with cyan caret, paste and error highlight', async ({ page, context }) => {
    await syntheticClerk(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/sign-in');
    await page.getByLabel('Email address', { exact: true }).fill(known);
    await page.getByLabel('Password', { exact: true }).fill('Fixture-Road-42');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeFocused();
    await page.getByRole('button', { name: 'Send verification code' }).press('Enter');
    const code = page.getByLabel('Verification code');
    await expect(code).toBeFocused();
    const boxes = page.locator('.pen-entry-code span[aria-hidden]');
    await expect(boxes).toHaveCount(6);
    const [first, second] = [await box(boxes.nth(0)), await box(boxes.nth(1))];
    expect(Math.round(first.height)).toBe(90);
    expect(Math.round(second.x - first.x - first.width)).toBe(20);
    await expect(boxes.nth(0)).toHaveCSS('border-top-color', rgb.cyan);
    await expect(boxes.nth(0)).toHaveCSS('border-top-width', '3px');
    await expect(code).toHaveCSS('outline-style', 'solid');

    await code.pressSequentially('12');
    await expect(boxes.nth(2)).toHaveCSS('border-top-color', rgb.cyan);
    await code.press('ArrowLeft');
    await expect(boxes.nth(1)).toHaveCSS('border-top-color', rgb.cyan);
    await code.press('Shift+Home');
    await expect(boxes.nth(0)).toHaveCSS('background-color', rgb.cyan);
    await code.fill('');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(() => navigator.clipboard.writeText('424 242'));
    await code.press('Control+V');
    await expect(code).toHaveValue('424242');
    await expect(boxes.nth(5)).toHaveText('2');
    await shot(page, 'p03-code-1440');

    await code.press('Enter');
    await expect(page.getByRole('main').getByRole('alert')).toContainText('incorrect');
    await code.blur();
    await expect(boxes.nth(0)).toHaveCSS('border-top-color', 'rgb(255, 172, 92)');
    await shot(page, 'p03-rejected-1440');

    await page.setViewportSize({ width: 320, height: 844 });
    const narrow = await box(boxes.nth(0));
    expect(Math.round(narrow.height)).toBe(52);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await shot(page, 'p03-rejected-320');
  });

  test('P05 moves through all four recovery steps with RouteTransition and generic replies', async ({ page }, info) => {
    await syntheticClerk(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/sign-in/recover?entry=account');
    await expectPenLayout(page, page.locator('.pen-entry'), info);
    const email = page.getByLabel('Email address', { exact: true });
    const request = page.getByRole('button', { name: 'Request reset code' });
    await expectEntryGeometry(page, email, request);
    await expect(page.getByRole('link', { name: 'Back to sign in' })).toBeVisible();
    await shot(page, 'p05-fresh-1440');
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'p05-fresh-390');
    await page.setViewportSize({ width: 1440, height: 900 });

    await email.fill('someone@example.net');
    await email.press('Enter');
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    await expect(page.getByRole('main').getByRole('status')).toHaveText(/If that address can receive a reset code/);
    const code = page.getByLabel('Reset code');
    await expect(code).toBeFocused();
    await expect(page.locator('.pen-entry-code span[aria-hidden]')).toHaveCount(6);
    await expect(page.getByRole('button', { name: 'Resend code' })).toHaveAttribute('aria-disabled', 'true');
    await shot(page, 'p05-code-1440');

    await code.fill('222222');
    await code.press('Enter');
    await expect(page.getByRole('main').getByRole('alert')).toContainText('expired');
    const resend = page.getByRole('button', { name: 'Resend code' });
    await expect(resend).toBeFocused();
    await expect(resend).toHaveCSS('background-color', rgb.ink);
    await page.setViewportSize({ width: 320, height: 844 });
    await shot(page, 'p05-expired-320');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: 'Use a different email' }).click();
    await expect(email).toBeFocused();
    await email.fill(known);
    await email.press('Enter');
    await expect(code).toBeFocused();
    await code.fill('424242');
    await code.press('Enter');
    const password = page.getByLabel('New password');
    await expect(password).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
    await shot(page, 'p05-password-1440');
    await password.fill('New-Fixture-Road-42');
    await page.getByRole('button', { name: 'Show password' }).click();
    await expect(password).toHaveAttribute('type', 'text');
    await password.press('Enter');
    const heading = page.getByRole('heading', { name: 'Password reset' });
    await expect(heading).toBeFocused();
    await expect(page.getByRole('main').getByRole('status')).toHaveText('Password reset.');
    await expect(page.getByText('Your new password is ready to use.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveCSS('background-color', rgb.ink);
    await shot(page, 'p05-complete-1440');
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'p05-complete-390');
  });
});

test.describe('local recovery edge states', () => {
  test.beforeEach(() => {
    test.skip(Boolean(google || apple), 'Provider fixtures cover P02 and provider states.');
  });

  test('P05 corrections, restart and unknown reset status follow the Pen edge frames', async ({ page }) => {
    await syntheticClerk(page);
    // The installed clock would freeze heading reveals, so this state check runs with static motion.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto(origin + '/sign-in/recover');
    const email = page.getByLabel('Email address', { exact: true });
    const alert = page.getByRole('main').getByRole('alert');
    await email.press('Enter');
    await expect(alert).toHaveText('Enter your email address.');
    await expect(email).toBeFocused();
    await email.fill('driver@');
    await email.press('Enter');
    await expect(alert).toHaveText('Enter a valid email address, such as name@example.com.');
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await shot(page, 'p05-malformed-1024');

    const toPassword = async () => {
      await email.fill(known);
      await email.press('Enter');
      const code = page.getByLabel('Reset code');
      await expect(code).toBeFocused();
      await code.fill('12');
      await code.press('Enter');
      await expect(alert).toHaveText('Enter the full reset code.');
      await code.fill('424242');
      await code.press('Enter');
      await expect(page.getByLabel('New password')).toBeFocused();
    };
    await toPassword();
    const password = page.getByLabel('New password');
    await password.press('Enter');
    await expect(alert).toHaveText('Enter a new password.');
    await password.fill('Breached-Road-42');
    await password.press('Enter');
    await expect(alert).toHaveText('Choose a password that hasn’t appeared in a data breach.');
    await expect(password).toHaveValue('');
    await page.setViewportSize({ width: 320, height: 844 });
    await shot(page, 'p05-rejected-password-320');
    await page.setViewportSize({ width: 1024, height: 768 });

    await password.fill('Expired-Road-42');
    await password.press('Enter');
    await expect(page.getByRole('heading', { name: 'Start recovery again' })).toBeFocused();
    await expect(page.getByText('This recovery link can’t be used. Request a new reset code to continue.')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'p05-restart-390');
    await page.getByRole('button', { name: 'Start again' }).click();
    await expect(email).toBeFocused();

    await page.setViewportSize({ width: 1280, height: 720 });
    // The same address keeps its 30 s resend cooldown across a restart.
    await expect(page.getByRole('button', { name: 'Request reset code' })).toBeDisabled();
    await page.clock.fastForward(31_000);
    await toPassword();
    await password.fill('Offline-Road-42');
    await password.press('Enter');
    await expect(page.getByRole('heading', { name: 'Reset status unknown' })).toBeFocused();
    await expect(page.locator('.pen-entry .entry-status')).toBeEmpty();
    await expect(page.getByText('We couldn’t confirm the reset. Try signing in with your new password.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/sign-in');
    await shot(page, 'p05-unknown-1280');
  });
});

test('email sign-in explains an account already signed in on this browser', async ({ page }) => {
  await syntheticClerk(page, { activeSession: true });
  await page.goto(origin + '/sign-in');
  await page.getByLabel('Email address', { exact: true }).fill(known);
  await page.getByLabel('Password', { exact: true }).fill('Fixture-Road-42');
  await page.getByLabel('Password', { exact: true }).press('Enter');
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toContainText('An account is already signed in on this browser.');
  await expect(alert.getByRole('link', { name: 'Open that account' })).toHaveAttribute('href', '/account');
});

test.describe('provider entry', () => {
  test('P02 matches the Pen registration frame with qualified providers and P03 code entry', async ({ page }, info) => {
    test.skip(google !== 'open', 'Requires open test signup with Google qualified.');
    await syntheticClerk(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/sign-up');
    await expect(page.getByRole('heading', { name: 'Create an account' })).toBeVisible();
    await expectPenLayout(page, page.locator('.pen-entry'), info);
    const email = page.getByLabel('Email address', { exact: true });
    await expectEntryGeometry(page, email, page.getByRole('button', { name: 'Create account' }));
    const provider = page.getByRole('button', { name: 'Continue with Google' });
    await expect(provider).toHaveAttribute('data-provider-state', 'qualified');
    await expect(provider.locator('path[fill="var(--rafiq-provider-blue)"]')).toHaveCount(1);
    expect(Math.round((await box(provider)).height)).toBe(65);
    await expect(page.locator('.pen-entry-or')).toHaveText('or');
    await shot(page, 'p02-default-1440');
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'p02-default-390');
    await page.setViewportSize({ width: 1440, height: 900 });

    await email.fill('new-driver@example.net');
    const password = page.getByLabel('Password', { exact: true });
    await password.fill('short');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('Passwords must be 8 characters or more.');
    await expect(password).toBeFocused();
    await shot(page, 'p02-rejected-password-1440');
    await password.fill('Open-Road-Fixture-42');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeVisible();
    await expect(page.getByText('new-driver@example.net', { exact: true })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Verification code' })).toBeFocused();
    await shot(page, 'p03-signup-1440');
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'p03-signup-390');
  });

  test('signup states the password length and explains an account already signed in on this browser', async ({ page }) => {
    test.skip(google !== 'open', 'Requires open test signup with Google qualified.');
    await syntheticClerk(page, { activeSession: true });
    await page.goto(origin + '/sign-up');
    const password = page.getByLabel('Password', { exact: true });
    await expect(password).toHaveAccessibleDescription(/at least 15 characters/);
    const alert = page.getByRole('main').getByRole('alert');
    const current = alert.getByRole('link', { name: 'Open that account' });

    await page.getByLabel('Email address', { exact: true }).fill('new-driver@example.net');
    await password.fill('Open-Road-Fixture-42');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(alert).toContainText('An account is already signed in on this browser.');
    await expect(current).toHaveAttribute('href', '/account');

    await page.goto(origin + '/sign-in');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(alert).toContainText('An account is already signed in on this browser.');
    await expect(current).toHaveAttribute('href', '/account');
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
  });

  test('the Google callback handoff plays the Face Scanner and stops it when the return settles', async ({ page }) => {
    test.skip(google !== 'open', 'Requires the enabled Google callback.');
    const attempt = 'abf906df-9c96-4ccc-af9c-cf01e1f8c0f2';
    await syntheticClerk(page, { callbackAttempt: attempt });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + '/sign-in/google/callback?attempt=' + attempt);
    await expect(page.getByRole('heading', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Finishing Google sign-in…' })).toBeVisible();
    const scanner = page.locator('.pen-entry-scanner > [aria-hidden] > [role=status]');
    await expect(scanner.locator('svg')).toBeVisible();
    const frame = await scanner.locator('svg').innerHTML();
    await expect.poll(() => scanner.locator('svg').innerHTML()).not.toBe(frame);
    await shot(page, 'p04-google-callback-1440');
    await page.evaluate(() => window.dispatchEvent(new Event('synthetic-callback')));
    await expect(page).toHaveURL(origin + '/sign-in?google=failed');
    await expect(page.locator('.pen-entry-scanner')).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('alert')).toContainText('didn’t finish');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(origin + '/sign-in/google/callback?attempt=' + attempt);
    await expect(scanner).toHaveCSS('background-image', /scanner-still\.png/);
    await expect(scanner.locator('svg')).toHaveCount(0);
  });

  test('provider theme states show qualified marks and the canceled return', async ({ page }) => {
    test.skip(!google && !apple, 'Requires a provider fixture.');
    await syntheticClerk(page);
    const provider = google ? 'google' : 'apple';
    const name = google ? 'Google' : 'Apple';
    const qualified = google ? google !== 'off' : apple !== 'off';
    await page.goto(origin + '/sign-in?' + provider + '=cancelled');
    const action = page.getByRole('button', { name: 'Continue with ' + name });
    if (!qualified) {
      await expect(action).toHaveCount(0);
      return;
    }
    await expect(action).toHaveAttribute('data-provider-state', 'cancelled');
    await expect(action).toHaveCSS('border-top-color', 'rgb(255, 172, 92)');
    await expect(page.getByRole('main').getByRole('alert')).toBeFocused();
    await expect(page.locator('.pen-entry-or')).toHaveCount(1);
    if (apple === 'held') {
      // The Apple held fixture also qualifies Google: the Pen "Both providers qualified" frame.
      await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveAttribute('data-provider-state', 'qualified');
      await expect(action).toBeVisible();
    }
    await shot(page, 'p04-' + provider + '-cancelled-1440');
  });
});
