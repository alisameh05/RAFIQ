import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { analysisFixtureApi, analysisFixtureOrigin as origin, signInFixture } from './analysis-fixture';
import { expectPenLayout } from './pen-fidelity';

const account = analysisFixtureApi + '/account';

async function capture(page: Page, info: TestInfo, frame: string) {
  const path = info.outputPath(frame + '.png');
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await info.attach(frame, { path, contentType: 'image/png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}

const publication = {
  version: 'conditions-v2',
  stationary: 'Set up and use driver controls while stationary.',
  supervised: 'Follow the approved procedure for supervised testing.',
  camera: 'Check the front-facing camera at readiness.',
  recording: 'Choose separately whether to record incident clips.',
};

test.beforeEach(async ({ page }) => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  await signInFixture(page, 'penGuards');
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('P06 highlights updated terms and keeps a single save announcement', async ({ page }, info) => {
  await page.route(account, route => route.fulfill({ json: {
    status: 'onboardingRequired', verified: true, acceptedVersion: 'conditions-v1',
  } }));
  const saving = Promise.withResolvers<void>();
  await page.route(account + '/controlled-use', async route => {
    if (route.request().method() === 'PUT') {
      await saving.promise;
      return route.fulfill({ status: 503, json: { code: 'account_unavailable' } });
    }
    return route.fulfill({ json: publication });
  });
  await page.goto(origin + '/account');
  const main = page.getByRole('main');
  await expect(main.getByRole('status')).toContainText('The conditions have been updated');
  await expect(main.getByRole('status')).toHaveCSS('background-color', 'rgb(23, 36, 39)');
  await expectPenLayout(page, main, info);
  await page.setViewportSize({ width: 1024, height: 900 });
  await capture(page, info, 'xN1UB');
  await main.getByRole('checkbox').check();
  const submit = main.getByRole('button', { name: 'Accept and continue' });
  await expect(submit).toHaveCSS('background-color', 'rgb(255, 252, 225)');
  await submit.click();
  await expect(main.getByRole('status')).toHaveText('Saving acceptance…');
  await expect(submit.locator('circle')).toHaveCSS('animation-name', 'none');
  await capture(page, info, 'jIdNG');
  saving.resolve();
  await expect(main.getByRole('alert')).toContainText('safe to retry');
  await expect(submit.locator('circle')).toHaveCount(0);
  await expect(submit).toBeFocused();
  await capture(page, info, 'SRPkr');
});

test('P06 first visit, retry, version conflict and sign-out stay private', async ({ page }, info) => {
  let available = false;
  let published = publication.version;
  await page.route(account, route => route.fulfill({ json: {
    status: 'onboardingRequired', verified: true, acceptedVersion: null,
  } }));
  await page.route(account + '/controlled-use', route => {
    if (!available) return route.fulfill({ status: 503, json: { code: 'account_unavailable' } });
    if (route.request().method() === 'PUT') {
      published = 'conditions-v3';
      return route.fulfill({ status: 409, json: { code: 'controlled_use_changed' } });
    }
    return route.fulfill({ json: { ...publication, version: published } });
  });

  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto(origin + '/account');
  const main = page.getByRole('main');
  await expect(main.getByRole('alert')).toContainText('could not be loaded');
  await capture(page, info, 'K2ADY');
  available = true;
  await main.getByRole('button', { name: 'Retry loading conditions' }).click();
  await expect(main.getByText(publication.stationary)).toBeVisible();
  await expect(main.getByText(/conditions have been updated/)).toHaveCount(0);
  await expectPenLayout(page, main, info);
  await page.setViewportSize({ width: 320, height: 900 });
  await capture(page, info, 'Fbser');
  await page.setViewportSize({ width: 1024, height: 900 });
  await main.getByRole('checkbox').check();
  await main.getByRole('button', { name: 'Accept and continue' }).click();
  await expect(main.getByRole('alert')).toContainText('The conditions changed');
  await expect(main.getByRole('checkbox')).not.toBeChecked();
  await capture(page, info, 'limIb');

  await page.evaluate(() => {
    const { Clerk } = window as unknown as { Clerk: { signOut: () => Promise<void> } };
    Clerk.signOut = () => new Promise((_, reject) => {
      window.addEventListener('fail-sign-out', () => reject(new Error('Fixture')), { once: true });
    });
  });
  await main.getByRole('button', { name: 'Sign out' }).click();
  await expect(main.getByRole('heading', { name: 'Signing out…' })).toBeFocused();
  await expect(main.getByRole('checkbox')).toHaveCount(0);
  await capture(page, info, 'YoOTT');
  await page.evaluate(() => { window.dispatchEvent(new Event('fail-sign-out')); });
  await expect(main.getByRole('button', { name: 'Retry sign-out' })).toBeVisible();
  await capture(page, info, 'Y3nIV');
});

test('P07 keeps local records locked with only the support and fresh sign-in actions', async ({ page }, info) => {
  await page.route(account, route => route.fulfill({ status: 403, json: {
    code: 'account_restricted', supportContact: 'support@example.net', displayName: 'Hidden Driver',
  } }));
  await page.goto(origin + '/account/dashboard');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'Account restricted' })).toBeFocused();
  await expect(main.getByRole('link')).toHaveAttribute('href', 'mailto:support@example.net');
  await expect(main.getByRole('button')).toHaveAccessibleName('Sign in');
  await expect(main).not.toContainText('Hidden Driver');
  await expect(main).toContainText('expire on schedule');
  await expectPenLayout(page, main, info);
  await page.setViewportSize({ width: 320, height: 900 });
  await capture(page, info, 'LzdfP');
});

for (const [path, label, href] of [
  ['links/missing', 'Return to Dashboard', 'dashboard'],
  ['replay?clip=missing', 'Back to Clips', 'clips'],
  ['report?id=missing', 'Back to reports', 'reports'],
  ['detail?session=4de23697-05fa-4cad-8492-c0df246423a1', 'Back to Sessions', 'sessions'],
]) {
  test('P08 offers only safe returns for ' + path, async ({ page }, info) => {
    await page.route(analysisFixtureApi + '/**', route => route.request().url() === account
      ? route.fulfill({ json: { accountId: 'pen-guards', status: 'active', verified: true } })
      : route.fulfill({ status: 404, json: { code: 'resource_unavailable', detail: 'Hidden resource' } }));
    await page.goto(origin + '/account/' + path);
    const main = page.getByRole('main');
    await expect(main.getByText('This item is unavailable.', { exact: true })).toBeVisible();
    await expect(main).not.toContainText('Hidden resource');
    await page.keyboard.press('Tab');
    const back = main.getByRole('link', { name: label });
    await expect(back).toBeFocused();
    await expect(back).toHaveAttribute('href', '/account/' + href);
    await expectPenLayout(page, main, info);
    await page.setViewportSize({ width: 320, height: 640 });
    await capture(page, info, 'P08-320');
  });
}
