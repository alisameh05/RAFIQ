import { expect, test, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  installAnalysisAccount,
  respondToPreflight,
  signInFixture,
} from './analysis-fixture';

type ProviderState = {
  provider: 'chatgpt' | 'claude';
  qualification: 'qualified' | 'notQualified';
  connection: 'connected' | 'disconnected' | 'expired' | 'unavailable';
  consent: 'required' | 'granted' | 'revoked';
  disclosureVersion: string | null;
  disclosure: string | null;
};

type ChatMockBroker = {
  driverStates: Record<'a' | 'b', ProviderState[]>;
  failChatReads: boolean;
  failNextChatRead: boolean;
  failLinkStart: boolean;
  consentDelayMs: number;
  failNextConsentWith: { status: number; code: string; commitBeforeFail?: boolean } | null;
  failNextDisconnectWith: { status: number; code: string; commitBeforeFail?: boolean } | null;
  outageOnDisconnect: boolean;
  usedStates: Set<string>;
  pendingStates: Map<string, { driver: 'a' | 'b'; provider: string }>;
  consentCalls: Array<{ driver: 'a' | 'b'; provider: string; decision: string; disclosureVersion: string }>;
  disconnectCalls: Array<{ driver: 'a' | 'b'; provider: string }>;
  nextStateIndex: number;
};

const DISCLOSURE_VERSION = 'chat-disclosure-1';
const DISCLOSURE_TEXT =
  'Your messages and relevant approved driving summaries are sent to the connected provider for temporary chat responses.';

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

async function checkViewportReflow(page: Page, width: number, zoom = 1) {
  await page.setViewportSize({ width, height: 800 });
  if (zoom !== 1) {
    await page.evaluate((value) => {
      document.body.style.zoom = String(value);
    }, zoom);
  }
  try {
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(width);
    await page.getByRole('heading', { level: 1 }).focus();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.matches(':focus-visible'))).toBe(true);
    await expect(page.locator(':focus-visible')).toBeInViewport();
  } finally {
    if (zoom !== 1) {
      await page.evaluate(() => {
        document.body.style.zoom = '';
      });
    }
  }
}

async function fulfillProblem(route: Parameters<Parameters<Page['route']>[1]>[0], status: number, code: string, title: string) {
  return route.fulfill({
    status,
    headers: corsHeaders,
    json: { type: `urn:rafiq:problem:${code}`, title, status, code, requestId: `req-${code}` },
  });
}

