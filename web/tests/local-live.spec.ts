import { expect, test } from '@playwright/test';
import { isLocalLiveMode, localLiveRedirect, resolveAccountApiOrigin } from '../app/account-entry/runtime-mode';
import { EmergencyDispatch, attemptLabel, attemptTimeoutMs, confirmationTimeoutMs } from '../app/account/emergency-dispatch';
import { requestDeadline, type GateRequest } from '../app/account/session-contract';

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

test('local-live sends the other loopback name to the origin that the API accepts', () => {
  const env = { RAFIQ_MODE: 'local-live', RAFIQ_WEB_ORIGIN: 'http://127.0.0.1:3000' };
  expect(localLiveRedirect(env, 'localhost:3000', '/sign-in?session=1')).toBe('http://127.0.0.1:3000/sign-in?session=1');
  expect(localLiveRedirect(env, '127.0.0.1:3000', '/sign-in')).toBeNull();
  expect(localLiveRedirect({ ...env, RAFIQ_WEB_ORIGIN: 'http://localhost:3000' }, '127.0.0.1:3000', '/')).toBe('http://localhost:3000/');

  // Health checks, tunnels, other ports and other modes keep their address.
  expect(localLiveRedirect(env, 'localhost:3000', '/healthz')).toBeNull();
  expect(localLiveRedirect(env, 'rafiq-dev.example.test', '/sign-in')).toBeNull();
  expect(localLiveRedirect(env, 'localhost:3135', '/sign-in')).toBeNull();
  expect(localLiveRedirect({ ...env, RAFIQ_WEB_ORIGIN: 'https://app.example.test' }, 'localhost:3000', '/')).toBeNull();
  expect(localLiveRedirect({ ...env, RAFIQ_MODE: 'local-fixture' }, 'localhost:3000', '/sign-in')).toBeNull();
  // A path that starts with two slashes must not change the host.
  expect(localLiveRedirect(env, 'localhost:3000', '//evil.example/x')).toBe('http://127.0.0.1:3000//evil.example/x');
});

test('emergency confirmation keeps the 2-second protocol timeout except in local-live', () => {
  expect(confirmationTimeoutMs(false)).toBe(2_000);
  expect(confirmationTimeoutMs(true)).toBe(20_000);
  expect(attemptTimeoutMs(false)).toBe(7_000);
  expect(attemptTimeoutMs(true)).toBe(45_000);
});

test('a slow live emergency attempt keeps its own deadline instead of the default one', async () => {
  // The server withholds the email when the browser hangs up, so a 10-second default would cancel the alert.
  test.setTimeout(45_000);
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
  let dispatch: EmergencyDispatch | undefined;
  let camera: NodeJS.Timeout | undefined;
  try {
    const now = () => new Date().toISOString();
    const deadline = new Date(Date.now() + 120_000).toISOString();
    let outcome = '';
    let labels: string[] = [];
    const slowAttempt: GateRequest = async (path, signal, method = 'GET', _body, options) => {
      const limit = requestDeadline(signal, options);
      if (path.endsWith('/confirmation')) return { challenge: 'challenge' };
      if (path.endsWith('/attempts')) {
        outcome = 'pending';
        await new Promise<void>((resolve, reject) => {
          limit.addEventListener('abort', () => { outcome = 'withheld'; reject(limit.reason); }, { once: true });
          setTimeout(resolve, 11_000);
        });
        if (outcome === 'pending') outcome = 'accepted';
        return {};
      }
      if (method === 'PUT') return { state: 'active', countdownStartedAt: now(), deadline };
      return {
        state: 'active', checkedAt: now(), deadline,
        nextTarget: outcome ? null : { contactId: 'contact', destinationVersion: '1', channel: 'email', contactOrder: 1 },
        attempts: outcome ? [{ attemptId: 'attempt', channel: 'email', contactOrder: 1, updatedAt: now(),
          state: outcome === 'accepted' ? 'accepted' : 'pending' }] : [],
      };
    };
    dispatch = new EmergencyDispatch('session', slowAttempt, (status) => { labels = status.attempts.map(attemptLabel); },
      () => undefined, confirmationTimeoutMs(true), attemptTimeoutMs(true));
    dispatch.start('incident');
    camera = setInterval(() => dispatch?.observe(performance.now(), true), 50);
    await expect.poll(() => outcome, { timeout: 35_000 }).toMatch(/accepted|withheld/);
    expect(outcome).toBe('accepted');
    await expect.poll(() => labels, { timeout: 5_000 }).toEqual(['Contact 1 · Email · Accepted']);
  } finally {
    clearInterval(camera);
    dispatch?.close();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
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
