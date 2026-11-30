import { expect, test } from '@playwright/test';
import { verifyVisionAssets, type AssetVerificationOptions } from '../app/account/vision-assets';
import { deriveCues, VisionFrameScheduler, type FrameInput } from '../app/account/vision-frame';

const manifest = {
  fixture: true,
  label: 'Synthetic fixture only. No vision model is initialized and no observation is produced.',
  versions: { catalog: 'synthetic-catalog-1', model: 'synthetic-model-1', policy: 'synthetic-policy-1' },
  assets: [
    { role: 'catalog', path: '/vision/fixture/catalog.txt', sha256: 'a'.repeat(64) },
    { role: 'model', path: '/vision/fixture/model.txt', sha256: 'b'.repeat(64) },
    { role: 'policy', path: '/vision/fixture/policy.txt', sha256: 'c'.repeat(64) },
  ],
};

function bytes(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer as ArrayBuffer;
}

function fetcher(files: Record<string, string>): AssetVerificationOptions['fetchBytes'] {
  return async (url) => {
    if (!(url in files)) throw new Error('Missing ' + url);
    return bytes(files[url]);
  };
}

async function hash(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', bytes(value));
  return Array.from(new Uint8Array(digest), (entry) => entry.toString(16).padStart(2, '0')).join('');
}

test('MON-02 verifies the synthetic manifest by content hash', async () => {
  const files: Record<string, string> = {
    '/vision/fixture/manifest.json': '',
    '/vision/fixture/catalog.txt': 'catalog fixture',
    '/vision/fixture/model.txt': 'model placeholder',
    '/vision/fixture/policy.txt': 'policy fixture',
  };
  const hashedAssets = await Promise.all(manifest.assets.map(async (asset) => ({
    ...asset, sha256: await hash(files[asset.path]),
  })));
  files['/vision/fixture/manifest.json'] = JSON.stringify({ ...manifest, assets: hashedAssets });
  const valid = await verifyVisionAssets(true, new AbortController().signal, { fetchBytes: fetcher(files) });
  expect(valid).toMatchObject({ state: 'fixture', versions: manifest.versions });

  files['/vision/fixture/model.txt'] = 'tampered placeholder';
  const invalid = await verifyVisionAssets(true, new AbortController().signal, { fetchBytes: fetcher(files) });
  expect(invalid.state).toBe('unavailable');
  expect(invalid.label).toMatch(/failed verification/);

  const blocked = await verifyVisionAssets(false, new AbortController().signal);
  expect(blocked.state).toBe('unavailable');
});

test('MON-02 accepts the shipped fixture manifest bytes', async () => {
  const catalog = 'RAFIQ synthetic cue catalog fixture. This is not a vision model.\n';
  const model = 'RAFIQ synthetic model placeholder. No weights or inference are present.\n';
  const policy = 'RAFIQ synthetic warning-policy fixture. This is not a calibrated policy.\n';
  const shipped = {
    ...manifest,
    assets: [
      { role: 'catalog', path: '/vision/fixture/catalog.txt', sha256: await hash(catalog) },
      { role: 'model', path: '/vision/fixture/model.txt', sha256: await hash(model) },
      { role: 'policy', path: '/vision/fixture/policy.txt', sha256: await hash(policy) },
    ],
  };
  const result = await verifyVisionAssets(true, new AbortController().signal, {
    fetchBytes: fetcher({
      '/vision/fixture/manifest.json': JSON.stringify(shipped),
      '/vision/fixture/catalog.txt': catalog,
      '/vision/fixture/model.txt': model,
      '/vision/fixture/policy.txt': policy,
    }),
  });
  expect(result.state).toBe('fixture');
});

test('MON-02 keeps only the newest frame and drops late work', async () => {
  const scheduler = new VisionFrameScheduler(async (frame) => {
    await Promise.resolve();
    return deriveCues(frame.cues);
  });
  const frame = (frameId: number, capturedAtMs: number): FrameInput => ({
    frameId, capturedAtMs, generation: 0,
    cues: { feedUsable: true, eyeClosure: true, eyeCuesUsable: true },
  });
  scheduler.submit(frame(1, 100));
  scheduler.submit(frame(2, 200));
  scheduler.submit(frame(3, 300));
  await scheduler.settle();
  const results = scheduler.takeResults();
  expect(results.map((result) => result.frameId)).toEqual([3]);
  expect(scheduler.dropped()).toBe(2);

  scheduler.discardGeneration(1);
  scheduler.submit({ ...frame(4, 400), generation: 0 });
  await scheduler.settle();
  expect(scheduler.takeResults()).toEqual([]);
  expect(scheduler.queueDepth()).toBe(0);
});

test('MON-02 maps missing cues to unavailable classes, not negatives', () => {
  const drowsiness = deriveCues({ feedUsable: true, eyeCuesUsable: true, eyeClosure: true });
  expect(drowsiness.positive.drowsiness).toBe(true);
  const unobservable = deriveCues({ feedUsable: true, eyeCuesUsable: false, eyeClosure: true });
  expect(unobservable.availability.drowsiness).toBe(false);
  expect(unobservable.positive.drowsiness).toBe(false);
  const loss = deriveCues({ feedUsable: false });
  expect(Object.values(loss.availability)).toEqual([false, false, false, false, false]);
});
