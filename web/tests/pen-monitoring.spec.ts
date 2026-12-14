import { expect, test, type Page } from '@playwright/test';
import { clipOutcome } from '../app/account/clip-outcome';
import type { QueuedClip } from '../app/account/clip-private-store';
import { observationView, sequenceView, warningView } from '../app/account/monitoring-view';
import { createWarningPolicy } from '../app/account/warning-policy';
import { deriveCues } from '../app/account/vision-frame';
import { cue, installMonitoring, motion, readyAnalytics, sessionRecord, versions } from './monitoring-fixture';
import { corsHeaders, respondToPreflight } from './analysis-fixture';
import { expectLoaders, expectPenLayout, expectSafetyCalm } from './pen-fidelity';

const origin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
const sessionsApi = 'https://accounts.example.test/api/v1/sessions';
const sessionId = 'facead00-0000-4000-8000-000000000200';
const colors = {
  warning: 'rgb(41, 35, 31)', recessed: 'rgb(34, 35, 32)', orange: 'rgb(255, 135, 9)', ink: 'rgb(255, 252, 225)',
  lime: 'rgb(171, 255, 132)', surface: 'rgb(24, 27, 24)',
};

// Pen also draws these screens at 900px, between the shared harness widths.
async function captureLaptop(page: Page, path: string) {
  const original = page.viewportSize()!;
  await page.setViewportSize({ width: 900, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path, fullPage: true });
  await page.setViewportSize(original);
}

async function startSession(page: Page, { supervised = false, recording = false, fixedClock = true } = {}) {
  if (fixedClock) await page.clock.install();
  await page.goto(origin + '/account/readiness');
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Enable camera' }).click();
  if (supervised) {
    await main.getByRole('radio', { name: 'Supervised simulator' }).check();
    await main.getByRole('button', { name: 'Authorize supervisor' }).click();
  }
  if (recording) await main.getByRole('radio', { name: /Save incident clips/ }).check();
  await main.getByRole('button', { name: 'Start session' }).click();
  await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();
  await main.getByRole('button', { name: 'Enable camera' }).click();
  await expect(main.getByText('Camera view is usable.', { exact: false })).toBeVisible();
  const resume = main.getByRole('button', { name: 'Resume monitoring' });
  // Enabling the camera is a fresh view, so monitoring waits for the driver to resume.
  await expect(resume).toBeEnabled();
  await resume.press('Enter');
  await expect(main.getByText(/committed with durable receipts/)).toBeVisible();
  if (fixedClock) await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  return main;
}

/** Alternates cues inside their tolerated gaps, so both behaviors qualify in one incident. */
async function combineWarning(page: Page, milliseconds: number) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 300) {
    await cue(page, 'phoneUse');
    await page.clock.runFor(200);
    await cue(page, 'drowsiness');
    await page.clock.runFor(100);
  }
}

