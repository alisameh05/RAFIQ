import { sign } from 'node:crypto';
import type { Page, Route } from '@playwright/test';

export const analysisFixtureOrigin = process.env.RAFIQ_LANDING_PENDING_ORIGIN;
export const analysisFixtureApi = 'https://accounts.example.test/api/v1';
const origin = analysisFixtureOrigin;


export const corsHeaders = {
  'access-control-allow-origin': origin ?? '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, idempotency-key',
  'access-control-expose-headers': 'retry-after, x-request-id',
};

export function respondToPreflight(route: Route) {
  return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
}

export function fixtureIdentity(driver: string) {
  const userId = 'user_' + driver;
  const sessionId = 'sess_' + driver;
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = encode({ alg: 'RS256', typ: 'JWT', kid: 'synthetic', cat: 'cl_B7d4PD111AAA' }) + '.' + encode({
    sub: userId, sid: sessionId, iss: 'https://clerk.example.test', azp: origin,
    iat: now, nbf: now - 10, exp: now + 300, sts: 'active',
  });
  const token = data + '.' + sign('RSA-SHA256', Buffer.from(data), process.env.RAFIQ_LOCAL_CLERK_KEY!).toString('base64url');
  return { userId, sessionId, token, now };
}

export async function signInFixture(page: Page, driver: string) {
  const { userId, sessionId, token, now } = fixtureIdentity(driver);
  await page.context().addCookies([
    { url: origin!, name: '__session', value: token },
    { url: origin!, name: '__client_uat', value: String(now) },
  ]);
  await page.route('https://clerk.example.test/**', (route) => route.abort());
  await page.route('https://accounts.example.test/api/v1/recording-consent', (route) => route.request().method() === 'OPTIONS' ? respondToPreflight(route) : route.fulfill({ json: {
    revision: 'consent-0',
    settings: { enabled: false, behaviors: [], preSeconds: 3, postSeconds: 3 },
    catalog: {
      version: 'phase-1-fixture-1',
      behaviors: { drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking' },
    },
  } }));
  await page.addInitScript(({ userId, sessionId, token }) => {
    const authority = (userId: string, sessionId: string, token: string) => {
      const session = {
        id: sessionId, status: 'active', getToken: async () => token,
        lastActiveToken: { jwt: { claims: { sub: userId, sid: sessionId, sts: 'active' } } },
      };
      return {
        client: { sessions: [session] }, session, organization: null,
        user: {
          id: userId, deleteSelfEnabled: false,
          primaryEmailAddress: { id: 'idn_synthetic', emailAddress: 'verification@example.test' },
        },
      };
    };
    const currentToken = document.cookie.split('; ').find((cookie) => cookie.startsWith('__session='))?.slice(10);
    const claims = currentToken && JSON.parse(atob(currentToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    let resources = claims ? authority(claims.sub, claims.sid, currentToken!) : authority(userId, sessionId, token);
    const listeners = new Set<(resources: object) => void>();
    const clerk = {
      loaded: true, ...resources,
      __internal_lastEmittedResources: resources,
      on(event: string, listener: (status: string) => void) {
        if (event === 'status') queueMicrotask(() => listener('ready'));
      },
      off() {},
      addListener(listener: (resources: object) => void) {
        listeners.add(listener);
        queueMicrotask(() => listener(resources));
        return () => listeners.delete(listener);
      },
      mountUserProfile(node: HTMLElement) { node.textContent = 'Synthetic Clerk identity settings'; },
      unmountUserProfile(node: HTMLElement) { node.textContent = ''; },
      async signOut({ redirectUrl }: { redirectUrl: string }) {
        document.cookie = '__session=; path=/; max-age=0';
        document.cookie = '__client_uat=; path=/; max-age=0';
        window.location.assign(redirectUrl);
      },
    };
    Object.defineProperty(window, 'Clerk', { value: clerk });
    window.addEventListener('rafiq-fixture-switch', (event) => {
      const detail = (event as CustomEvent<{ userId: string; sessionId: string; token: string }>).detail;
      resources = authority(detail.userId, detail.sessionId, detail.token);
      Object.assign(clerk, resources, { __internal_lastEmittedResources: resources });
      for (const listener of listeners) listener(resources);
    });
  }, { userId, sessionId, token });
  return token;
}

export async function installAnalysisAccount(page: Page, {
  accountId = 'synthetic-analysis-account', acceptedVersion = 'controlled-use-1',
} = {}) {
  await page.route(analysisFixtureApi + '/account', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ headers: corsHeaders, json: { accountId, acceptedVersion, status: 'active', verified: true } }));
  await page.route(analysisFixtureApi + '/account/workspace', (route) =>
    route.request().method() === 'OPTIONS' ? respondToPreflight(route)
      : route.fulfill({ headers: corsHeaders, json: { accountId, acceptedVersion, destination: 'dashboard' } }));
  return accountId;
}
