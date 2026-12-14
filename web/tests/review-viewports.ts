import { expect, type Page } from '@playwright/test';

export const reviewViewports = [[1440, 1], [1024, 1], [390, 1], [320, 1], [1440, 2]] as const;

export async function verifyReviewLayout(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(await page.evaluate(() => document.getAnimations().filter(a => a.playState === 'running').length)).toBe(0);
}
