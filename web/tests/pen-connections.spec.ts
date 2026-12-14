import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  installAnalysisAccount,
  respondToPreflight,
  signInFixture,
} from './analysis-fixture';
import { expectLoaders, expectPenLayout } from './pen-fidelity';

// Synthetic fixtures for the RAFIQ.pen D23–D26 boards (USNTi, bl12N, d25016eb3c78, xuo2N).
const email = 'synthetic.driver@example.test';
const longClient = 'Atlas Mobility Research Workspace for Supervised Campus Evaluation';
const SESSION = '8e3a6200-4d85-4abd-a790-000000000206';
const rgb = {
  canvas: 'rgb(14, 16, 15)',
  surface: 'rgb(25, 28, 25)',
  active: 'rgb(41, 45, 38)',
  ink: 'rgb(255, 252, 225)',
  danger: 'rgb(255, 180, 167)',
  cyan: 'rgb(0, 186, 226)',
};

type Provider = {
  provider: 'chatgpt';
  qualification: 'qualified' | 'notQualified';
  connection: 'connected' | 'disconnected' | 'expired' | 'unavailable';
  consent: 'required' | 'granted' | 'revoked';
  disclosureVersion: string | null;
  disclosure: string | null;
};

function provider(overrides: Partial<Provider> = {}): Provider {
  return {
    provider: 'chatgpt', qualification: 'qualified', connection: 'connected', consent: 'required',
    disclosureVersion: 'chat-disclosure-1', disclosure: 'Synthetic provider keeps submitted data for 24 hours.',
    ...overrides,
  };
}

function json(route: Route, body: unknown, status = 200) {
  return route.request().method() === 'OPTIONS' ? respondToPreflight(route)
    : route.fulfill({ status, headers: corsHeaders, json: body });
}

async function installConnections(page: Page, providers: () => Provider[], held?: { send?: Promise<void> }) {
  await signInFixture(page, 'pen-connections');
  const accountId = await installAnalysisAccount(page, { accountId: 'pen-connections' });
  await page.route(api + '/account', route => json(route, {
    accountId, acceptedVersion: 'controlled-use-1', status: 'active', verified: true, registeredEmail: email, displayName: null,
  }));
  await page.route(api + '/connections/mcp', route => json(route, {
    endpoint: 'https://api.rafiq.example/mcp', tunnelEndpoint: null, availableScopes: ['driving:read', 'reports:author'],
    grants: [
      { grantId: 'g-read', clientId: 'https://atlas.example/client.json', clientName: longClient, scope: 'driving:read', grantedAt: '2026-12-13T18:00:00Z' },
      { grantId: 'g-author', clientId: 'https://atlas.example/client.json', clientName: longClient, scope: 'reports:author', grantedAt: '2026-12-13T18:00:00Z' },
    ],
  }));
  await page.route(api + '/sessions**', route => json(route, {
    items: [{
      sessionId: SESSION, startedAt: '2026-11-16T09:00:00Z', endedAt: '2026-11-16T09:15:00Z', state: 'ended',
      analyticsState: 'ready', lastDurableObservationMs: 900000, finalizationKind: 'normal',
      versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' },
    }],
    nextCursor: null,
  }));
  await page.route(api + '/connections/chat**', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/v1/connections/chat') return json(route, { providers: providers() });
    if (path.endsWith('/chatgpt')) return json(route, providers()[0]);
    if (path.endsWith('/messages')) {
      const body = route.request().postDataJSON() as { conversationId: string };
      if (held?.send) await held.send;
      return json(route, {
        conversationId: body.conversationId, scope: [SESSION], generatedAt: '2026-11-25T10:00:00Z',
        reply: 'Your recorded incident rate fell from 3 to 2 per monitored hour.',
      });
    }
    if (path.includes('/conversations/')) return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
    return route.fallback();
  });
}

