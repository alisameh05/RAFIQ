import { expect, test } from '@playwright/test';
import { isLocalLiveMode, resolveAccountApiOrigin } from '../app/account-entry/runtime-mode';
import { EmergencyDispatch, attemptTimeoutMs, confirmationTimeoutMs } from '../app/account/emergency-dispatch';

test('resolveAccountApiOrigin allows loopback API in local-live even under production Next start', () => {
  expect(isLocalLiveMode({ RAFIQ_MODE: 'local-live' })).toBe(true);
  expect(isLocalLiveMode({ RAFIQ_MODE: 'local-fixture' })).toBe(false);

  expect(resolveAccountApiOrigin({
    NODE_ENV: 'production',
    RAFIQ_MODE: 'local-live',
    RAFIQ_ACCOUNT_API_ORIGIN: 'http://127.0.0.1:8000',
  })).toBe('http://127.0.0.1:8000');

  expect(resolveAccountApiOrigin({
    NODE_ENV: 'production',
    RAFIQ_MODE: 'hosted-validation',
    RAFIQ_ACCOUNT_API_ORIGIN: 'http://127.0.0.1:8000',
  })).toBeNull();

  expect(resolveAccountApiOrigin({
    NODE_ENV: 'production',
    RAFIQ_MODE: 'local-live',
    RAFIQ_ACCOUNT_API_ORIGIN: 'http://evil.example:8000',
  })).toBeNull();

  expect(resolveAccountApiOrigin({
    NODE_ENV: 'production',
    RAFIQ_MODE: 'local-live',
    RAFIQ_ACCOUNT_API_ORIGIN: 'https://api.example.test',
  })).toBe('https://api.example.test');
});

test('emergency confirmation keeps the 2-second protocol timeout except in local-live', () => {
  expect(confirmationTimeoutMs(false)).toBe(2_000);
  expect(confirmationTimeoutMs(true)).toBe(10_000);
  expect(attemptTimeoutMs(false)).toBe(7_000);
  expect(attemptTimeoutMs(true)).toBe(15_000);
});

test('local-live emergency control requests survive a cloud round trip', async () => {
  // Cloud round trips take 2 to 4 seconds. A start that gives up sooner leaves the driver
  // with a countdown that can never reach a contact.
  const originals = new Map(['document', 'navigator', 'window'].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const stubs: Record<string, unknown> = {
    document: { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined },
    navigator: { onLine: true },
    window: globalThis,
  };
  for (const [name, value] of Object.entries(stubs)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  try {
    const completed: string[] = [];
    const slowCloud = (path: string, signal: AbortSignal) => new Promise<Record<string, unknown>>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setTimeout(() => {
        completed.push(path.endsWith('/invalidation') ? 'stop' : 'start');
        resolve({
          state: 'active', countdownStartedAt: '2026-12-15T00:00:00.000Z', deadline: '2026-12-15T00:02:00.000Z',
        });
      }, 2_500);
    });
    let extended = 0;
    const dispatch = new EmergencyDispatch('session', slowCloud, () => undefined, () => { extended += 1; },
      confirmationTimeoutMs(true), attemptTimeoutMs(true));
    dispatch.start('incident');
    await expect.poll(() => extended, { timeout: 4_000 }).toBe(1);
    dispatch.stop('canceled');
    await expect.poll(() => completed, { timeout: 4_000 }).toEqual(['start', 'stop']);
    dispatch.close();
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