test.describe('D03 and D04 presentation rules', () => {
  function snapshotAfter(milliseconds: number, cues: Parameters<typeof deriveCues>[0]) {
    const policy = createWarningPolicy();
    for (let at = 100; at <= milliseconds; at += 100) {
      policy.ingest({ frameId: at, capturedAtMs: at, generation: 0, cues: deriveCues(cues) });
    }
    return policy.snapshot();
  }

  test('each qualifying behavior keeps its own cue and duration line', () => {
    const all = { feedUsable: true, eyeClosure: true, offTaskGaze: true, phoneContext: true, phoneInteraction: true };
    const two = warningView(snapshotAfter(2_500, { ...all, offTaskGaze: false }));
    expect(two).toMatchObject({ level: 1, severity: 'Warning', heading: 'Drowsiness and phone use observed' });
    expect(two.lines.map((line) => line.text)).toEqual([
      'Drowsiness · Sustained eye closure · 2 s', 'Phone use · Active interaction with a phone · 2 s',
    ]);
    const escalated = warningView(snapshotAfter(5_200, all));
    expect(escalated).toMatchObject({ level: 2, severity: 'Escalated warning', heading: 'Multiple behaviors observed' });
    expect(escalated.lines).toHaveLength(3);
    expect(warningView(snapshotAfter(1_000, all))).toMatchObject({ level: 0, heading: '', lines: [] });
  });

  test('observation loss names only a cause the view check established', () => {
    const lost = snapshotAfter(300, { feedUsable: false });
    const title = (camera: Parameters<typeof observationView>[1]) => observationView(lost, camera, false).title;
    expect(title({ state: 'unusable', message: 'The image is too dark.', cause: 'lighting' })).toBe('The view is too dark');
    expect(title({ state: 'unusable', message: 'Too little detail.', cause: 'obstruction' })).toBe('Camera view obstructed');
    expect(title({ state: 'unavailable', message: 'Disconnected.' })).toBe('Camera feed lost');
    expect(title({ state: 'ready', message: 'Usable.' })).toBe('Observation confidence is too low');
    const partial = snapshotAfter(300, { feedUsable: true, handCuesUsable: false });
    expect(observationView(partial, { state: 'ready', message: '' }, false)).toMatchObject({
      view: 'View partly usable', title: 'Monitoring active',
      detail: expect.stringContaining('Phone use, eating and drinking observation is unavailable. The cause is unknown.'),
    });
  });

  test('contact evidence never turns acceptance or uncertainty into delivery', () => {
    const attempt = (state: 'pending' | 'accepted' | 'delivered' | 'failed' | 'unconfirmed') =>
      ({ attemptId: state, channel: 'email' as const, contactOrder: 1, state, updatedAt: '2026-11-25T07:00:00Z' });
    const live = { dispatch: true, online: true };
    expect(sequenceView('completed', { attempts: [] }, live).title).toBe('Checking contact alert status');
    expect(sequenceView('completed', { attempts: [attempt('accepted')] }, live).title).toBe('Contact alert in progress');
    expect(sequenceView('completed', { attempts: [attempt('failed')] }, live).title).toBe('Contact alert not delivered');
    expect(sequenceView('completed', { attempts: [], message: 'No contact channel is eligible.' }, live).title)
      .toBe('Contact alert withheld');
    expect(sequenceView('recovered', { attempts: [attempt('accepted')] }, live).title).toBe('Further attempts stopped');
    expect(sequenceView('revoked', { attempts: [attempt('accepted')] }, live).title).toBe('Further attempts stopped');
    // A lost response can hide an accepted attempt, so going offline proves nothing.
    expect(sequenceView('completed', { attempts: [] }, { dispatch: true, online: false }).title).toBe('Checking contact alert status');
    expect(sequenceView('waiting', { attempts: [] }, { dispatch: true, online: false }).title).toBe('Contact alert withheld');
    expect(sequenceView('completed', { attempts: [] }, { dispatch: false, online: true }).detail)
      .toBe('Cancellation window elapsed. No contact alert was sent.');
  });

  test('optional clip outcomes stay separate from records and keep mixed counts', () => {
    const clip = (state: QueuedClip['state'], unavailableReason: string | null = null) =>
      ({ clipId: state, state, unavailableReason, truncated: false, ciphertext: 'x' }) as QueuedClip;
    const saved = { choice: 'saved', online: true };
    expect(clipOutcome([], { choice: 'decline', online: true }).title).toBe('Recording was off');
    expect(clipOutcome([], saved).title).toBe('No clips were created');
    expect(clipOutcome([clip('published')], saved)).toMatchObject({ title: 'Clips available', reason: '1 available', tone: 'ready' });
    expect(clipOutcome([clip('queued')], saved).title).toBe('Clips queued');
    expect(clipOutcome([clip('queued')], { ...saved, online: false }).title).toBe('Waiting for connection');
    expect(clipOutcome([clip('retryable')], saved)).toMatchObject({ title: 'Transfer interrupted', canRetry: true });
    expect(clipOutcome([clip('published'), clip('queued')], saved).title).toBe('1 available · 1 queued');
    expect(clipOutcome([clip('unavailable', 'storageLimit')], saved).reason).toContain('local storage limit');
  });
});