// D26 awaiting a reply: a single Face Scanner status; the compact arc is reserved for Sending….
async function expectPendingReply(pending: Locator, mode: 'static' | 'playing') {
  const scanner = pending.getByRole('status', { name: 'Waiting for ChatGPT' });
  await expect(pending.getByRole('status')).toHaveCount(1);
  await expect(scanner).toBeVisible();
  await expect(pending.locator('.chat-turn-status')).toHaveText('Waiting for ChatGPT…');
  await expect(pending.locator('.chat-turn-status svg')).toHaveCount(0);
  if (mode === 'static') {
    await expect(scanner.locator('svg')).toHaveCount(0);
    await expect(scanner).toHaveCSS('background-image', /scanner-still\.png/);
    return;
  }
  const svg = scanner.locator('svg');
  await expect(svg).toBeVisible();
  const first = await svg.innerHTML();
  await expect.poll(() => svg.innerHTML()).not.toBe(first);
}

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

test('D23–D26 styles use only canonical --rafiq-* tokens', async () => {
  const css = await readFile(path.resolve('app/account/connections.css'), 'utf8');
  expect(css.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi) ?? []).toEqual([]);
  const values = [...css.matchAll(/var\((--[a-z0-9-]+)/gi)].map(([, name]) => name);
  expect(values.filter(name => !name.startsWith('--rafiq-') && !name.startsWith('--connections-'))).toEqual([]);
});

test('D23 Connections matches the Pen shell, grant rows, gallery cards and provider card', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await installConnections(page, () => [provider()]);
  await page.goto(origin + '/account/connections');
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();

  const settings = page.getByRole('navigation', { name: 'Settings' }).first();
  // Unified Settings shell (#205): the AnimatedTabs pill marks Connections as the current destination.
  const current = settings.getByRole('link', { name: 'Connections' });
  await expect(current).toHaveAttribute('aria-current', 'page');
  await expect(current.locator('span[class*="pill"]')).toHaveCSS('background-color', rgb.active);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toHaveCSS('font-size', '48px');
  await expect(page.getByRole('button', { name: 'Back', exact: true })).toHaveCSS('min-height', '44px');

  const mcp = page.getByRole('region', { name: 'MCP clients' });
  await expect(mcp.locator('.connections-endpoint')).toHaveCSS('background-color', rgb.surface);
  const setup = mcp.locator('details.connections-disclosure');
  await setup.locator('summary').click();
  await expect(setup).toHaveAttribute('open', '');
  await expect(setup.getByText(/remote Streamable HTTP server/)).toBeVisible();

  const grants = page.getByRole('list', { name: 'MCP clients with access' });
  await expect(grants.getByRole('listitem')).toHaveCount(1);
  const card = grants.locator('.connections-card');
  await expect(card).toHaveCSS('background-color', rgb.surface);
  await expect(card.getByRole('heading', { name: longClient })).toBeVisible();
  await expect(card.locator('dd[data-state=ready]')).toHaveCount(2);
  await expect(card.getByRole('button', { name: 'Revoke read access for ' + longClient })).toHaveCSS('color', rgb.danger);

  // SpotlightCard frames the gallery; BorderBeamCard holds the selected client and stays static under reduced motion.
  const gallery = page.getByRole('region', { name: 'Local MCP Client Gallery' });
  await expect(gallery.locator('[data-spotlight]')).toHaveAttribute('data-spotlight', 'false');
  await expect(gallery.locator('.mcp-gallery-beam')).toBeVisible();
  await expect(gallery.getByRole('tab', { name: 'Claude Desktop' })).toHaveCSS('background-color', rgb.active);

  const chat = page.locator('[data-chat-provider="chatgpt"]');
  await expect(chat).toContainText('Off · review required');
  await expect(chat.getByRole('link', { name: 'Review sharing for ChatGPT' })).toHaveCSS('border-top-color', 'rgb(114, 119, 107)');
  await expect(chat.getByRole('button', { name: 'Disconnect ChatGPT' })).toHaveCSS('color', rgb.danger);

  // Revocation dialog (HtnPk): Cancel receives focus, Escape restores the opener.
  const revoke = card.getByRole('button', { name: 'Revoke report authoring for ' + longClient });
  await revoke.click();
  const dialog = page.getByRole('alertdialog', { name: 'Revoke report authoring for ' + longClient + '?' });
  await expect(dialog).toHaveCSS('background-color', rgb.surface);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(revoke).toBeFocused();

  await expectPenLayout(page, page.locator('.entry'), info);
});

