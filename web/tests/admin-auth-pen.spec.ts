import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi, analysisFixtureOrigin as origin, corsHeaders, respondToPreflight, signInFixture,
} from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

test.beforeEach(async ({ page }) => {
  test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1' || !origin, 'Requires the isolated local web fixture.');
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('A01 signed-out staff entry reflows and skips the logo', async ({ page }, info) => {
  await page.route('https://clerk.example.test/**', route => route.abort());
  await page.addInitScript(() => {
    const signIn = { status: 'needs_identifier' };
    const resources = { client: { signIn, sessions: [] }, session: null, user: null, organization: null };
    const snapshot = { signIn, fetchStatus: 'idle', errors: {} };
    Object.defineProperty(window, 'Clerk', { configurable: true, value: {
      loaded: true, ...resources, __internal_lastEmittedResources: resources,
      __internal_state: {
        signInSignal: () => snapshot,
        __internal_effect(effect: () => void) { effect(); return () => {}; },
      },
      on(event: string, listener: (status: string) => void) {
        if (event === 'status') queueMicrotask(() => listener('ready'));
      },
      off() {},
      addListener(listener: (res: object) => void) {
        queueMicrotask(() => listener(resources));
        return () => {};
      },
    } });
  });
  await page.goto(origin + '/admin');
  await expect(page.getByRole('heading', { name: 'Staff sign in' })).toBeVisible();
  await expectPenLayout(page, authShell(page), info);
  await page.getByRole('link', { name: 'Skip to content' }).press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
});

function authShell(page: Page) {
  return page.getByRole('main').locator('..');
}

test('A01 checks an invitation, then replaces the static scanner with the eligible action', async ({ page }, info) => {
  await signInFixture(page, 'admin-visual');
  const gate = Promise.withResolvers<void>();
  await page.route(analysisFixtureApi + '/admin/invitations/check', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    await gate.promise;
    await route.fulfill({ headers: corsHeaders, json: { status: 'eligible' } });
  });
  await page.goto(origin + '/admin/invite/invite_fixture_a01');
  const scanner = page.getByRole('status', { name: 'Checking invitation' });
  try {
    await expect(scanner).toBeVisible();
    await expect(page.getByRole('main').getByRole('status')).toHaveCount(1);
    await expectPenLayout(page, authShell(page), info);
    await expect(scanner).toHaveCSS('background-image', /scanner-still\.png/);
    await expect(scanner.locator('svg')).toHaveCount(0);
    await expect(page.getByRole('img', { name: 'RAFIQ' })).toBeVisible();
  } finally {
    gate.resolve();
  }
  await expect(page.getByRole('button', { name: 'Accept invitation' })).toBeVisible();
  await expect(scanner).toHaveCount(0);
  await expectPenLayout(page, authShell(page), info);
});

for (const step of ['QR', 'manual key', 'verify', 'recovery codes']) {
  test('A02 enrollment reflows at ' + step, async ({ page }, info) => {
    await signInFixture(page, 'admin-visual');
    await page.route(analysisFixtureApi + '/admin/**', async route => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/entry')) return route.fulfill({ headers: corsHeaders, json: { state: 'enrollmentRequired' } });
      if (path.endsWith('/mfa/enrollment')) {
        return route.fulfill({ headers: corsHeaders, json: {
          enrollmentId: 'synthetic-a02',
          setupUri: 'otpauth://totp/RAFIQ:staff@example.net?secret=JBSWY3DPEHPK3PXP&issuer=RAFIQ',
          expiresAt: new Date(Date.now() + 300000).toISOString(),
        } });
      }
      if (path.endsWith('/mfa/enrollment/verification')) {
        return route.fulfill({ headers: corsHeaders, json: {
          codes: Array.from({ length: 10 }, (_, index) => 'TEST-ONLY-000' + index),
        } });
      }
      return route.abort();
    });
    await page.goto(origin + '/admin');
    await expect(page.getByRole('img', { name: 'Authenticator setup QR code' })).toBeVisible();
    if (step === 'manual key') {
      const toggle = page.getByText('Enter a setup key instead');
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByText('Show QR code instead')).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Tab');
      await expect(page.getByText('JBSWY3DPEHPK3PXP')).toBeFocused();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('JBSWY3DPEHPK3PXP');
    }
    if (step === 'verify' || step === 'recovery codes') {
      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByRole('heading', { name: 'Verify code' })).toBeFocused();
      await page.keyboard.press('Tab');
      const input = page.getByLabel('Authenticator code');
      await expect(input).toBeFocused();
      if (step === 'recovery codes') {
        await input.fill('004 219');
        await page.keyboard.press('Enter');
        await expect(page.getByRole('heading', { name: 'Save recovery codes' })).toBeFocused();
        await expect(page.getByRole('list', { name: 'Single-use recovery codes' }).getByRole('listitem')).toHaveCount(10);
      }
    }
    await expectPenLayout(page, authShell(page), info);
  });
}