test.describe('D03–D05 in the browser', () => {
  test.beforeEach(() => {
    test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
  });

  test('D03 shows one calm combined warning card with separate cue lines', async ({ page }, info) => {
    // Normal motion settings, so the zero duration comes from SafetyMotionGuard alone.
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await installMonitoring(page, 'pen-d03-warning');
    const main = await startSession(page);
    const card = main.locator('.live-status');
    await expect(card.getByRole('heading')).toHaveText('Monitoring active');
    await expect(card).toHaveCSS('background-color', colors.recessed);
    await page.screenshot({ path: info.outputPath('d03-quiet-1440.png'), fullPage: true });

    await cue(page, 'drowsiness');
    await page.clock.runFor(2_200);
    await combineWarning(page, 3_300);
    await expect(card).toHaveAttribute('data-warning-level', '1');
    await expect(card).toHaveCSS('background-color', colors.warning);
    await expect(card).toHaveCSS('border-top-color', colors.orange);
    await expect(card).toHaveCSS('border-radius', '16px');
    await expect(card.getByRole('heading', { name: 'Drowsiness and phone use observed' })).toHaveCSS('font-size', '36px');
    await expect(card.locator('.warning-cue')).toHaveText('Warning');
    await expect(card.locator('.warning-cue [data-icon="triangle-alert"]')).toBeVisible();
    await expect(card.getByRole('listitem')).toHaveText([
      /^Drowsiness · Sustained eye closure · \d s$/, /^Phone use · Active interaction with a phone · \d s$/,
    ]);
    await expectSafetyCalm(main.locator('.session-workspace'));
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await expectPenLayout(page, page.locator('.entry'), info);
    await captureLaptop(page, info.outputPath('d03-warning-900.png'));

    await page.clock.runFor(2_200);
    await expect(card).toHaveAttribute('data-warning-level', '2');
    await expect(card.locator('.warning-cue')).toHaveText('Escalated warning');
    await expect(card.locator('.warning-cue [data-icon="octagon-alert"]')).toBeVisible();
    await expectSafetyCalm(main.locator('.session-workspace'));
    await card.getByRole('button', { name: 'Acknowledge warning' }).press('Enter');
    await expect(card.locator('.warning-cue')).toHaveText('Escalated warning · Acknowledged');
    await expect(card.getByText('Warning acknowledged.').first()).toBeFocused();
    await expect(card.getByRole('button')).toHaveCount(0);
  });

  test('D03 replaces a warning with the loss pause at once and resumes only by choice', async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await installMonitoring(page, 'pen-d03-loss');
    const main = await startSession(page);
    const card = main.locator('.live-status');
    await cue(page, 'drowsiness');
    await page.clock.runFor(2_200);
    await expect(card).toHaveAttribute('data-warning-level', '1');

    await main.getByRole('button', { name: 'Pause monitoring' }).focus();
    await page.evaluate(() => {
      const stream = (window as unknown as { syntheticStream: MediaStream }).syntheticStream;
      stream.getVideoTracks()[0].dispatchEvent(new Event('ended'));
    });
    await expect(card.getByRole('heading')).toHaveText('Camera feed lost');
    await expect(card).toHaveAttribute('data-warning-level', '0');
    await expect(card).toHaveCSS('background-color', colors.recessed);
    await expect(main.locator('.monitor-observation')).toHaveText('Monitoring paused · Camera feed lost');
    await expect(main.getByText('Camera unavailable')).toBeVisible();
    const resume = main.getByRole('button', { name: 'Resume monitoring' });
    await expect(resume).toBeDisabled();
    await expect(main.getByText('Resume when the view is usable.')).toBeVisible();
    await expect(main.getByRole('heading', { name: 'Monitoring session' })).toBeFocused();
    await expectSafetyCalm(main.locator('.session-workspace'));
    await expectPenLayout(page, page.locator('.entry'), info);

    await cue(page, 'quiet');
    await main.getByRole('button', { name: 'Recheck view' }).press('Enter');
    await expect(card.getByRole('heading')).toHaveText('View restored. Monitoring paused.');
    await page.screenshot({ path: info.outputPath('d03-restored-1440.png'), fullPage: true });
    await resume.press('Enter');
    await expect(main.getByRole('button', { name: 'Pause monitoring' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card.getByRole('heading')).toHaveText('Monitoring paused');
    await expect(resume).toBeFocused();
  });

  test('D03 enhanced visibility and partial views stay legible at 320px', async ({ page }, info) => {
    await installMonitoring(page, 'pen-d03-enhanced', { visibility: 'enhanced' });
    const main = await startSession(page);
    const card = main.locator('.live-status');
    await cue(page, 'occludedEyes');
    await page.clock.runFor(300);
    await expect(main.locator('.monitor-observation')).toHaveText('Monitoring active · View partly usable');
    await expect(card).toContainText('Drowsiness observation is unavailable. The cause is unknown.');
    await cue(page, 'distraction');
    await page.clock.runFor(6_200);
    await expect(card.locator('.warning-cue')).toHaveCSS('font-size', '32px');
    await expect(card).toHaveCSS('border-top-width', '4px');
    await page.setViewportSize({ width: 320, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.screenshot({ path: info.outputPath('d03-enhanced-320.png'), fullPage: true });
  });

  test('D03 Stop recording ends capture for this session and keeps monitoring', async ({ page }) => {
    await installMonitoring(page, 'pen-d03-recording', { recording: true });
    // Encoded frames need the real clock.
    const main = await startSession(page, { recording: true, fixedClock: false });
    const recording = main.getByRole('region', { name: 'Recording' });
    await expect(recording.getByText('Clip recording on')).toBeVisible();
    await cue(page, 'drowsiness');
    await expect(recording.getByText('Capturing incident clip')).toBeVisible();
    await recording.getByRole('button', { name: 'Stop recording' }).press('Enter');
    await expect(recording.getByText('Recording stopped')).toBeFocused();
    await expect(recording.getByRole('button')).toHaveCount(0);
    await expect(main.locator('.live-status')).toHaveAttribute('data-warning-level', '1');
    // The consented segment captured before the stop still reaches the encrypted queue.
    await expect.poll(() => page.evaluate(() => new Promise<number>((resolve) => {
      const open = indexedDB.open('rafiq-clip-store');
      open.onsuccess = () => {
        const read = open.result.transaction('clips').objectStore('clips').getAll();
        read.onsuccess = () => { resolve(read.result.filter((clip) => clip.truncated && clip.byteLength > 0).length); open.result.close(); };
      };
      open.onerror = () => resolve(-1);
    }))).toBe(1);
  });

  test('D03 asks before its home link leaves a live session', async ({ page }) => {
    await installMonitoring(page, 'pen-d03-leave');
    const main = await startSession(page);
    const home = page.getByRole('link', { name: 'RAFIQ home' });
    await home.press('Enter');
    const dialog = main.getByRole('dialog', { name: 'Leave this session?' });
    await expect(dialog.getByRole('button', { name: 'Stay in session' })).toBeFocused();
    await expect(dialog).toHaveCSS('border-top-color', colors.ink);
    await page.keyboard.press('Escape');
    await expect(home).toBeFocused();
    await expect(page).toHaveURL(/\/account\/session\?session=/);
  });

  test('D04 puts an instant countdown and direct Cancel ahead of the warning', async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await installMonitoring(page, 'pen-d04-countdown');
    const main = await startSession(page, { supervised: true });
    const region = main.getByRole('region', { name: 'Emergency Mode' });
    await expect(region.getByText('Standing by')).toBeVisible();
    await page.screenshot({ path: info.outputPath('d04-standing-by-1440.png'), fullPage: true });

    await cue(page, 'drowsiness');
    await page.clock.runFor(10_200);
    await expect(region.getByRole('timer')).toHaveText('15 seconds left to cancel');
    await expect(region.getByRole('timer')).toHaveCSS('font-size', '28px');
    await expect(region).toHaveCSS('border-top-color', colors.ink);
    const cancel = region.getByRole('button', { name: 'Cancel contact alert' });
    await expect(cancel).toHaveCSS('background-color', colors.ink);
    expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await region.evaluate((node) => Boolean(node.compareDocumentPosition(document.querySelector('.live-status')!)
      & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    await expectSafetyCalm(main.locator('.session-workspace'));
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await expectPenLayout(page, page.locator('.entry'), info);
    await captureLaptop(page, info.outputPath('d04-countdown-900.png'));
    await page.setViewportSize({ width: 320, height: 900 });
    await page.screenshot({ path: info.outputPath('d04-countdown-320.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });

    // Acknowledgment is secondary and leaves the countdown running.
    const acknowledge = main.getByRole('button', { name: 'Acknowledge warning' });
    await expect(acknowledge).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await acknowledge.press('Enter');
    await page.clock.runFor(3_000);
    await expect(region.getByRole('timer')).toHaveText('12 seconds left to cancel');
    await cancel.press('Enter');
    await expect(region.getByText('Contact alert canceled.')).toBeVisible();
    await expect(region.getByText('No contact alert was sent.')).toBeFocused();
    await expect(cancel).toHaveCount(0);
  });

  test('D04 keeps passive controls delegated and explains a withheld alert', async ({ page }, info) => {
    await installMonitoring(page, 'pen-d04-passive');
    const main = await startSession(page, { supervised: true });
    await motion(page, true);
    await cue(page, 'drowsiness');
    await page.clock.runFor(10_200);
    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Monitoring active');
    await expect(main.getByRole('button')).toHaveText(['Cancel contact alert', 'Acknowledge warning', 'Pause monitoring']);
    await expect(main.getByRole('link')).toHaveCount(0);
    await expectSafetyCalm(main.locator('.session-workspace'));
    await page.setViewportSize({ width: 1050, height: 900 });
    await page.screenshot({ path: info.outputPath('d04-passive-1050.png'), fullPage: true });

    await motion(page, false);
    await main.getByRole('button', { name: 'Revoke supervisor access' }).press('Enter');
    await motion(page, true);
    await expect(main.getByRole('button')).toHaveCount(0);
    const region = main.getByRole('region', { name: 'Emergency Mode' });
    await expect(region).toContainText('Contact alert withheld');
    await expect(region).toContainText('Supervisor access revoked.');
    await page.screenshot({ path: info.outputPath('d04-revoked-1050.png'), fullPage: true });
  });

  test('D04 reports each contact attempt without claiming delivery', async ({ page }, info) => {
    await installMonitoring(page, 'pen-d04-evidence', { emergencyDispatch: true });
    const attempts = [
      { attemptId: 'a1', channel: 'email', contactOrder: 1, state: 'failed', updatedAt: '2026-11-25T07:00:00Z' },
      { attemptId: 'a2', channel: 'email', contactOrder: 2, state: 'accepted', updatedAt: '2026-11-25T07:00:05Z' },
    ];
    await page.route(sessionsApi + '/*/emergency/**', (route) => {
      if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
      const now = route.request().postDataJSON()?.now ?? Date.parse('2026-11-25T07:00:00Z');
      return route.fulfill({ headers: corsHeaders, json: route.request().method() === 'GET'
        ? { state: 'closed', attempts, nextTarget: null, deadline: new Date(now + 60_000).toISOString(), checkedAt: new Date(now).toISOString() }
        : { state: 'active', countdownStartedAt: new Date(now).toISOString(), deadline: new Date(now + 120_000).toISOString() } });
    });
    const main = await startSession(page, { supervised: true });
    const region = main.getByRole('region', { name: 'Emergency Mode' });
    await expect(region).toContainText('Contact alerts are available for sustained drowsiness.');
    await cue(page, 'drowsiness');
    await page.clock.runFor(10_200);
    await expect(region.getByRole('timer')).toBeVisible();
    await expect(async () => {
      await page.clock.runFor(1_000);
      await expect(region.getByRole('listitem')).toHaveCount(2, { timeout: 200 });
    }).toPass({ timeout: 20_000 });
    await expect(region.getByText('Contact 1 · Email · Failed')).toBeVisible();
    await expect(region.getByText('Contact 2 · Email · Accepted')).toBeVisible();
    await expect(region).toContainText('Awaiting delivery confirmation.');
    await expect(region.locator('[data-outcome=accepted] [data-icon=inbox]')).toBeVisible();
    await expect(region.locator('[data-icon=circle-check]')).toHaveCount(0);
    await expect(region).toContainText('Contact alert in progress');
    await page.screenshot({ path: info.outputPath('d04-evidence-1440.png'), fullPage: true });
    await page.setViewportSize({ width: 320, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  });

  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    test(`D05 moves from syncing to ready in place with ${reducedMotion} motion`, async ({ page }, info) => {
      await page.emulateMedia({ reducedMotion });
      const api = await installMonitoring(page, 'pen-d05-' + reducedMotion);
      api.sessions.set(sessionId, sessionRecord(sessionId, { state: 'syncing' }));
      api.durable.set(sessionId, ['one', 'two']);
      await page.goto(origin + '/account/summary?session=' + sessionId);
      const main = page.getByRole('main');
      const rows = main.getByRole('region', { name: 'Session status' }).getByRole('listitem');
      const scanner = main.locator('.outcome-scanner > span');
      const arc = main.locator('.outcome-icon svg:has(circle[stroke-dasharray])');
      await expect(rows.nth(0)).toContainText('Syncing session records');
      await expect(rows.nth(1)).toContainText('Waiting for session records');
      await expect(rows.nth(2)).toContainText('Optional');
      await expectLoaders(scanner, arc, reducedMotion === 'reduce' ? 'static' : 'playing');
      await page.screenshot({ path: info.outputPath('d05-syncing-1440.png'), fullPage: true });

      api.sessions.set(sessionId, sessionRecord(sessionId, {
        state: 'ended', endedAt: '2026-11-25T07:02:00.000Z', finalizationKind: 'normal',
      }));
      await expect(main.getByRole('heading', { level: 1 })).toHaveText('Session ended');
      await expect(main.getByText('Camera off')).toBeVisible();
      await expect(main.getByText(/25 November 2026 · Started \d\d:\d\d · Ended \d\d:\d\d · .*UTC/)).toBeVisible();
      await expect(rows.nth(0)).toContainText('2 required records committed with durable receipts.');
      await expect(rows.nth(0).locator('.outcome-icon')).toHaveCSS('color', colors.lime);
      await expect(rows.nth(1)).toContainText('Processing analytics');
      await expectLoaders(scanner, arc, reducedMotion === 'reduce' ? 'static' : 'playing');
      await expect(main.locator('.outcome-panel')).toHaveCSS('background-color', colors.surface);
      await expectPenLayout(page, page.locator('.entry'), info);

      const back = main.getByRole('link', { name: 'Back to Sessions' });
      await back.focus();
      const before = await back.boundingBox();
      api.analytics.set(sessionId, readyAnalytics(sessionId));
      const open = main.getByRole('link', { name: 'Open session details' });
      await expect(open).toBeVisible({ timeout: 20_000 });
      await expect(open).toHaveCSS('background-color', colors.ink);
      await expect(main.getByRole('status').filter({ hasText: 'Analytics ready.' }).first()).toBeAttached();
      await expectLoaders(scanner, arc, 'done');
      await expect(back).toBeFocused();
      expect((await back.boundingBox())!.x).toBe(before!.x);
      await page.screenshot({ path: info.outputPath('d05-ready-1440.png'), fullPage: true });
      await captureLaptop(page, info.outputPath('d05-ready-900.png'));
    });
  }

  test('D05 recovers an interrupted run and keeps the explanation collapsed', async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const api = await installMonitoring(page, 'pen-d05-recovery');
    api.sessions.set(sessionId, sessionRecord(sessionId, { lastDurableObservationMs: 60_000 }));
    api.durable.set(sessionId, ['one']);
    let finish!: () => void;
    api.gates.finalization = new Promise((resolve) => { finish = resolve; });
    await page.addInitScript((id) => {
      if (!sessionStorage.getItem('seeded')) sessionStorage.setItem('rafiq-session-interrupted-' + id, '{}');
      sessionStorage.setItem('seeded', '1');
    }, sessionId);
    await page.goto(origin + '/account/summary?session=' + sessionId);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Session interrupted');
    await expect(main.getByText('Camera off')).toBeVisible();
    await expectPenLayout(page, page.locator('.entry'), info);

    await main.getByRole('button', { name: 'Recover session' }).press('Enter');
    await expect(main.getByText('Confirming session end')).toBeVisible();
    await expect(main.getByText('We’re recovering saved records.', { exact: false })).toBeVisible();
    await expect(main.getByRole('heading', { name: 'Session records' })).toBeFocused();
    await expect(main.getByRole('button', { name: 'Recover session' })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('d05-recovering-1440.png'), fullPage: true });
    api.analytics.set(sessionId, readyAnalytics(sessionId));
    finish();

    const disclosure = main.getByRole('button', { name: 'How this session ended' });
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(main.getByRole('heading', { level: 1, name: 'Session interrupted' })).toBeFocused();
    await disclosure.press('Enter');
    await expect(main.getByText(/The last saved observation was at \d\d:\d\d\./)).toBeVisible();
    await expect(main.getByRole('link', { name: 'Open session details' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('d05-recovered-1440.png'), fullPage: true });
    expect(api.sessions.get(sessionId)).toMatchObject({ state: 'ended', finalizationKind: 'interrupted', versions });
  });

  test('D05 bounds a failed lookup and restores the status in place', async ({ page }) => {
    const api = await installMonitoring(page, 'pen-d05-lookup');
    api.sessions.set(sessionId, sessionRecord(sessionId, {
      state: 'ended', endedAt: '2026-11-25T07:02:00.000Z', finalizationKind: 'normal',
    }));
    api.analytics.set(sessionId, { state: 'unavailable', reason: 'No validated result is available.', result: null });
    let failing = true;
    await page.route(sessionsApi + '/' + sessionId, (route) => route.request().method() === 'GET' && failing
      ? route.fulfill({ status: 503, headers: corsHeaders, json: { code: 'account_unavailable' } }) : route.fallback());
    await page.goto(origin + '/account/summary?session=' + sessionId);
    const main = page.getByRole('main');
    const heading = main.getByRole('heading', { level: 1 });
    await expect(heading).toHaveText('Couldn’t load session status');
    await expect(main.locator('.outcome-scanner')).toHaveCount(0);
    failing = false;
    await main.getByRole('button', { name: 'Check again' }).press('Enter');
    await expect(heading).toHaveText('Session ended');
    await expect(heading).toBeFocused();
    const analytics = main.getByRole('region', { name: 'Session status' }).getByRole('listitem').nth(1);
    await expect(analytics).toContainText('Analytics unavailable');
    await expect(analytics.locator('.outcome-icon')).toHaveCSS('color', colors.orange);
    await page.context().setOffline(true);
    await expect(main.getByRole('link', { name: 'Back to Sessions' })).toBeVisible();
    await page.context().setOffline(false);
  });
});
