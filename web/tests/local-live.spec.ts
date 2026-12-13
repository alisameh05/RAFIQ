import { expect, test } from '@playwright/test';
import { isLocalLiveMode, resolveAccountApiOrigin } from '../app/account-entry/runtime-mode';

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
