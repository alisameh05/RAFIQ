import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import bundlePin from '../app/account/vision-bundle-pin.json';
import { BEHAVIOR_CODES, deriveCues } from '../app/account/vision-frame';
import { createWarningPolicy, LIVE_OBSERVATION_TIMING } from '../app/account/warning-policy';
import { createStudyTimeline, presentWarning } from '../app/vision/study-trace/trace';

const origin = process.env.RAFIQ_STUDY_TRACE_TEST_ORIGIN;
const disabledOrigin = process.env.RAFIQ_STUDY_TRACE_DISABLED_TEST_ORIGIN;
const route = '/vision/study-trace';
const browserTest = origin ? test : test.skip;

test('retains only usable class values on the contiguous scorer grid', () => {
  const timeline = createStudyTimeline();
  timeline.record(110, 'usable', deriveCues({ feedUsable: true, eyeClosure: true, handCuesUsable: false }));
  timeline.record(300, 'deliberatePause');
  timeline.record(500, 'observationLoss');
  timeline.record(610, 'usable', deriveCues({ feedUsable: true }));
  timeline.record(540, 'usable', deriveCues({ feedUsable: true, eyeClosure: true }));

  const { prediction, warnings } = timeline.finish(630);
  expect(prediction.timestampMs).toEqual([0, 100, 200, 300, 400, 500, 600]);
  expect(prediction.state).toEqual(['observationLoss', 'usable', 'usable', 'deliberatePause', 'deliberatePause', 'observationLoss', 'usable']);
  expect(Object.keys(prediction.behaviors)).toEqual(BEHAVIOR_CODES);
  expect(prediction.behaviors.drowsiness).toEqual([
    'unavailable', 'present', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'absent',
  ]);
  expect(prediction.behaviors.phoneUse).toEqual([
    'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'absent',
  ]);
  expect(warnings).toEqual([]);
});

test('combined policy events produce one visible warning per rendered identifier', () => {
  const policy = createWarningPolicy(undefined, LIVE_OBSERVATION_TIMING);
  const timeline = createStudyTimeline();
  const cues = deriveCues({ feedUsable: true, eyeClosure: true, phoneContext: true, phoneInteraction: true });
  let presentation: ReturnType<typeof presentWarning> = null;
  const ids: string[] = [];
  for (let ms = 0; ms <= 5_000; ms += 100) {
    const events = policy.ingest({ frameId: ms / 100, capturedAtMs: ms, generation: 0, cues });
    const next = presentWarning(policy.snapshot(), events, presentation);
    if (next?.warningId && next !== presentation) {
      ids.push(next.warningId);
      timeline.visible(next, ms + 27);
      timeline.visible(next, ms + 33);
    }
    presentation = next;
  }
  const { warnings } = timeline.finish(5_100);
  expect(warnings).toEqual([
    { warningId: ids[0], kind: 'warning', level: 1, behaviors: ['drowsiness', 'phoneUse'], visibleMs: 2027 },
    { warningId: ids[1], kind: 'escalation', level: 2, behaviors: ['drowsiness', 'phoneUse'], visibleMs: 5027 },
  ]);
  expect(new Set(ids).size).toBe(2);
  const loss = policy.forceObservationLoss(5050);
  expect(presentWarning(policy.snapshot(), loss, presentation)).toBeNull();
});

test('returns HTTP 404 when the local route is disabled', async ({ request }) => {
  test.skip(!disabledOrigin, 'Set RAFIQ_STUDY_TRACE_DISABLED_TEST_ORIGIN to a local server without the flag.');
  expect((await request.get(disabledOrigin + route)).status()).toBe(404);
});

test('returns HTTP 404 for non-loopback host and forwarded client values', async ({ request }) => {
  test.skip(!origin, 'Set RAFIQ_STUDY_TRACE_TEST_ORIGIN to a loopback server with RAFIQ_STUDY_TRACE=1.');
  const url = origin + route;
  expect((await request.get(url)).status()).toBe(200);
  const nonLocalHeaders: Record<string, string>[] = [
    { host: 'study.example.test' },
    { 'x-forwarded-host': 'study.example.test' },
    { 'x-forwarded-for': '127.0.0.1, 203.0.113.10' },
  ];
  for (const headers of nonLocalHeaders) {
    expect((await request.get(url, { headers })).status()).toBe(404);
  }
});

