import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';

export async function expectPenLayout(page: Page, root: Locator, info: TestInfo) {
  await expect(root).toHaveCSS('background-color', 'rgb(14, 16, 15)');
  await expect(root).toHaveCSS('color', 'rgb(255, 252, 225)');
  await expect(root).toHaveCSS('font-family', /space\s*grotesk/i);
  const loaded = await root.evaluate(async element => {
    const family = getComputedStyle(element).fontFamily.split(',')[0];
    return Promise.all([400, 500, 600, 700].map(async weight => {
      const faces = await document.fonts.load(weight + ' 16px ' + family, 'RAFIQ');
      return faces.some(face => face.status === 'loaded' && face.weight === String(weight));
    }));
  });
  expect(loaded).toEqual([true, true, true, true]);

  const original = page.viewportSize();
  try {
    for (const width of [1440, 1024, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expectNoOverflow(page);
      if (width === 1440 || width === 390) {
        const path = info.outputPath('pen-' + width + '.png');
        await page.screenshot({ path, fullPage: true, animations: 'disabled' });
        await info.attach('pen-' + width, { path, contentType: 'image/png' });
      }
    }
    // 200% desktop zoom halves the CSS viewport for media queries. Also exercise
    // root zoom separately to cover scaled content and fixed-size children.
    await page.setViewportSize({ width: 720, height: 450 });
    expect(await page.evaluate(() => matchMedia('(max-width: 720px)').matches)).toBe(true);
    await expectNoOverflow(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    const zoom = await page.addStyleTag({ content: 'html { zoom: 200% !important; }' });
    try {
      await expect(page.locator('html')).toHaveCSS('zoom', '2');
      await expectNoOverflow(page);
    } finally {
      await zoom.evaluate(tag => { tag.parentNode?.removeChild(tag); });
    }
  } finally {
    if (original) await page.setViewportSize(original);
  }
}

async function expectNoOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )).toBeLessThanOrEqual(0);
}

export async function expectSafetyCalm(region: Locator) {
  await expect(region).toHaveAttribute('data-safety-calm', 'true');
  expect(await region.evaluate(root => [root, ...root.querySelectorAll('*')].every(node => {
    const css = getComputedStyle(node);
    return [css.animationDuration, css.animationDelay, css.transitionDuration, css.transitionDelay]
      .every(value => value.split(',').every(time => parseFloat(time) === 0));
  }))).toBe(true);
}

export async function expectLoaders(scanner: Locator, arc: Locator, state: 'playing' | 'static' | 'done') {
  if (state === 'done') {
    await expect(scanner).toHaveCount(0);
    await expect(arc).toHaveCount(0);
    return;
  }
  await expect(scanner).toBeVisible();
  await expect(arc).toBeVisible();
  const circle = arc.locator('circle');
  await expect(circle).toHaveCSS('stroke', 'rgb(0, 186, 226)');
  if (state === 'static') {
    await expect(scanner.locator('svg')).toHaveCount(0);
    await expect(scanner).toHaveCSS('background-image', /scanner-still\.png/);
    await expect(circle).toHaveCSS('animation-name', 'none');
  } else {
    await expect(circle).toHaveCSS('animation-duration', '1s');
    const svg = scanner.locator('svg');
    await expect(svg).toBeVisible();
    const first = await svg.innerHTML();
    await expect.poll(() => svg.innerHTML()).not.toBe(first);
  }
}
