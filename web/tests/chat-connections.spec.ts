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
  failLinkStart: boolean;
  usedStates: Set<string>;
  pendingStates: Map<string, { driver: 'a' | 'b'; provider: string }>;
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
      if (broker.failChatReads) {
        return route.fulfill({
          status: 503,
          headers: corsHeaders,
          json: {
            type: 'urn:rafiq:problem:provider_unavailable',
            title: 'Chat providers unavailable',
            status: 503,
            code: 'provider_unavailable',
            requestId: 'req-chat-err',
          },
        });
      }
      return route.fulfill({ headers: corsHeaders, json: { providers: broker.driverStates[driver] } });
    }

    const provider = reqUrl.pathname.split('/')[5];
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
    failLinkStart: false,
    usedStates: new Set<string>(),
    pendingStates: new Map<string, { driver: 'a' | 'b'; provider: string }>(),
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