for (const recovery of [false, true]) {
  const field = recovery ? 'Recovery code' : 'Authenticator code';
  test(field + ' reflows and shows a static arc only during submission', async ({ page }, info) => {
    await signInFixture(page, 'admin-visual');
    const gate = Promise.withResolvers<void>();
    await page.route(analysisFixtureApi + '/admin/**', async route => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      if (route.request().url().endsWith('/entry')) {
        return route.fulfill({ headers: corsHeaders, json: { state: 'challengeRequired' } });
      }
      await gate.promise;
      await route.fulfill({ headers: corsHeaders, status: 422, json: {
        code: recovery ? 'recovery_code_used' : 'invalid_totp_code',
      } });
    });
    await page.goto(origin + (recovery ? '/admin/recovery' : '/admin'));
    const input = page.getByLabel(field, { exact: true });
    await expect(input).toBeVisible();
    if (recovery) await expect(page.getByText(/audited deployment recovery procedure/)).toBeVisible();
    await expectPenLayout(page, authShell(page), info);
    await input.fill(recovery ? 'TEST-ONLY-0123' : '004219');
    await input.press('Enter');
    const arc = page.getByRole('main').locator('svg[role=status] circle');
    try {
      await expect(arc).toBeVisible();
      await expect(arc).toHaveCSS('animation-name', 'none');
    } finally {
      gate.resolve();
    }
    await expect(arc).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('');
    await expect(page.getByRole('main').getByRole('alert')).toContainText(
      recovery ? 'already been used' : 'Enter a new code',
    );
  });
}

for (const verified of [false, true]) {
  test('A02 sensitive action reflows ' + (verified ? 'after verification' : 'during verification'), async ({ page }, info) => {
    await signInFixture(page, 'admin-owner');
    const owner = {
      adminId: '8e3a6200-4d85-4abd-a790-000000000001',
      role: 'owner', state: 'active', permissions: ['viewMetrics', 'accountSupport', 'suspension'],
    };
    await page.route(analysisFixtureApi + '/admin/**', async route => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/entry')) return route.fulfill({ headers: corsHeaders, json: owner });
      if (path.endsWith('/session')) return route.fulfill({ headers: corsHeaders, json: { ...owner, freshMfa: true } });
      if (path.endsWith('/staff')) return route.fulfill({ headers: corsHeaders, json: {
        items: [{ ...owner, version: 1 }], nextCursor: null,
      } });
      if (path.endsWith('/mfa/verification')) return route.fulfill({ headers: corsHeaders, status: 204 });
      return route.abort();
    });
    await page.goto(origin + '/admin/staff');
    const trigger = page.getByRole('button', { name: 'Invite staff' });
    await trigger.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Registered email').fill('staff@example.net');
    await dialog.getByRole('button', { name: 'Review invitation' }).click();
    const input = dialog.getByLabel('Authenticator code');
    await expect(input).toBeVisible();
    if (verified) {
      await input.fill('004219');
      await dialog.getByRole('button', { name: 'Verify to continue' }).click();
      await expect(dialog.getByRole('button', { name: 'Create invitation' })).toBeVisible();
    }
    for (const width of [1440, 1024, 390, 320, 720]) {
      await page.setViewportSize({ width, height: width === 720 ? 450 : 900 });
      await expect.poll(() => dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      if (width === 1440 || width === 390) {
        const path = info.outputPath('pen-' + width + '.png');
        await page.screenshot({ path, animations: 'disabled' });
        await info.attach('pen-' + width, { path, contentType: 'image/png' });
      }
    }
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  });
}
