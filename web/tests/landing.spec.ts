import { expect, test } from '@playwright/test';
import { expectPenLayout } from './pen-fidelity';

const pending = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const enabled = process.env.RAFIQ_LANDING_ENABLED_ORIGIN;

test('the public landing explains eligibility and preserves sign-in while signup is held', async ({ page }, testInfo) => {
  test.skip(!pending, 'Set RAFIQ_LANDING_PENDING_ORIGIN to the account-entry app with signup held.');
  await page.goto(pending!);
  await expect(page.getByRole('heading', { name: 'See what RAFIQ sees.' })).toBeVisible();
  const header = page.getByRole('banner');
  await expect(header).toContainText('For adults 18 and older');
  await expect(header).toContainText('while stationary');
  await expect(header).toContainText('approved supervised procedure');
  await expect(header).toContainText('Public signup is pending release.');
  await expect(header.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/sign-in');
  const ending = page.getByRole('region', { name: /your drive.*your story/i });
  await expect(ending).toContainText('Public signup is pending release.');
  await expect(ending.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/sign-in');
  await expect(page.getByRole('link', { name: /create account|join rafiq/i })).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.screenshot({ path: testInfo.outputPath('pending-desktop.png'), fullPage: true });
  await page.goto(new URL('/sign-up', pending).href);
  await expect(page).toHaveURL(new URL('/', pending).href);
  await expect(header.getByText('Public signup is pending release.')).toBeVisible();
});

test('both join actions navigate to the real signup form', async ({ page }, testInfo) => {
  test.skip(!enabled, 'Set RAFIQ_LANDING_ENABLED_ORIGIN to an isolated Clerk development app with signup enabled.');
  await page.goto(enabled!);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.screenshot({ path: testInfo.outputPath('enabled-desktop.png'), fullPage: true });
  for (const name of ['Create account', 'Join RAFIQ']) {
    const join = page.getByRole('link', { name, exact: true });
    await join.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new URL('/sign-up', enabled).href);
    await expect(page.getByRole('heading', { name: 'Create an account' })).toBeVisible();
    await expect(page.getByLabel('Email address', { exact: true })).toBeEditable();
    await expect(page.getByLabel('Password', { exact: true })).toBeEditable();
    await expect(page.getByRole('button', { name: 'Create account', exact: true })).toBeEnabled();
    await page.goto(enabled!);
  }
  await page.getByRole('banner').getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(new URL('/sign-in', enabled).href);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('sample evidence supports keyboard and pointer review with exact source facts', async ({ page }) => {
  test.skip(!pending, 'Requires the pending account-entry app.');
  await page.goto(pending!);
  await expect(page.getByRole('img', { name: /staged driver.*parked vehicle/i })).toBeVisible();
  const timeline = page.getByRole('group', { name: 'Sample session timeline' });
  const pause = timeline.getByRole('button', { name: 'Pause' });
  const warning = timeline.getByRole('button', { name: 'Warning' });
  const timelineStatus = page.getByRole('article', { name: 'What happened in my session?' }).getByRole('status');
  const warningStatus = timelineStatus.filter({ hasText: '00:08' });
  await expect(warningStatus).toHaveText(/00:08 · Warning.*Drowsiness observed.*Eyes closed for 2 seconds/s);
  await pause.focus();
  await page.keyboard.press('Space');
  await expect(pause).toHaveAttribute('aria-pressed', 'true');
  await expect(timelineStatus)
    .toHaveText(/00:16 · Pause.*Monitoring paused.*camera view became obstructed/s);
  await expect(page.getByRole('img', { name: 'The staged camera view is obscured' })).toBeVisible();
  await warning.click();
  await expect(warningStatus).toBeVisible();

  const chart = page.getByRole('group', { name: 'Eye-closure warnings by session' });
  for (const name of ['Session 1 0', 'Session 2 2', 'This session 1']) {
    await expect(chart.getByRole('button', { name, exact: true })).toBeVisible();
  }
  const second = chart.getByRole('button', { name: /Session 2/ });
  await second.focus();
  await page.keyboard.press('Enter');
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('status').filter({ hasText: 'Session 2' })).toHaveText('Session 2 recorded 2 eye-closure warnings.');

  const trigger = page.getByRole('button', { name: 'Open sample report' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const report = page.getByRole('dialog', { name: 'Parked session review' });
  await expect(report).toBeVisible();
  await expect(report.getByRole('button', { name: 'Close report' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(report.getByText(/Parked session, 00:08.*00:16/)).toBeVisible();
  await report.getByText('Two of three sessions included a warning', { exact: true }).click();
  await expect(report.getByText(/0 in session 1, 2 in session 2, and 1 in the parked session/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(report).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await report.getByRole('button', { name: 'Close report' }).click();
  await expect(trigger).toBeFocused();
});

test('narrow layout and 200% layout zoom reflow long content', async ({ page }, testInfo) => {
  test.skip(!pending, 'Requires the pending account-entry app.');
  for (const [width, zoom] of [[390, 1], [320, 1], [640, 2]]) {
    await page.setViewportSize({ width, height: 840 });
    await page.goto(pending!);
    await page.locator('html').evaluate((root, scale) => { root.style.zoom = String(scale); }, zoom);
    await page.getByText('Review the moments that mattered, privately.').evaluate((paragraph) => {
      paragraph.append(' ', 'A-long-eligibility-or-release-message-without-spaces-'.repeat(4));
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.getByRole('button', { name: 'Open sample report' }).click();
    const report = page.getByRole('dialog', { name: 'Parked session review' });
    await expect(report).toBeInViewport();
    await report.getByRole('button', { name: 'Close report' }).click();
    await expect(page.getByRole('region', { name: /your drive.*your story/i }).getByRole('link', { name: 'Sign in' })).toBeVisible();
    if (width === 320) await page.screenshot({ path: testInfo.outputPath('pending-320.png'), fullPage: true });
  }
});

test('graphics failure and reduced motion preserve the still, facts and controls', async ({ page }, testInfo) => {
  test.skip(!pending, 'Requires the pending account-entry app.');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...attributes: unknown[]) {
      return type.startsWith('webgl') ? null : Reflect.apply(getContext, this, [type, ...attributes]);
    } as typeof getContext;
  });
  // Exercise the actual turntable request with WebGL disabled.
  await page.route('**/landing/turntable/*.webp', (route) => route.abort());
  const failedAsset = page.waitForEvent('requestfailed', (request) => request.url().includes('/landing/turntable/'));
  await page.goto(pending!);
  const photo = page.getByRole('img', { name: /staged driver.*parked vehicle/i });
  const scene = page.locator('figure').filter({ has: photo });
  const obstruction = scene.locator('.landing-scene-obstructed');
  await scene.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top - window.innerHeight / 2));
  await expect(obstruction).toHaveCSS('opacity', '0');
  await scene.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top + node.clientHeight * 0.55));
  await expect(obstruction).toHaveCSS('opacity', '1');

  await page.getByRole('heading', { name: 'RAFIQ Agent' }).scrollIntoViewIfNeeded();
  await failedAsset;
  await expect(page.getByRole('img', { name: /Miibot, the graphite RAFIQ companion/ })).toHaveCSS('opacity', '1');
  await expect(page.getByRole('img', { name: /Miibot, the graphite RAFIQ companion/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('turntable-failure.png') });

  await page.unroute('**/landing/turntable/*.webp');
  await page.reload();
  await page.getByRole('heading', { name: 'RAFIQ Agent' }).scrollIntoViewIfNeeded();
  const still = page.getByRole('img', { name: /Miibot, the graphite RAFIQ companion/ });
  await expect(still).toHaveCSS('opacity', '0');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(still).toHaveCSS('opacity', '1');
  await expect(obstruction).toBeHidden();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('status').filter({ hasText: '00:16' })).toContainText('Monitoring paused');
  await expect(page.getByRole('region', { name: /your drive.*your story/i }).getByRole('link', { name: 'Sign in' })).toBeVisible();
});

test.describe('static HTML', () => {
  test.use({ javaScriptEnabled: false });

  test('the sample report and account controls remain readable without enhancement', async ({ page }) => {
    test.skip(!pending, 'Requires the pending account-entry app.');
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(pending!);
    await expect(page.getByText('The camera view became obstructed at 00:16.')).toBeVisible();
    await expect(page.getByText('00:16 · Monitoring paused', { exact: true })).toBeVisible();
    await expect(page.getByText('Session 2 · 2', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /warning|pause|session 2/i })).toHaveCount(0);
    await page.getByText('Open sample report', { exact: true }).filter({ visible: true }).click();
    await page.getByText('Two of three sessions included a warning', { exact: true }).filter({ visible: true }).click();
    await expect(page.getByText(/0 in session 1, 2 in session 2, and 1 in the parked session/).filter({ visible: true })).toBeVisible();
    await expect(page.getByRole('banner').getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/sign-in');
  });
});

test('P01 matches Pen tokens, animated RafiqLogo, and reflows across 1440/1024/390/320, short viewports, and 200% zoom',
  async ({ page }, testInfo) => {
    test.skip(!pending, 'Requires the pending account-entry app.');
    const externalFonts: string[] = [];
    page.on('request', request => {
      if (request.resourceType() === 'font' && new URL(request.url()).origin !== pending) {
        externalFonts.push(request.url());
      }
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(pending!);
    const landing = page.locator('.landing');
    await expectPenLayout(page, landing, testInfo);
    expect(externalFonts).toEqual([]);

    const nav = page.locator('.landing-nav');
    expect((await nav.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(76);
    const logo = page.getByRole('banner').getByRole('img', { name: 'RAFIQ' });
    await expect(logo.locator('mask')).toHaveCount(5);
    await expect.poll(() => logo.evaluate(svg => svg.getAnimations({ subtree: true })
      .filter(animation => animation.effect?.getTiming().duration === 4000).length)).toBe(2);

    // Short desktop viewport (max-height: 470px) collapses sticky stories cleanly.
    await page.setViewportSize({ width: 1440, height: 460 });
    await expect(page.locator('.landing-story')).toHaveAttribute('data-story-mode', 'static');
    await expect(page.locator('.landing-agent')).toHaveAttribute('data-agent-mode', 'static');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

    // Reduced motion collapses logo animation and sticky scroll choreography.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(logo.locator('mask')).toHaveCount(0);
    await expect(page.locator('.landing-story')).toHaveAttribute('data-story-mode', 'static');
    await expect(page.locator('.landing-agent')).toHaveAttribute('data-agent-mode', 'static');
    await expect(page.locator('[data-story-iris]')).toBeHidden();
  });

test('P01 runs 340svh lens iris-zoom, 480svh GSAP 3-chapter choreography, and GLB-to-turntable fallback',
  async ({ page }, testInfo) => {
    test.skip(!pending, 'Requires the pending account-entry app.');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(pending!);

    const story = page.locator('.landing-story');
    await expect(story).toHaveAttribute('data-story-mode', 'motion');
    const storyHeight = await story.evaluate(node => node.getBoundingClientRect().height);
    expect(storyHeight).toBeGreaterThanOrEqual(3000);

    const intro = page.locator('[data-story-intro]');
    const lens = page.locator('[data-story-lens]');
    const iris = page.locator('[data-story-iris]');
    const warning = page.locator('[data-story-warning]');
    const obstructed = page.locator('[data-story-obstructed]');
    const pause = page.locator('[data-story-pause]');

    await expect(intro).toHaveCSS('opacity', '1');
    await expect(warning).toHaveCSS('opacity', '0');

    const scrollSection = (locator: ReturnType<typeof page.locator>, fraction: number) =>
      locator.evaluate((node, progress) => {
        const rect = node.getBoundingClientRect();
        const top = rect.top + window.scrollY;
        const travel = rect.height - window.innerHeight;
        window.scrollTo({ top: top + progress * travel, behavior: 'instant' });
      }, fraction);

    // Scroll to 61% of the 340svh story: intro faded, lens scaled ~1.19x, iris open, warning visible.
    await scrollSection(story, 0.61);
    await expect.poll(async () => Number(await intro.evaluate(el => getComputedStyle(el).opacity))).toBeLessThan(0.05);
    await expect(intro).toHaveJSProperty('inert', true);
    await expect.poll(async () => {
      const transform = await lens.evaluate(el => getComputedStyle(el).transform);
      const match = /^matrix\(([^,]+)/.exec(transform);
      return match ? Number(match[1]) : 0;
    }).toBeGreaterThan(1.16);
    await expect(iris).toHaveCSS('visibility', 'visible');
    await expect.poll(async () => Number(await warning.evaluate(el => getComputedStyle(el).opacity))).toBeGreaterThan(0.95);
    await expect.poll(async () => Number(await pause.evaluate(el => getComputedStyle(el).opacity))).toBeLessThan(0.05);
    await page.screenshot({ path: testInfo.outputPath('p01-lens-warning.png') });

    // Scroll to 90% of the 340svh story: warning faded, obstructed image crossfaded, pause badge visible.
    await scrollSection(story, 0.9);
    await expect.poll(async () => Number(await warning.evaluate(el => getComputedStyle(el).opacity))).toBeLessThan(0.05);
    await expect.poll(async () => Number(await obstructed.evaluate(el => getComputedStyle(el).opacity))).toBeGreaterThan(0.95);
    await expect.poll(async () => Number(await pause.evaluate(el => getComputedStyle(el).opacity))).toBeGreaterThan(0.95);

    // 480svh GSAP ScrollTrigger 3-chapter agent stage.
    const agent = page.locator('.landing-agent');
    await expect(agent).toHaveAttribute('data-agent-mode', 'motion');
    const agentHeight = await agent.evaluate(node => node.getBoundingClientRect().height);
    expect(agentHeight).toBeGreaterThanOrEqual(4200);

    // Scroll into Chapter 0, 1, 2 and verify GSAP ScrollTrigger updates active chapter + Miibot renders.
    const stage = page.locator('.landing-miibot-stage');
    await scrollSection(agent, 0.17);
    await expect(agent).toHaveAttribute('data-agent-chapter', '0');
    await expect(page.getByRole('button', { name: 'Session', exact: true })).toHaveAttribute('aria-current', 'step');
    await expect(stage).toHaveAttribute('data-motion', 'ready', { timeout: 15_000 });
    await expect(stage).toHaveAttribute('data-renderer', /^(webgl|turntable)$/);
    await expect(page.getByRole('status', { name: 'Loading Miibot' })).toHaveCount(0);

    await scrollSection(agent, 0.55);
    await expect(agent).toHaveAttribute('data-agent-chapter', '1');
    await expect(page.getByRole('button', { name: 'Trends', exact: true })).toHaveAttribute('aria-current', 'step');

    await scrollSection(agent, 0.92);
    await expect(agent).toHaveAttribute('data-agent-chapter', '2');
    await expect(page.getByRole('button', { name: 'Report', exact: true })).toHaveAttribute('aria-current', 'step');
    await page.screenshot({ path: testInfo.outputPath('p01-agent-report.png') });

    // Verify automatic GLB failure -> 120-frame WebP turntable fallback.
    await page.route('**/pen/miibot_3d_model.glb', route => route.abort());
    await page.reload();
    await scrollSection(agent, 0.17);
    await expect(stage).toHaveAttribute('data-motion', 'ready', { timeout: 10_000 });
    await expect(stage).toHaveAttribute('data-renderer', 'turntable');
  });