test('D23 gallery beam animates with motion allowed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await installConnections(page, () => [provider()]);
  await page.goto(origin + '/account/connections');
  const gallery = page.getByRole('region', { name: 'Local MCP Client Gallery' });
  await expect(gallery.locator('[data-spotlight]')).toHaveAttribute('data-spotlight', 'true');
  await expect(gallery.locator('.mcp-gallery-beam > span[aria-hidden]')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'MCP clients with access' }).getByRole('listitem')).toHaveCSS('opacity', '1');
});

test('D24 composes the reusable header, permission, always-private and return components', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await installConnections(page, () => [provider()]);
  let release: () => void = () => {};
  const saving = new Promise<void>(resolve => { release = resolve; });
  let state: Record<string, unknown> = {
    ticket: 'ticket-pen-206-synthetic', clientId: 'https://atlas.example/client.json', clientName: longClient,
    clientHost: 'atlas.example', redirectUri: 'http://127.0.0.1:49152/oauth/callback',
    requestedScopes: ['driving:read', 'reports:author'], attempt: 0, decision: null, confirmedScopes: [], hasCode: false,
  };
  await page.route(api + '/mcp/consent/**', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'GET') return json(route, state);
    await saving;
    const body = route.request().postDataJSON() as { decision: string; scopes: string[] };
    state = { ...state, decision: body.decision, confirmedScopes: body.scopes, hasCode: true };
    return json(route, state);
  });
  await page.goto(origin + '/account/mcp-authorize?ticket=ticket-pen-206-synthetic');

  // Compact identity header (E6xoN) replaces the workspace navigation.
  const header = page.locator('header.driver-identity');
  await expect(header.getByRole('img', { name: 'RAFIQ' })).toHaveCount(0);
  await expect(header.locator('svg')).toBeVisible();
  await expect(header).not.toContainText(email);
  await expect(page.getByRole('heading', { name: 'Review access for ' + longClient })).toHaveCSS('font-size', '40px');
  await expect(page.getByText('Client host', { exact: true })).toBeVisible();
  await expect(page.getByText('Local return host', { exact: true })).toBeVisible();

  // Permission components: unchecked closed (H2VXr/dSZXs) → checked (PA6iC) → expanded (vcTwS/KgWZx).
  const read = page.getByRole('checkbox', { name: 'Read driving data' });
  const allow = page.getByRole('button', { name: 'Allow selected' });
  await expect(read).toHaveCSS('width', '21px');
  await expect(read).toHaveCSS('background-color', rgb.canvas);
  await expect(allow).toHaveAttribute('aria-disabled', 'true');
  await expect(allow).toHaveCSS('background-color', 'rgb(36, 40, 36)');
  await read.check();
  await expect(read).toHaveCSS('background-color', rgb.ink);
  await expect(allow).toHaveAttribute('aria-disabled', 'false');
  const details = page.getByRole('button', { name: 'Report authoring details' });
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await details.press('Enter');
  await expect(details).toHaveAttribute('aria-expanded', 'true');
  await expect(details).toHaveCSS('border-top-color', rgb.ink);
  await expect(page.getByText(/Start a session or personal-trend report/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Author reports' })).not.toBeChecked();

  // Always private (Yg2Y0).
  const privacy = page.getByRole('region', { name: 'Always private' });
  await expect(privacy.getByRole('listitem')).toHaveCount(2);
  await expect(privacy.getByText('You can revoke each permission in Settings → Connections.')).toBeVisible();

  await expectPenLayout(page, page.locator('.entry'), info);

  // Saving shows the compact arc; the approved subset receipt (GJgaN) follows.
  await allow.click();
  await expect(page.getByRole('status').filter({ hasText: 'Saving your decision…' })).toBeVisible();
  await expect(page.locator('.mcp-consent-decision svg circle')).toHaveCSS('stroke', rgb.cyan);
  release();
  await expect(page.getByRole('heading', { name: 'Permissions approved for ' + longClient })).toBeFocused();
  await expect(page.getByText('Approved for this request')).toBeVisible();
  await expect(page.getByText('Not granted for this request')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Return to ' + longClient })).toBeVisible();
});

test('D24 unknown outcome, resolving, retry and failed return keep the decision recoverable', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installConnections(page, () => [provider()]);
  let releaseResolve: () => void = () => {};
  const resolving = new Promise<void>(resolve => { releaseResolve = resolve; });
  let failSave = true;
  let state: Record<string, unknown> = {
    ticket: 'ticket-pen-206-retry', clientId: 'https://atlas.example/client.json', clientName: longClient,
    clientHost: 'atlas.example', redirectUri: 'https://atlas.example/oauth/callback',
    requestedScopes: ['driving:read', 'reports:author'], attempt: 0, decision: null, confirmedScopes: [], hasCode: false,
  };
  await page.route(api + '/mcp/consent/**', async route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'GET') return json(route, state);
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/resolve')) {
      await resolving;
      state = { ...state, attempt: 1 };
      return json(route, { attempt: 1 });
    }
    if (path.endsWith('/return')) return json(route, { code: 'request_failed' }, 503);
    if (failSave) {
      failSave = false;
      return json(route, { code: 'request_failed' }, 503);
    }
    const body = route.request().postDataJSON() as { decision: string; scopes: string[] };
    state = { ...state, decision: body.decision, confirmedScopes: body.scopes, hasCode: true };
    return json(route, state);
  });
  await page.goto(origin + '/account/mcp-authorize?ticket=ticket-pen-206-retry');

  // E6xoN: the compact header carries the wordmark only; the account appears once under Signed in as.
  await expect(page.locator('header.driver-identity')).not.toContainText(email);
  await expect(page.getByRole('main')).toContainText(email);

  const read = page.getByRole('checkbox', { name: 'Read driving data' });
  await read.check();
  await page.getByRole('button', { name: 'Allow selected' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Couldn’t save your decision');
  await page.getByRole('button', { name: 'Check decision status' }).click();

  // O2nKF: resolving an unknown outcome disables both decisions.
  await expect(page.getByRole('status').filter({ hasText: 'Checking whether your decision was saved…' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Decline' })).toHaveAttribute('aria-disabled', 'true');
  releaseResolve();

  // c5uNw: a confirmed failure keeps the selection and offers Retry saving decision.
  const retry = page.getByRole('button', { name: 'Retry saving decision' });
  await expect(page.getByRole('status').filter({ hasText: 'Couldn’t save your decision' })).toBeVisible();
  await expect(page.getByText('Your selection is preserved. Try saving your decision again.')).toBeVisible();
  await expect(read).toBeChecked();
  await expect(page.getByRole('button', { name: 'Allow selected' })).toHaveCount(0);
  await expect(retry).toHaveAttribute('aria-disabled', 'false');
  await retry.click();
  await expect(page.getByRole('heading', { name: 'Permissions approved for ' + longClient })).toBeFocused();

  // l3FNR: a failed handoff keeps the confirmed outcome and never asks for the grant again.
  await page.getByRole('button', { name: 'Return to ' + longClient }).click();
  await expect(page.getByRole('heading', { name: 'Couldn’t return to ' + longClient, level: 3 })).toBeVisible();
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('Your decision was saved. Try returning to the client again.');
  await expect(page.getByText('Approved for this request')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Return to ' + longClient })).toBeVisible();
});

test('D25 connect, review sharing, confirmed, expired and unavailable states', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  let current = provider({ connection: 'disconnected' });
  await installConnections(page, () => [current]);
  await page.route(api + '/connections/chat/chatgpt/consent', route => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    current = { ...current, consent: 'granted' };
    return json(route, current);
  });
  const steps = page.getByRole('list', { name: 'Connection steps' });

  await page.goto(origin + '/account/chat-connection?provider=chatgpt');
  await expect(page.getByRole('heading', { name: 'Connect your subscription', level: 2 })).toBeVisible();
  await expect(steps.locator('[data-step-state=current] .chat-step-marker')).toHaveCSS('background-color', rgb.ink);
  await expect(page.getByRole('button', { name: 'Connect' })).toHaveCSS('background-color', rgb.ink);

  current = provider();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Share driving data with ChatGPT?' })).toBeVisible();
  await expect(steps.locator('[data-step-state=completed] .chat-step-marker')).toHaveCSS('border-top-color', 'rgb(185, 227, 196)');
  await expect(steps).toContainText('1. Connect your subscription');
  await expect(page.getByRole('button', { name: 'Allow sharing' })).toHaveCSS('background-color', rgb.ink);
  await expectPenLayout(page, page.locator('.entry'), info);

  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeVisible();
  await expect(steps.locator('[data-step-state=completed]')).toHaveCount(2);

  current = provider({ connection: 'expired' });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Reconnect your subscription' })).toBeVisible();
  current = provider({ connection: 'unavailable' });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'ChatGPT is temporarily unavailable' })).toBeVisible();
  await expect(page.locator('.chat-connection-shell dd[data-state=unavailable]').first()).toBeVisible();
});