async function installChatMockRoutes(
  page: Page,
  broker: ChatMockBroker,
  resolveDriver: (authHeader: string | undefined) => 'a' | 'b',
) {
  await page.route(api + '/connections/chat**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const reqUrl = new URL(route.request().url());
    const driver = resolveDriver(route.request().headers().authorization);

    if (reqUrl.pathname === '/api/v1/connections/chat') {
      if (broker.failChatReads || broker.failNextChatRead) {
        broker.failNextChatRead = false;
        return fulfillProblem(route, 503, 'provider_unavailable', 'Chat providers unavailable');
      }
      return route.fulfill({ headers: corsHeaders, json: { providers: broker.driverStates[driver] } });
    }

    const provider = reqUrl.pathname.split('/')[5];
    if (reqUrl.pathname.endsWith('/consent') && route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as { decision: 'grant' | 'revoke'; disclosureVersion: string };
      broker.consentCalls.push({ driver, provider, ...body });
      if (broker.consentDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, broker.consentDelayMs));
      }
      if (broker.failNextConsentWith) {
        const failure = broker.failNextConsentWith;
        broker.failNextConsentWith = null;
        if (failure.commitBeforeFail) {
          broker.driverStates[driver] = broker.driverStates[driver].map((item) =>
            item.provider === provider ? { ...item, consent: body.decision === 'grant' ? 'granted' : 'revoked' } : item,
          );
        }
        return fulfillProblem(route, failure.status, failure.code, 'Consent write failed');
      }
      const current = broker.driverStates[driver].find((item) => item.provider === provider);
      if (body.decision === 'grant') {
        if (!current || current.qualification !== 'qualified' || current.connection !== 'connected'
          || !current.disclosure || !current.disclosureVersion) {
          return fulfillProblem(route, 409, 'disclosure_unavailable', 'Unavailable');
        }
        if (body.disclosureVersion !== current.disclosureVersion) {
          return fulfillProblem(route, 409, 'disclosure_version_changed', 'Disclosure changed');
        }
        broker.driverStates[driver] = broker.driverStates[driver].map((item) =>
          item.provider === provider ? { ...item, consent: 'granted' as const } : item,
        );
      } else {
        if (!current || current.connection === 'disconnected') {
          return fulfillProblem(route, 409, 'connection_required', 'Not connected');
        }
        broker.driverStates[driver] = broker.driverStates[driver].map((item) =>
          item.provider === provider ? { ...item, consent: 'revoked' as const } : item,
        );
      }
      return route.fulfill({
        headers: corsHeaders,
        json: broker.driverStates[driver].find((item) => item.provider === provider),
      });
    }

    if (reqUrl.pathname === `/api/v1/connections/chat/${provider}` && route.request().method() === 'DELETE') {
      broker.disconnectCalls.push({ driver, provider });
      if (broker.consentDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, broker.consentDelayMs));
      }
      if (broker.failNextDisconnectWith) {
        const failure = broker.failNextDisconnectWith;
        broker.failNextDisconnectWith = null;
        if (failure.commitBeforeFail) {
          broker.driverStates[driver] = broker.driverStates[driver].map((item) =>
            item.provider === provider
              ? { ...item, connection: broker.outageOnDisconnect ? 'unavailable' : 'disconnected', consent: 'required' }
              : item,
          );
        }
        return fulfillProblem(route, failure.status, failure.code, 'Disconnect failed');
      }
      broker.driverStates[driver] = broker.driverStates[driver].map((item) =>
        item.provider === provider
          ? {
            ...item,
            connection: broker.outageOnDisconnect ? 'unavailable' as const : 'disconnected' as const,
            consent: 'required' as const,
          }
          : item,
      );
      return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
    }
    if (reqUrl.pathname.endsWith('/link')) {
      if (broker.failLinkStart) {
        return route.fulfill({
          status: 503,
          headers: corsHeaders,
          json: {
            type: 'urn:rafiq:problem:provider_unavailable',
            title: 'Provider unavailable',
            status: 503,
            code: 'provider_unavailable',
            requestId: 'req-start-outage',
          },
        });
      }
      const state = `state_${driver}_${++broker.nextStateIndex}`;
      broker.pendingStates.set(state, { driver, provider });
      return route.fulfill({
        headers: corsHeaders,
        json: {
          authorizationUrl: `https://provider.example/authorize?provider=${provider}&state=${state}`,
          expiresAt: '2026-12-10T01:00:00Z',
        },
      });
    }

    if (reqUrl.pathname.endsWith('/link/completion')) {
      const body = route.request().postDataJSON() as { state: string; code: string };
      if (broker.usedStates.has(body.state)) {
        return route.fulfill({
          status: 409,
          headers: corsHeaders,
          json: {
            type: 'urn:rafiq:problem:link_state_replayed',
            title: 'Replayed',
            status: 409,
            code: 'link_state_replayed',
            requestId: 'req-replay',
          },
        });
      }
      const pending = broker.pendingStates.get(body.state);
      if (!pending || pending.driver !== driver || pending.provider !== provider) {
        return route.fulfill({
          status: 400,
          headers: corsHeaders,
          json: {
            type: 'urn:rafiq:problem:link_state_invalid',
            title: 'Invalid state',
            status: 400,
            code: 'link_state_invalid',
            requestId: 'req-invalid',
          },
        });
      }
      broker.pendingStates.delete(body.state);
      broker.usedStates.add(body.state);

      if (body.code === 'local_test_ineligible') {
        return route.fulfill({
          status: 422,
          headers: corsHeaders,
          json: {
            type: 'urn:rafiq:problem:subscription_ineligible',
            title: 'Ineligible',
            status: 422,
            code: 'subscription_ineligible',
            requestId: 'req-ineligible',
          },
        });
      }
      if (body.code === 'local_test_outage') {
        return route.fulfill({
          status: 503,
          headers: corsHeaders,
          json: {
            type: 'urn:rafiq:problem:provider_unavailable',
            title: 'Unavailable',
            status: 503,
            code: 'provider_unavailable',
            requestId: 'req-outage',
          },
        });
      }

      const updated = broker.driverStates[driver].map((item) =>
        item.provider === provider ? { ...item, connection: 'connected' as const, consent: 'required' as const } : item,
      );
      broker.driverStates[driver] = updated;
      return route.fulfill({
        headers: corsHeaders,
        json: updated.find((item) => item.provider === provider),
      });
    }
  });
}

