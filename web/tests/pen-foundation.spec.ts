import { expect, test } from '@playwright/test';
import { expectLoaders, expectPenLayout, expectSafetyCalm } from './pen-fidelity';

test.skip(process.env.RAFIQ_LANDING_LOCAL !== '1', 'Uses the local-only Next fixture');

test('Pen foundations reflow with local type, instantaneous warnings and static reduced motion', async ({ page }, info) => {
  const externalFonts: string[] = [];
  page.on('request', request => {
    if (request.resourceType() === 'font' && new URL(request.url()).origin !== process.env.RAFIQ_LANDING_PENDING_ORIGIN) {
      externalFonts.push(request.url());
    }
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(process.env.RAFIQ_LANDING_PENDING_ORIGIN + '/pen/preview');
  await expectPenLayout(page, page.getByRole('main'), info);
  expect(externalFonts).toEqual([]);
  const scanner = page.getByRole('status', { name: 'Scanning' });
  const arc = page.getByRole('status', { name: 'Syncing' });
  await expectLoaders(scanner, arc, 'static');
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expectLoaders(scanner, arc, 'playing');
  const logo = page.getByRole('img', { name: 'RAFIQ' }).first();
  await expect(logo.locator('mask')).toHaveCount(5);
  await expect(logo.locator('mask path').last()).toHaveCSS('animation-delay', '0.68s');
  await expect.poll(() => logo.evaluate(svg => svg.getAnimations({ subtree: true })
    .filter(animation => animation.effect?.getTiming().duration === 4000).length)).toBe(2);
  await expectSafetyCalm(page.locator('[data-safety-calm]'));
  await expect(page.getByRole('timer')).toHaveText('12');
  const stop = page.getByRole('button', { name: 'Finish' });
  await stop.click();
  await expectLoaders(scanner, arc, 'done');
  const restart = page.getByRole('button', { name: 'Restart' });
  await expect(restart).toBeFocused();
  await restart.click();
  await expectLoaders(scanner, arc, 'playing');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectLoaders(scanner, arc, 'static');
  await expect(logo.locator('mask')).toHaveCount(0);
});

test('keyboard operation and focus return survive showcase transitions', async ({ page }) => {
  await page.goto(process.env.RAFIQ_LANDING_PENDING_ORIGIN + '/pen/preview');
  const tab = page.getByRole('tab', { name: 'Today' });
  await tab.press('ArrowRight');
  const next = page.getByRole('tab', { name: 'Week' });
  await expect(next).toBeFocused();
  await expect(next).toHaveAttribute('aria-selected', 'true');
  await page.getByLabel('Code').fill('012345');
  await expect(page.getByLabel('Code')).toHaveValue('012345');
  await page.getByRole('button', { name: 'Details' }).click();
  const open = page.getByRole('button', { name: 'Review' });
  await open.click();
  await expect(page.getByRole('dialog', { name: 'Session review' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
});