test('D26 empty, answer with sessions used, pending loaders, revocation and disposal', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  let release: () => void = () => {};
  const held = { send: new Promise<void>(resolve => { release = resolve; }) };
  await installConnections(page, () => [provider({ consent: 'granted' })], held);
  await page.goto(origin + '/account/chat?provider=chatgpt');

  await expect(page.getByRole('heading', { name: 'Ask about your sessions' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Temporary chat', level: 1 })).toHaveCSS('font-size', '52px');
  const rail = page.getByRole('complementary', { name: 'Data scope' });
  await expect(rail).toHaveCSS('background-color', rgb.active);
  await expect(rail.getByText('Data sharing is on')).toHaveCSS('color', 'rgb(185, 227, 196)');
  await expect(page.getByRole('button', { name: 'Close chat' })).toBeVisible();
  await expectPenLayout(page, page.locator('.entry'), info);

  // Pending reply: one Face Scanner stays static under reduced motion beside the static Pen status (amsxx).
  await page.getByRole('button', { name: /most recent completed session/ }).click();
  await page.getByRole('button', { name: 'Send' }).click();
  const pending = page.locator('.chat-pending-reply');
  await expectPendingReply(pending, 'static');
  release();
  const reply = page.locator('[data-chat-turn="reply"]');
  await expect(reply).toContainText('Your recorded incident rate fell');
  await expectLoaders(pending.getByRole('status'), pending.locator('svg'), 'done');
  const used = reply.locator('details.chat-sessions-used');
  await used.locator('summary').click();
  await expect(used).toHaveAttribute('open', '');
  await expect(used.getByRole('link')).toHaveCount(1);

  // Mid-flight revocation clears the conversation and shows the disposal notice.
  await page.evaluate(() => {
    const channel = new BroadcastChannel('rafiq-chat-lifecycle');
    channel.postMessage({ type: 'revoked', provider: 'chatgpt' });
    channel.close();
  });
  await expect(page.getByRole('heading', { name: 'Sharing turned off' })).toBeVisible();
  await expect(page.getByText('RAFIQ closed this chat and cleared the conversation and your draft.')).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
});

test('D26 pending reply plays the Face Scanner when motion is allowed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  let release: () => void = () => {};
  const held = { send: new Promise<void>(resolve => { release = resolve; }) };
  await installConnections(page, () => [provider({ consent: 'granted' })], held);
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await page.getByLabel('Your question').fill('How has my recorded incident rate changed?');
  await page.getByRole('button', { name: 'Send' }).click();
  const pending = page.locator('.chat-pending-reply');
  await expectPendingReply(pending, 'playing');
  release();
  await expect(page.locator('[data-chat-turn="reply"]')).toBeVisible();
  await expect(pending).toHaveCount(0);
});