test('D23 and D25 manage optional chat provider status, linking, owner isolation, and recovery', async ({ page }) => {
  await signInFixture(page, 'chat-a');
  const driverB = fixtureIdentity('chat-b');
  const tokenB = driverB.token;
  await installAnalysisAccount(page, { accountId: 'account-chat-a' });

  const broker: ChatMockBroker = {
    driverStates: {
      a: [
        {
          provider: 'chatgpt',
          qualification: 'qualified',
          connection: 'disconnected',
          consent: 'required',
          disclosureVersion: DISCLOSURE_VERSION,
          disclosure: DISCLOSURE_TEXT,
        },
        {
          provider: 'claude',
          qualification: 'notQualified',
          connection: 'unavailable',
          consent: 'required',
          disclosureVersion: null,
          disclosure: null,
        },
      ],
      b: [
        {
          provider: 'chatgpt',
          qualification: 'qualified',
          connection: 'disconnected',
          consent: 'required',
          disclosureVersion: DISCLOSURE_VERSION,
          disclosure: DISCLOSURE_TEXT,
        },
        {
          provider: 'claude',
          qualification: 'notQualified',
          connection: 'unavailable',
          consent: 'required',
          disclosureVersion: null,
          disclosure: null,
        },
      ],
    },
    failChatReads: true,
    failNextChatRead: false,
    failLinkStart: false,
    consentDelayMs: 0,
    failNextConsentWith: null,
    failNextDisconnectWith: null,
    outageOnDisconnect: false,
    usedStates: new Set<string>(),
    pendingStates: new Map<string, { driver: 'a' | 'b'; provider: string }>(),
    consentCalls: [],
    disconnectCalls: [],
    nextStateIndex: 0,
  };

  let failMcpReads = false;

  await page.route(api + '/connections/mcp', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (failMcpReads) {
      return route.fulfill({
        status: 503,
        headers: corsHeaders,
        json: { type: 'urn:rafiq:problem:mcp_unavailable', title: 'Unavailable', status: 503, code: 'mcp_unavailable', requestId: 'req-mcp-err' },
      });
    }
    return route.fulfill({
      headers: corsHeaders,
      json: {
        endpoint: 'https://api.rafiq.example/mcp',
        availableScopes: ['driving:read', 'reports:author'],
        grants: [
          {
            grantId: '8e3a6200-4d85-4abd-a790-000000000011',
            clientId: 'https://reference-client.example/metadata.json',
            clientName: 'RAFIQ Reference Client',
            scope: 'driving:read',
            grantedAt: '2026-12-09T10:00:00Z',
          },
        ],
      },
    });
  });

  await installChatMockRoutes(page, broker, (auth) => (auth === 'Bearer ' + tokenB ? 'b' : 'a'));

  await page.route('https://provider.example/authorize**', async (route) => {
    const reqUrl = new URL(route.request().url());
    const provider = reqUrl.searchParams.get('provider');
    const state = reqUrl.searchParams.get('state');
    await route.fulfill({
      status: 302,
      headers: {
        location: `${origin}/account/chat-connection?provider=${provider}&state=${state}&code=local_test_primary_ok`,
      },
    });
  });

  // Navigate from Privacy ("Manage connections") to D23 Connections.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/privacy');
  await page.getByRole('link', { name: 'Manage connections' }).click();
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();

  // Verify MCP section works independently when chat providers fail to load, including Copy endpoint and Setup order.
  const mcpSection = page.getByRole('region', { name: 'MCP clients' });
  const chatSection = page.getByRole('region', { name: 'Optional chat providers' });
  await expect(mcpSection).toContainText('https://api.rafiq.example/mcp');
  await expect(mcpSection).toContainText('RAFIQ Reference Client');
  await expect(mcpSection).toContainText('Active');
  await mcpSection.getByRole('button', { name: 'Copy endpoint' }).click().catch(() => {});
  await expect(mcpSection.getByText(/Endpoint copied|Couldn’t copy\./)).toBeVisible();
  await expect(chatSection.getByRole('alert')).toHaveText('Couldn’t load chat providers');

  // Verify section order (MCP clients precedes Optional chat providers; Setup instructions precedes client list).
  const orderOk = await page.evaluate(() => {
    const mcp = document.getElementById('connections-mcp-heading');
    const chat = document.getElementById('connections-chat-heading');
    const setup = document.querySelector('.connections-disclosure');
    const clients = document.querySelector('.connections-list');
    return Boolean(
      mcp && chat && setup && clients
      && (mcp.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING)
      && (setup.compareDocumentPosition(clients) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
  });
  expect(orderOk).toBe(true);

  // Scoped retry recovers chat providers while MCP stays intact.
  broker.failChatReads = false;
  await chatSection.getByRole('button', { name: 'Retry' }).click();
  const chatgptCard = chatSection.locator('[data-chat-provider="chatgpt"]');
  const claudeCard = chatSection.locator('[data-chat-provider="claude"]');
  await expect(chatgptCard).toContainText('Qualified');
  await expect(chatgptCard).toContainText('Not connected');
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(chatgptCard.getByRole('link', { name: 'Connect ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('link', { name: /Open chat/ })).toHaveCount(0);

  await expect(claudeCard).toContainText('Not qualified');
  await expect(claudeCard).toContainText('Unavailable');
  await expect(claudeCard).toContainText('Off · review required');
  await expect(claudeCard).toContainText('Claude isn’t available in RAFIQ yet.');
  await expect(claudeCard.getByRole('link')).toHaveCount(0);

  // Verify MCP failure stays scoped and never blocks Optional chat providers.
  failMcpReads = true;
  await page.reload();
  await expect(mcpSection.getByRole('alert')).toHaveText('Couldn’t load MCP connections');
  await expect(chatgptCard.getByRole('link', { name: 'Connect ChatGPT' })).toBeVisible();
  failMcpReads = false;
  await mcpSection.getByRole('button', { name: 'Retry' }).click();
  await expect(mcpSection).toContainText('https://api.rafiq.example/mcp');

  // Keyboard navigation to D25 and pending/linking flow.
  const connectLink = chatgptCard.getByRole('link', { name: 'Connect ChatGPT' });
  await connectLink.focus();
  await expect(connectLink).toBeFocused();
  await connectLink.press('Enter');

  await expect(page.getByRole('heading', { name: 'Chat connection and consent', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to Connections' })).toBeVisible();
  // Verify Back to Connections appears before the page heading per D25-SHAPE.
  const d25HeaderOrder = await page.evaluate(() => {
    const back = document.querySelector('.connections-back');
    const heading = document.getElementById('driver-content');
    return Boolean(back && heading && (back.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING));
  });
  expect(d25HeaderOrder).toBe(true);
  await expect(page.getByRole('region', { name: 'ChatGPT' })).toContainText('Not connected');
  await expect(page.getByRole('list', { name: 'Connection steps' })).toContainText('1. Connect your subscription');
  await expect(page.getByRole('list', { name: 'Connection steps' })).toContainText('2. Review sharing');
  await expect(page.getByRole('main')).not.toContainText('@example');

  // Provider outage on startLink keeps Connect stage stable and shows inline alert.
  broker.failLinkStart = true;
  const connectBtn = page.getByRole('button', { name: 'Connect' });
  await connectBtn.click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('ChatGPT is temporarily unavailable.');
  await expect(connectBtn).toBeVisible();
  broker.failLinkStart = false;

  await connectBtn.focus();
  await connectBtn.press('Enter');

  // Arrives back at D25 on step 2 (Review sharing) with focus on the consent heading.
  const consentHeading = page.getByRole('heading', { name: 'Share driving data with ChatGPT?' });
  await expect(consentHeading).toBeVisible({ timeout: 10_000 });
  await expect(consentHeading).toBeFocused();
  await expect(page).toHaveURL(/\/account\/chat-connection\?provider=chatgpt$/);
  await expect(page.getByRole('region', { name: 'ChatGPT', exact: true })).toContainText('Connected');
  await expect(page.getByRole('region', { name: 'ChatGPT', exact: true })).toContainText('Off');

  // Return to Connections: refreshes provider and focuses ChatGPT row, showing Review sharing (not Open chat).
  await page.getByRole('link', { name: 'Back to Connections' }).click();
  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('link', { name: /Open chat/ })).toHaveCount(0);
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();

  // Owner isolation: switch to driver B and verify driver B still sees Not connected.
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
  }, driverB);
  await expect(chatgptCard).toContainText('Not connected');
  await expect(chatgptCard.getByRole('link', { name: 'Connect ChatGPT' })).toBeVisible();

  // Test tampered/foreign callback, cancel, expired, ineligible, and replay recovery in D25 (with Driver B).
  const contextB = await page.context().browser()!.newContext();
  const pageB = await contextB.newPage();
  try {
    await signInFixture(pageB, 'chat-b');
    await installAnalysisAccount(pageB, { accountId: 'account-chat-b' });
    await installChatMockRoutes(pageB, broker, () => 'b');

    await pageB.goto(origin + '/account/chat-connection?provider=chatgpt&error=access_denied');
    await expect(pageB.getByRole('main').getByRole('alert')).toContainText('Connection canceled.');
    await pageB.goto(origin + '/account/chat-connection?provider=chatgpt&error=expired');
    await expect(pageB.getByRole('main').getByRole('alert')).toContainText('This connection attempt expired.');
    await pageB.goto(origin + '/account/chat-connection?provider=chatgpt&state=tampered_state&code=local_test_primary_ok');
    await expect(pageB.getByRole('main').getByRole('alert')).toContainText('Couldn’t verify this connection attempt.');

    const startedIneligible = await pageB.evaluate(async ({ api, tokenB }) => {
      const res = await fetch(api + '/connections/chat/chatgpt/link', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + tokenB },
      });
      return res.json() as Promise<{ authorizationUrl: string }>;
    }, { api, tokenB });
    const ineligibleState = new URL(startedIneligible.authorizationUrl).searchParams.get('state')!;
    await pageB.goto(origin + `/account/chat-connection?provider=chatgpt&state=${ineligibleState}&code=local_test_ineligible`);
    await expect(pageB.getByRole('main').getByRole('alert')).toContainText('This subscription isn’t eligible for RAFIQ chat.');
    await pageB.goto(origin + `/account/chat-connection?provider=chatgpt&state=${ineligibleState}&code=local_test_primary_ok`);
    await expect(pageB.getByRole('main').getByRole('alert')).toContainText('This connection attempt was already used.');
  } finally {
    await contextB.close();
  }

  // Check responsive reflow at 1440, 1024, 390, and 320 CSS px, plus 200% zoom across widths.
  await page.goto(origin + '/account/connections');
  await expect(chatgptCard).toBeVisible();
  for (const width of [1440, 1024, 390, 320]) {
    await checkViewportReflow(page, width);
  }
  for (const width of [1440, 1024, 640, 390]) {
    await checkViewportReflow(page, width, 2);
  }

  await page.goto(origin + '/account/chat-connection?provider=chatgpt');
  await expect(page.getByRole('heading', { name: 'Share driving data with ChatGPT?' })).toBeVisible();
  for (const width of [1440, 1024, 390, 320]) {
    await checkViewportReflow(page, width);
  }
  for (const width of [1440, 1024, 640, 390]) {
    await checkViewportReflow(page, width, 2);
  }
});

test('D23 gates Open chat strictly on server state, supports reduced motion, and leaves public entry independent', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signInFixture(page, 'chat-gated');
  await installAnalysisAccount(page, { accountId: 'account-chat-gated' });

  await page.route(api + '/connections/mcp', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({
      headers: corsHeaders,
      json: { endpoint: 'https://api.rafiq.example/mcp', grants: [], availableScopes: ['driving:read', 'reports:author'] },
    });
  });

  await page.route(api + '/connections/chat', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({
      headers: corsHeaders,
      json: {
        providers: [
          {
            provider: 'chatgpt',
            qualification: 'qualified',
            connection: 'connected',
            consent: 'granted',
            disclosureVersion: DISCLOSURE_VERSION,
            disclosure: DISCLOSURE_TEXT,
          },
          {
            provider: 'claude',
            qualification: 'qualified',
            connection: 'expired',
            consent: 'required',
            disclosureVersion: DISCLOSURE_VERSION,
            disclosure: DISCLOSURE_TEXT,
          },
        ],
      },
    });
  });

  await page.goto(origin + '/account/connections');
  const chatgptCard = page.locator('[data-chat-provider="chatgpt"]');
  const claudeCard = page.locator('[data-chat-provider="claude"]');
  await expect(chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' })).toBeVisible();
  await expect(claudeCard).toContainText('Connection expired');
  await expect(claudeCard.getByRole('link', { name: 'Reconnect Claude' })).toBeVisible();

  await page.goto(origin + '/account/chat-connection?provider=claude');
  await expect(page.getByRole('heading', { name: 'Reconnect your subscription' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconnect' })).toBeVisible();

  const motionState = await page.evaluate(() => ({
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    runningAnimations: document.getAnimations().filter((item) => item.playState === 'running').length,
  }));
  expect(motionState).toEqual({ reducedMotion: true, runningAnimations: 0 });

  // Public landing / sign-up remains accessible even when chat is disabled or unavailable.
  const landing = await page.goto(origin + '/');
  expect(landing?.status()).toBe(200);
});

test('D25 captures versioned first-use consent, handles decline, duplicate clicks, uncertain writes, and disclosure updates', async ({ page }) => {
  await signInFixture(page, 'consent-a');
  await installAnalysisAccount(page, { accountId: 'account-consent-a' });

  const broker: ChatMockBroker = {
    driverStates: {
      a: [
        {
          provider: 'chatgpt',
          qualification: 'qualified',
          connection: 'connected',
          consent: 'required',
          disclosureVersion: DISCLOSURE_VERSION,
          disclosure: DISCLOSURE_TEXT,
        },
        {
          provider: 'claude',
          qualification: 'notQualified',
          connection: 'unavailable',
          consent: 'required',
          disclosureVersion: null,
          disclosure: null,
        },
      ],
      b: [],
    },
    failChatReads: false,
    failNextChatRead: false,
    failLinkStart: false,
    consentDelayMs: 0,
    failNextConsentWith: null,
    failNextDisconnectWith: null,
    outageOnDisconnect: false,
    usedStates: new Set<string>(),
    pendingStates: new Map(),
    consentCalls: [],
    disconnectCalls: [],
    nextStateIndex: 0,
  };

  await page.route(api + '/connections/mcp', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({
      headers: corsHeaders,
      json: { endpoint: 'https://api.rafiq.example/mcp', grants: [], availableScopes: ['driving:read', 'reports:author'] },
    });
  });
  await installChatMockRoutes(page, broker, () => 'a');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/chat-connection?provider=chatgpt');

  // All four decision-critical sections are visible without expanding <details>.
  await expect(page.getByRole('heading', { name: 'Share driving data with ChatGPT?' })).toBeVisible();
  for (const sectionTitle of [
    'What RAFIQ sends',
    'Data RAFIQ excludes',
    'How ChatGPT handles data',
    'How to stop sharing',
  ]) {
    await expect(page.getByRole('heading', { name: sectionTitle })).toBeVisible();
  }
  await expect(page.getByText(DISCLOSURE_TEXT)).toBeVisible();

  // Optional native <details> is collapsed initially and keeps focus on its trigger when toggled.
  const policyDetails = page.locator('details', { hasText: 'More about ChatGPT’s data handling' });
  const policySummary = policyDetails.locator('summary');
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await policySummary.focus();
  await policySummary.press('Enter');
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policySummary).toBeFocused();
  await expect(page.getByRole('heading', { name: 'How to stop sharing' })).toBeVisible();
  await policySummary.press('Space');
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await expect(policySummary).toBeFocused();

  // Equal-prominence Allow sharing and Decline buttons with no preselection.
  const allowBtn = page.getByRole('button', { name: 'Allow sharing' });
  const declineBtn = page.getByRole('button', { name: 'Decline' });
  await expect(allowBtn).toBeVisible();
  await expect(declineBtn).toBeVisible();
  const allowBox = await allowBtn.boundingBox();
  const declineBox = await declineBtn.boundingBox();
  expect(allowBox).not.toBeNull();
  expect(declineBox).not.toBeNull();
  expect(Math.abs(allowBox!.height - declineBox!.height)).toBeLessThanOrEqual(2);
  await expect(allowBtn).not.toBeFocused();
  await expect(declineBtn).not.toBeFocused();

  // Decline returns to D23 with Connected and sharing off without calling putChatConsent with revoke.
  await declineBtn.click();
  await expect(page).toHaveURL(/\/account\/connections$/);
  const chatgptCard = page.locator('[data-chat-provider="chatgpt"]');
  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('link', { name: /Open chat/ })).toHaveCount(0);
  expect(broker.consentCalls).toHaveLength(0);

  // Missing disclosure text/version keeps Allow sharing unavailable.
  broker.driverStates.a[0] = {
    ...broker.driverStates.a[0],
    disclosureVersion: null,
    disclosure: null,
  };
  await chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' }).click();
  await expect(page.getByRole('button', { name: 'Allow sharing' })).toHaveAttribute('aria-disabled', 'true');
  await page.getByRole('button', { name: 'Allow sharing' }).click({ force: true });
  expect(broker.consentCalls).toHaveLength(0);

  // Restore v1 disclosure, then simulate server upgrading to v2 before the driver clicks Allow sharing.
  broker.driverStates.a[0] = {
    ...broker.driverStates.a[0],
    disclosureVersion: DISCLOSURE_VERSION,
    disclosure: DISCLOSURE_TEXT,
  };
  await page.reload();
  await expect(page.getByRole('button', { name: 'Allow sharing' })).toHaveAttribute('aria-disabled', 'false');

  broker.driverStates.a[0] = {
    ...broker.driverStates.a[0],
    disclosureVersion: 'chat-disclosure-2',
    disclosure: 'Updated v2 provider data-handling terms.',
  };
  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('disclosure changed');
  await expect(page.getByText('Updated v2 provider data-handling terms.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow sharing' })).toBeVisible();

  // Uncertain consent write whose immediate refresh fails, followed by Retry refreshing state first.
  broker.failNextConsentWith = { status: 503, code: 'provider_unavailable', commitBeforeFail: true };
  broker.failNextChatRead = true;
  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Couldn’t confirm your sharing choice.');
  const retryBtn = page.getByRole('button', { name: 'Retry' });
  await expect(retryBtn).toBeVisible();
  const callsBeforeRetry = broker.consentCalls.length;
  await retryBtn.click();
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeVisible();
  expect(broker.consentCalls.length).toBe(callsBeforeRetry);

  // Reset consent to required on v2 to verify duplicate-click guard, D25-C02 fade, and D23 refresh.
  broker.driverStates.a[0] = { ...broker.driverStates.a[0], consent: 'required' };
  await page.goto(origin + '/account/chat-connection?provider=chatgpt');
  broker.consentDelayMs = 250;
  const callsBeforeSave = broker.consentCalls.length;
  const allowV2 = page.getByRole('button', { name: 'Allow sharing' });
  await allowV2.dblclick();
  await expect(page.getByText('Saving your choice…')).toBeVisible();
  await expect(allowV2).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('button', { name: 'Decline' })).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeVisible();
  expect(broker.consentCalls.length).toBe(callsBeforeSave + 1);
  await expect(page.locator('.chat-confirm-cue.chat-confirm-animate').first()).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sharing on for ChatGPT (chat-disclosure-2).' })).toBeVisible();
  broker.consentDelayMs = 0;

  // Back to Connections refreshes authoritative state before exposing Open chat.
  await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  await expect(chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' })).toBeVisible();

  // Post-grant disclosure-version bump invalidates prior grant in D23 and requires fresh consent in D25.
  broker.driverStates.a[0] = {
    ...broker.driverStates.a[0],
    consent: 'required',
    disclosureVersion: 'chat-disclosure-3',
    disclosure: 'Updated v3 provider data-handling terms.',
  };
  await page.reload();
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' })).toHaveCount(0);
  await chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' }).click();
  await expect(page.getByText('Updated v3 provider data-handling terms.')).toBeVisible();

  // Reduced motion skips the D25-C02 check-glyph animation immediately while updating text/actions at 0 ms.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeVisible();
  const consentMotion = await page.evaluate(() => ({
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    runningAnimations: document.getAnimations().filter((item) => item.playState === 'running').length,
  }));
  expect(consentMotion).toEqual({ reducedMotion: true, runningAnimations: 0 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Check reflow at 320 CSS px and 200% zoom on D25 Review sharing with <details> expanded.
  broker.driverStates.a[0] = { ...broker.driverStates.a[0], consent: 'required' };
  await page.goto(origin + '/account/chat-connection?provider=chatgpt');
  await page.locator('details summary', { hasText: 'More about ChatGPT’s data handling' }).click();
  await checkViewportReflow(page, 320);
  await checkViewportReflow(page, 640, 2);
});

test('D23 manages revoke sharing, disconnect, outage resilience, MCP independence, keyboard dialogs, and reflow', async ({ page }) => {
  await signInFixture(page, 'revoke-a');
  const driverB = fixtureIdentity('revoke-b');
  await installAnalysisAccount(page, { accountId: 'account-revoke-a' });

  const broker: ChatMockBroker = {
    driverStates: {
      a: [
        {
          provider: 'chatgpt',
          qualification: 'qualified',
          connection: 'connected',
          consent: 'granted',
          disclosureVersion: DISCLOSURE_VERSION,
          disclosure: DISCLOSURE_TEXT,
        },
        {
          provider: 'claude',
          qualification: 'notQualified',
          connection: 'unavailable',
          consent: 'required',
          disclosureVersion: null,
          disclosure: null,
        },
      ],
      b: [
        {
          provider: 'chatgpt',
          qualification: 'qualified',
          connection: 'disconnected',
          consent: 'required',
          disclosureVersion: DISCLOSURE_VERSION,
          disclosure: DISCLOSURE_TEXT,
        },
        {
          provider: 'claude',
          qualification: 'notQualified',
          connection: 'unavailable',
          consent: 'required',
          disclosureVersion: null,
          disclosure: null,
        },
      ],
    },
    failChatReads: false,
    failNextChatRead: false,
    failLinkStart: false,
    consentDelayMs: 0,
    failNextConsentWith: null,
    failNextDisconnectWith: null,
    outageOnDisconnect: false,
    usedStates: new Set<string>(),
    pendingStates: new Map(),
    consentCalls: [],
    disconnectCalls: [],
    nextStateIndex: 0,
  };

  let mcpDeleteCalls = 0;
  await page.route(api + '/connections/mcp**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'DELETE') {
      mcpDeleteCalls += 1;
      return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
    }
    return route.fulfill({
      headers: corsHeaders,
      json: {
        endpoint: 'https://api.rafiq.example/mcp',
        availableScopes: ['driving:read', 'reports:author'],
        grants: [
          {
            grantId: '8e3a6200-4d85-4abd-a790-000000000011',
            clientId: 'https://reference-client.example/metadata.json',
            clientName: 'RAFIQ Reference Client',
            scope: 'driving:read',
            grantedAt: '2026-12-09T10:00:00Z',
          },
          {
            grantId: '8e3a6200-4d85-4abd-a790-000000000012',
            clientId: 'https://reference-client.example/metadata.json',
            clientName: 'RAFIQ Reference Client',
            scope: 'reports:author',
            grantedAt: '2026-12-09T10:01:00Z',
          },
        ],
      },
    });
  });

  await installChatMockRoutes(page, broker, (auth) => (auth === 'Bearer ' + driverB.token ? 'b' : 'a'));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/connections');

  const mcpSection = page.getByRole('region', { name: 'MCP clients' });
  const chatgptCard = page.locator('[data-chat-provider="chatgpt"]');
  const claudeCard = page.locator('[data-chat-provider="claude"]');
  await expect(mcpSection).toContainText('RAFIQ Reference Client');
  await expect(chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' })).toBeVisible();

  // Keyboard open Revoke sharing dialog: initial focus on Cancel, Escape restores opener focus.
  const revokeOpener = chatgptCard.getByRole('button', { name: 'Revoke sharing with ChatGPT' });
  await revokeOpener.focus();
  await revokeOpener.press('Enter');

  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Revoke sharing with ChatGPT?' })).toBeVisible();
  await expect(dialog).toContainText('RAFIQ stops sharing driving data and clears the open temporary chat.');
  const cancelBtn = dialog.getByRole('button', { name: 'Cancel' });
  await expect(cancelBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(revokeOpener).toBeFocused();
  expect(broker.consentCalls).toHaveLength(0);

  // Scoped failure recovery, duplicate-submit prevention, and success outcome for Revoke sharing.
  await revokeOpener.click();
  broker.failNextConsentWith = { status: 500, code: 'request_failed' };
  const confirmRevoke = dialog.getByRole('button', { name: 'Revoke sharing' });
  await confirmRevoke.click();
  await expect(dialog.getByRole('alert')).toContainText('Couldn’t revoke sharing with ChatGPT.');
  await expect(dialog).toBeVisible();

  broker.consentDelayMs = 200;
  await confirmRevoke.dblclick();
  await expect(dialog.getByText('Revoking…')).toBeVisible();
  await expect(confirmRevoke).toHaveAttribute('aria-disabled', 'true');
  await expect(dialog).toBeHidden();
  broker.consentDelayMs = 0;
  expect(broker.consentCalls.filter((c) => c.decision === 'revoke')).toHaveLength(2);

  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('Revoked');
  await expect(chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('link', { name: /Open chat/ })).toHaveCount(0);
  await expect(chatgptCard.getByRole('status')).toHaveText('Sharing revoked for ChatGPT.');
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();
  await expect(claudeCard).toContainText('Not qualified');
  await expect(mcpSection).toContainText('Active');
  expect(mcpDeleteCalls).toBe(0);

  // Disconnect dialog: initial focus on Cancel, Cancel restores opener, Confirm removes link & sharing.
  const disconnectOpener = chatgptCard.getByRole('button', { name: 'Disconnect ChatGPT' });
  await disconnectOpener.click();
  await expect(dialog.getByRole('heading', { name: 'Disconnect ChatGPT?' })).toBeVisible();
  await expect(dialog).toContainText('RAFIQ removes the saved connection, turns off sharing, and clears the open temporary chat.');
  await expect(cancelBtn).toBeFocused();
  await cancelBtn.click();
  await expect(dialog).toBeHidden();
  await expect(disconnectOpener).toBeFocused();

  await disconnectOpener.click();
  broker.consentDelayMs = 200;
  const confirmDisconnect = dialog.getByRole('button', { name: 'Disconnect' });
  await confirmDisconnect.dblclick();
  await expect(dialog.getByText('Disconnecting…')).toBeVisible();
  await expect(dialog).toBeHidden();
  broker.consentDelayMs = 0;
  expect(broker.disconnectCalls).toHaveLength(1);

  await expect(chatgptCard).toContainText('Not connected');
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(chatgptCard.getByRole('link', { name: 'Connect ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('status')).toHaveText('ChatGPT disconnected.');
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();
  await expect(mcpSection.locator('dd[data-state="ready"]')).toHaveCount(2);
  expect(mcpDeleteCalls).toBe(0);

  // Provider outage preserves Revoke sharing and Disconnect when grant/link data supports them.
  broker.driverStates.a[0] = {
    ...broker.driverStates.a[0],
    connection: 'unavailable',
    consent: 'granted',
  };
  broker.outageOnDisconnect = true;
  await page.reload();
  await expect(chatgptCard).toContainText('Unavailable');
  await expect(chatgptCard.getByRole('button', { name: 'Revoke sharing with ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('button', { name: 'Disconnect ChatGPT' })).toBeVisible();
  await chatgptCard.getByRole('button', { name: 'Disconnect ChatGPT' }).click();
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect(chatgptCard.getByRole('status')).toHaveText('ChatGPT disconnected.');
  await expect(chatgptCard.getByRole('button', { name: 'Disconnect ChatGPT' })).toHaveCount(0);

  // Two-driver isolation: Driver B remains unaffected.
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
  }, driverB);
  await expect(chatgptCard).toContainText('Not connected');

  // Check 320 CSS px reflow and 200% zoom with Revoke + Disconnect controls visible.
  broker.driverStates.a[0] = {
    ...broker.driverStates.a[0],
    connection: 'connected',
    consent: 'granted',
  };
  await page.reload();
  await expect(chatgptCard.getByRole('button', { name: 'Revoke sharing with ChatGPT' })).toBeVisible();
  await checkViewportReflow(page, 320);
  await checkViewportReflow(page, 640, 2);
});
