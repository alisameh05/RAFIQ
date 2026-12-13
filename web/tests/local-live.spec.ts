import { expect, test } from '@playwright/test';
import { isLocalLiveMode, resolveAccountApiOrigin } from '../app/account-entry/runtime-mode';
import { attemptTimeoutMs, confirmationTimeoutMs } from '../app/account/emergency-dispatch';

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