browserTest('cancel fences a late asset request during initialization', async ({ page }) => {
  const manifestPattern = '**/cpu-v1/manifest.json';
  const held = Promise.withResolvers<void>();
  await page.route(manifestPattern, async (request) => {
    await held.promise;
    await request.continue().catch(() => undefined);
  });
  await page.goto(origin + route);
  try {
    const request = page.waitForRequest(manifestPattern);
    await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
    await request;
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('status')).toHaveText('Initialize the shipped CPU bundle to begin.');
  } finally {
    held.resolve();
  }
  await page.unrouteAll({ behavior: 'wait' });
  await expect(page.getByLabel('Study video', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
});

browserTest('a restored view waits for manual resume before presenting a combined warning', async ({ page }) => {
  await page.addInitScript(() => {
    // Feed deterministic cues through the same worker boundary, browser scheduler and policy.
    Worker.prototype.postMessage = function (this: Worker, request: { id: number; capturedAtMs?: number; bitmap?: ImageBitmap }) {
      request.bitmap?.close();
      const feedUsable = (request.capturedAtMs ?? 0) >= 400;
      const result = request.bitmap ? {
        feedUsable, confidence: 0.9,
        availability: { drowsiness: feedUsable, distraction: true, phoneUse: feedUsable, eating: true, drinking: true },
        positive: { drowsiness: true, phoneUse: true },
      } : null;
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { id: request.id, result } })));
    };
  });
  await page.goto(origin + route);
  await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
  await expect(page.getByRole('status')).toContainText('Shipped CPU bundle initialized.');
  await page.getByLabel('Study video', { exact: true }).setInputFiles(path.join(process.cwd(), 'tests/fixtures/landing-film.webm'));
  await page.getByRole('button', { name: 'Start capture' }).click();
  await expect(page.getByRole('status')).toHaveText('View restored. Select Resume to continue analysis.');
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toHaveCount(0);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(alert).toContainText('Drowsiness and Phone use');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('status')).toHaveText('Initialize the shipped CPU bundle to begin.');
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Download trace' })).toHaveCount(0);
});

browserTest('uses the shipped worker on a selected local video while offline and downloads derived fields', async ({ context, page }) => {
  test.setTimeout(75_000);
  await page.addInitScript(() => {
    const postMessage = Worker.prototype.postMessage;
    const monitored = new WeakSet<Worker>();
    Worker.prototype.postMessage = function (this: Worker, message: object, transfer?: Transferable[] | StructuredSerializeOptions) {
      if (!monitored.has(this)) {
        monitored.add(this);
        this.addEventListener('message', ({ data }) => {
          if (typeof data.result?.feedUsable === 'boolean') document.documentElement.dataset.studyWorkerObservation = 'received';
        });
      }
      Reflect.apply(postMessage, this, transfer === undefined ? [message] : [message, transfer]);
    };
  });
  await page.goto(origin + route);
  await page.getByRole('button', { name: 'Initialize shipped bundle' }).click();
  await expect(page.getByRole('status')).toContainText('Shipped CPU bundle initialized.', { timeout: 45_000 });
  await context.setOffline(true);

  const picker = page.getByLabel('Study video', { exact: true });
  await picker.setInputFiles({ name: 'unreadable.txt', mimeType: 'text/plain', buffer: Buffer.from('not video') });
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Select a readable video from the approved study store.');
  await expect(page.getByRole('button', { name: 'Start capture' })).toBeDisabled();

  const fixtureName = 'landing-film.webm';
  await picker.setInputFiles(path.join(process.cwd(), 'tests/fixtures', fixtureName));
  await expect(page.getByRole('status')).toHaveText('Video ready.');
  await expect(page.getByLabel('Local study video')).toHaveJSProperty('muted', true);
  await page.getByRole('button', { name: 'Start capture' }).click();
  await expect(picker).toBeDisabled();
  await expect(page.getByRole('status')).toHaveText('Trace ready to download.', { timeout: 25_000 });
  await expect(page.locator('html')).toHaveAttribute('data-study-worker-observation', 'received');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download trace' }).click();
  const artifact = await download;
  expect(artifact.suggestedFilename()).toBe('rafiq-study-trace.json');
  const data = await readFile((await artifact.path())!, 'utf8');
  expect(data).not.toContain(fixtureName);
  expect(data).not.toContain('blob:');
  const trace = JSON.parse(data);
  const { prediction } = trace;
  expect(trace).toMatchObject({
    captureMethod: 'local-video-current-time-v1', samplePeriodMs: 100,
    versions: { bundle: bundlePin.directory, model: bundlePin.sha256 },
  });
  expect(prediction.timestampMs).toEqual(Array.from({ length: Math.ceil(trace.durationMs / 100) }, (_, i) => i * 100));
  expect(Object.keys(prediction.behaviors)).toEqual(BEHAVIOR_CODES);
  expect(prediction.state).toContain('observationLoss');
  for (const code of BEHAVIOR_CODES) expect(prediction.behaviors[code]).toHaveLength(prediction.timestampMs.length);
  await page.getByRole('button', { name: 'Discard trace' }).click();
  await expect(page.getByRole('button', { name: 'Download trace' })).toHaveCount(0);
});
