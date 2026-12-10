import { expect, test, type Page, type Route } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  installAnalysisAccount,
  respondToPreflight,
  signInFixture,
} from './analysis-fixture';

const SESSION_1 = '8e3a6200-4d85-4abd-a790-000000000101';
const SESSION_2 = '8e3a6200-4d85-4abd-a790-000000000102';
const INACCESSIBLE_SESSION = '8e3a6200-4d85-4abd-a790-000000000199';

type ProviderState = {
  provider: 'chatgpt' | 'claude';
  qualification: 'qualified' | 'notQualified';
  connection: 'connected' | 'disconnected' | 'expired' | 'unavailable';
  consent: 'required' | 'granted' | 'revoked';
  disclosureVersion: string | null;
  disclosure: string | null;
};

type ChatRouteState = {
  providers: ProviderState[];
  sendDelayMs: number;
  heldSendPromise: Promise<void> | null;
  releaseHeldSend: (() => void) | null;
  nextSendOutcome:
    | { kind: 'ok'; reply?: string; scope?: string[] }
    | { kind: 'error'; status: number; code: string; retryAfter?: string }
    | null;
  closeOutcome?: 'ok' | 'outage';
  sessionsItems?: Array<{
    sessionId: string;
    startedAt: string;
    endedAt: string;
    state: 'ended';
    analyticsState: 'ready';
    lastDurableObservationMs: number;
    versions: { catalog: string; model: string; policy: string };
    finalizationKind: 'normal';
  }>;
  sentRequests: Array<{ conversationId: string; message: string }>;
  closedConversations: string[];
  preferencesPutCalls: number;
  contactsPostCalls: number;
  onSend?: () => void;
};

function holdNextSend(state: ChatRouteState) {
  state.heldSendPromise = new Promise<void>((resolve) => {
    state.releaseHeldSend = resolve;
  });
}

test.beforeEach(() => {
  test.skip(!origin || !process.env.RAFIQ_LOCAL_CLERK_KEY, 'Requires the isolated local web fixture.');
});

function fulfillProblem(route: Route, status: number, code: string, title: string, extraHeaders: Record<string, string> = {}) {
  return route.fulfill({
    status,
    headers: { ...corsHeaders, ...extraHeaders },
    json: { type: `urn:rafiq:problem:${code}`, title, status, code, requestId: `req-${code}` },
  });
}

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

async function installTemporaryChatRoutes(page: Page, state: ChatRouteState) {
  await page.route(api + '/account/preferences', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'PUT') state.preferencesPutCalls += 1;
    return route.fulfill({ headers: corsHeaders, json: { cameraDeviceId: null, warningAudio: false, warningVisibility: 'default' } });
  });
  await page.route(api + '/emergency/contacts', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    if (route.request().method() === 'POST') state.contactsPostCalls += 1;
    return route.fulfill({ headers: corsHeaders, json: { contacts: [], sharePreciseLocation: false } });
  });
  await page.route(api + '/connections/mcp', (route) =>
    route.request().method() === 'OPTIONS'
      ? respondToPreflight(route)
      : route.fulfill({
          headers: corsHeaders,
          json: { endpoint: 'https://api.rafiq.example/mcp', grants: [], availableScopes: ['driving:read', 'reports:author'] },
        }),
  );
  await page.route(api + '/sessions**', (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    return route.fulfill({
      headers: corsHeaders,
      json: {
        items: state.sessionsItems ?? [
          {
            sessionId: SESSION_1,
            startedAt: '2026-11-16T09:00:00Z',
            endedAt: '2026-11-16T09:15:00Z',
            state: 'ended',
            analyticsState: 'ready',
            lastDurableObservationMs: 900000,
            versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' },
            finalizationKind: 'normal',
          },
          {
            sessionId: SESSION_2,
            startedAt: '2026-11-07T14:00:00Z',
            endedAt: '2026-11-07T14:30:00Z',
            state: 'ended',
            analyticsState: 'ready',
            lastDurableObservationMs: 1800000,
            versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' },
            finalizationKind: 'normal',
          },
        ],
        nextCursor: null,
      },
    });
  });

  await page.route(api + '/connections/chat**', async (route) => {
    if (route.request().method() === 'OPTIONS') return respondToPreflight(route);
    const reqUrl = new URL(route.request().url());

    if (reqUrl.pathname === '/api/v1/connections/chat') {
      return route.fulfill({ headers: corsHeaders, json: { providers: state.providers } });
    }

    if (reqUrl.pathname.endsWith('/messages') && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { conversationId: string; message: string };
      state.sentRequests.push(body);
      state.onSend?.();
      if (state.heldSendPromise) {
        const pending = state.heldSendPromise;
        state.heldSendPromise = null;
        await pending;
      } else if (state.sendDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.sendDelayMs));
      }
      const outcome = state.nextSendOutcome;
      state.nextSendOutcome = null;
      if (outcome?.kind === 'error') {
        const headers: Record<string, string> = outcome.retryAfter ? { 'retry-after': outcome.retryAfter } : {};
        return fulfillProblem(route, outcome.status, outcome.code, 'Chat send failed', headers);
      }
      const lower = body.message.toLowerCase();
      const defaultReply = lower.includes('report')
        ? 'In-app chat cannot start or submit reports. Use Report setup in Connections.'
        : `Turn ${state.sentRequests.length} analytical summary: 2 incidents per monitored hour (unit: incidents/hour, method: session-summary-v1).`;
      return route.fulfill({
        headers: corsHeaders,
        json: {
          conversationId: body.conversationId,
          reply: outcome?.reply ?? defaultReply,
          scope: outcome?.scope ?? [SESSION_1, SESSION_2],
          generatedAt: '2026-11-25T10:00:00Z',
        },
      });
    }

    if (reqUrl.pathname.endsWith('/link') && route.request().method() === 'POST') {
      const provider = reqUrl.pathname.split('/')[5] as 'chatgpt' | 'claude';
      const callbackUrl = `${origin}/account/chat-connection?provider=${provider}&state=reconnect-state&code=local_test_primary_ok`;
      return route.fulfill({
        headers: corsHeaders,
        json: { authorizationUrl: callbackUrl, expiresAt: '2026-12-31T00:00:00Z' },
      });
    }

    if (reqUrl.pathname.endsWith('/link/completion') && route.request().method() === 'POST') {
      const provider = reqUrl.pathname.split('/')[5] as 'chatgpt' | 'claude';
      const entry = state.providers.find((item) => item.provider === provider);
      if (entry) {
        entry.connection = 'connected';
      }
      return route.fulfill({ headers: corsHeaders, json: entry });
    }

    if (reqUrl.pathname.includes('/conversations/') && route.request().method() === 'DELETE') {
      const parts = reqUrl.pathname.split('/');
      state.closedConversations.push(parts[parts.length - 1]);
      if (state.closeOutcome === 'outage') {
        return fulfillProblem(route, 503, 'provider_unavailable', 'Outage during close');
      }
      return route.fulfill({ status: 204, headers: corsHeaders, body: '' });
    }

    return route.fallback();
  });
}

function defaultState(): ChatRouteState {
  return {
    providers: [
      {
        provider: 'chatgpt',
        qualification: 'qualified',
        connection: 'connected',
        consent: 'granted',
        disclosureVersion: 'chat-disclosure-1',
        disclosure: 'Synthetic approved disclosure.',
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
    sendDelayMs: 0,
    heldSendPromise: null,
    releaseHeldSend: null,
    nextSendOutcome: null,
    sentRequests: [],
    closedConversations: [],
    preferencesPutCalls: 0,
    contactsPostCalls: 0,
  };
}

test('D26 Temporary chat supports starters, multiline composer, multi-turn follow-ups, Sessions used, scroll preservation, and zero storage', async ({ page }) => {
  await signInFixture(page, 'chat-a');
  await installAnalysisAccount(page);
  const state = defaultState();
  await installTemporaryChatRoutes(page, state);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account/connections');

  // Open Temporary chat from D23.
  const chatgptCard = page.locator('[data-chat-provider="chatgpt"]');
  await chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' }).click();
  await expect(page).toHaveURL(/\/account\/chat\?provider=chatgpt$/);

  // Verify shell, header, pre-send notice, and side-rail Data scope at 1440 px.
  await expect(page.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('link', { name: 'Connections', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Temporary chat', level: 1 })).toBeVisible();
  await expect(page.getByText('RAFIQ clears this conversation when you close it.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Provider data handling' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close chat' })).toBeVisible();

  const scopeAside = page.getByRole('complementary', { name: 'Data scope' });
  await expect(scopeAside).toBeVisible();
  await expect(scopeAside).toContainText('Shared with ChatGPT');
  await expect(scopeAside).toContainText('Always excluded');
  await expect(scopeAside.getByRole('link', { name: 'Manage sharing' })).toBeVisible();

  // Starter examples fill and focus composer without submitting, and preserve an already-started draft.
  const composer = page.getByLabel('Your question');
  const sendBtn = page.getByRole('button', { name: 'Send' });
  await expect(sendBtn).toHaveAttribute('aria-disabled', 'true');

  const starter1 = page.getByRole('button', { name: 'What stood out in my most recent completed session?' });
  const starter2 = page.getByRole('button', { name: 'How has my recorded incident rate changed over the last 30 days?' });
  await starter1.click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('What stood out in my most recent completed session?');
  expect(state.sentRequests).toHaveLength(0);

  // Clicking second starter preserves started draft.
  await composer.fill('My custom draft');
  await starter2.click();
  await expect(composer).toHaveValue('My custom draft');
  await expect(composer).toBeFocused();

  // Multiline Enter inserts a newline without submitting; 8,000-char limit enforced.
  await composer.press('Enter');
  await composer.type('Line two');
  await expect(composer).toHaveValue('My custom draft\nLine two');
  expect(state.sentRequests).toHaveLength(0);
  await expect(composer).toHaveAttribute('maxlength', '8000');

  // Sending shows static feedback, keeps one send in flight while permitting follow-up drafting.
  holdNextSend(state);
  await sendBtn.click();
  await expect(page.getByText(/Sending…|Waiting for ChatGPT…/)).toBeVisible();
  await expect(composer).toHaveValue('');
  await composer.fill('Follow-up question while waiting');
  await expect(sendBtn).toHaveAttribute('aria-disabled', 'true');
  await sendBtn.click({ force: true });
  await expect(sendBtn).toHaveAttribute('aria-disabled', 'true');
  expect(state.sentRequests).toHaveLength(1);
  state.releaseHeldSend?.();

  const firstReply = page.getByRole('log', { name: 'Temporary conversation' }).locator('[data-chat-turn="reply"]').first();
  await expect(firstReply).toContainText('ChatGPT reply');
  await expect(firstReply).toContainText('incidents/hour');
  await expect(firstReply).toHaveClass(/chat-reply-enter/);
  expect(await firstReply.evaluate((el) => getComputedStyle(el).animationName)).toBe('chat-reply-fade');

  // Sessions used disclosure expands and links only to accessible sessions.
  const sessionsDisclosure = firstReply.locator('details.chat-sessions-used');
  await sessionsDisclosure.locator('summary').click();
  await expect(sessionsDisclosure.getByRole('link')).toHaveCount(2);
  await expect(sessionsDisclosure.getByRole('link').first()).toHaveAttribute(
    'href',
    `/account/detail?session=${SESSION_1}`,
  );

  // Empty & inaccessible scope reporting (using the follow-up drafted while waiting).
  state.nextSendOutcome = { kind: 'ok', reply: 'Empty scope check.', scope: [] };
  await expect(sendBtn).toHaveAttribute('aria-disabled', 'false');
  await sendBtn.click();
  const secondReply = page.locator('[data-chat-turn="reply"]').nth(1);
  await expect(secondReply).toContainText('Empty scope check.');
  await expect(secondReply).toHaveClass(/chat-reply-enter/);
  await expect(firstReply).not.toHaveClass(/chat-reply-enter/);
  await secondReply.locator('details.chat-sessions-used summary').click();
  await expect(secondReply).toContainText('No eligible completed sessions were included for this reply.');

  state.nextSendOutcome = { kind: 'ok', reply: 'Unavailable session check.', scope: [INACCESSIBLE_SESSION] };
  await composer.fill('Check unavailable scope');
  await sendBtn.click();
  const thirdReply = page.locator('[data-chat-turn="reply"]').nth(2);
  await expect(thirdReply).toContainText('Unavailable session check.');
  await thirdReply.locator('details.chat-sessions-used summary').click();
  await expect(thirdReply).toContainText('details unavailable');
  await expect(thirdReply.locator('details.chat-sessions-used a')).toHaveCount(0);

  // Add enough turns to overflow transcript, scroll up, send another turn, and verify Jump to latest.
  for (let i = 0; i < 4; i += 1) {
    state.nextSendOutcome = {
      kind: 'ok',
      reply: `Long analytical paragraph ${i} `.repeat(14),
      scope: [SESSION_1],
    };
    await composer.fill(`Question ${i + 4}`);
    await sendBtn.click();
    await expect(page.locator('[data-chat-turn="reply"]').nth(3 + i)).toBeVisible();
  }

  const transcript = page.getByRole('log', { name: 'Temporary conversation' });
  await transcript.evaluate((el) => {
    el.scrollTop = 0;
  });
  await transcript.dispatchEvent('scroll');
  const savedScrollTop = await transcript.evaluate((el) => el.scrollTop);
  expect(savedScrollTop).toBe(0);

  await composer.fill('Scroll preservation turn');
  await sendBtn.click();
  await expect(page.locator('[data-chat-turn="reply"]').last()).toBeVisible();
  const afterScrollTop = await transcript.evaluate((el) => el.scrollTop);
  expect(afterScrollTop).toBe(0);

  const jumpBtn = page.getByRole('button', { name: 'Jump to latest' });
  await expect(jumpBtn).toBeVisible();
  await jumpBtn.click();
  await expect(jumpBtn).toBeHidden();
  expect(await transcript.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  // Verify exact ChatSend JSON keys and zero writes to browser storage/caches.
  expect(Object.keys(state.sentRequests[0]).sort()).toEqual(['conversationId', 'message']);
  const stored = await page.evaluate(async () => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
    databases: typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [],
    caches: typeof caches !== 'undefined' ? await caches.keys() : [],
  }));
  expect(JSON.stringify(stored)).not.toContain('My custom draft');
  expect(JSON.stringify(stored)).not.toContain('analytical summary');
  expect(JSON.stringify(stored)).not.toContain('Scroll preservation turn');
  expect(stored.caches).toEqual([]);

  // Verify responsive inline scope disclosure at 1024 px, 390 px, 320 px, and 200% zoom.
  await checkViewportReflow(page, 1024);
  const inlineScope = page.locator('details.chat-scope-disclosure');
  await expect(inlineScope).toBeVisible();
  await expect(inlineScope).toContainText('Data sharing is on.');
  await checkViewportReflow(page, 390);
  await checkViewportReflow(page, 320);
  await checkViewportReflow(page, 640, 2);

  // Close chat immediately clears conversation, calls DELETE, and focuses ChatGPT row in Connections.
  await page.getByRole('button', { name: 'Close chat' }).click();
  await expect(page).toHaveURL(/\/account\/connections$/);
  expect(state.closedConversations).toHaveLength(1);
  await expect(page.locator('[data-chat-provider="chatgpt"] h3')).toBeFocused();
  expect(state.preferencesPutCalls).toBe(0);
  expect(state.contactsPostCalls).toBe(0);
});

test('D26 handles retryable failures, ambiguous timeouts, allowance limits, expired links, report boundary, and mid-flight revocation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signInFixture(page, 'chat-b');
  await installAnalysisAccount(page);
  const state = defaultState();
  await installTemporaryChatRoutes(page, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + '/account/chat?provider=chatgpt');

  const composer = page.getByLabel('Your question');
  const sendBtn = page.getByRole('button', { name: 'Send' });

  // Retryable failure preserves the question once and recovers on Retry.
  state.nextSendOutcome = { kind: 'error', status: 502, code: 'dependency_error' };
  await composer.fill('Retryable turn question');
  await sendBtn.click();
  await expect(page.getByText('The provider didn’t receive this question.')).toBeVisible();
  const retryBtn = page.getByRole('button', { name: 'Retry' });
  await expect(retryBtn).toBeVisible();
  await retryBtn.click();
  await expect(page.locator('[data-chat-turn="user"]')).toHaveCount(1);
  await expect(page.locator('[data-chat-turn="reply"]').first()).toBeVisible();

  // Reduced motion disables opacity entrance animation on reply.
  const animName = await page.locator('[data-chat-turn="reply"]').first().evaluate(
    (el) => getComputedStyle(el).animationName,
  );
  expect(animName).toBe('none');

  // Ambiguous timeout does not auto-resend.
  state.nextSendOutcome = { kind: 'error', status: 504, code: 'dependency_timeout' };
  await composer.fill('Ambiguous timeout turn');
  await sendBtn.click();
  await expect(page.getByText('We couldn’t confirm the result. ChatGPT may have received your question.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);

  // Report authoring request shows Report setup boundary without mutating anything.
  await composer.fill('Can you write a driving report for me?');
  await sendBtn.click();
  await expect(page.locator('.chat-report-boundary')).toContainText('In-app chat can’t start or submit reports.');
  await expect(page.locator('.chat-report-boundary').getByRole('link', { name: 'Report setup' })).toHaveAttribute(
    'href',
    '/account/connections',
  );

  // Mid-flight revocation via cross-tab broadcast suppresses late reply and clears transcript + draft.
  holdNextSend(state);
  await composer.fill('Message sent right before revoke');
  await sendBtn.click();
  await expect(page.getByText(/Sending…|Waiting for ChatGPT…/)).toBeVisible();
  await composer.fill('Unsent draft while waiting');
  await page.evaluate(() => {
    const ch = new BroadcastChannel('rafiq-chat-lifecycle');
    ch.postMessage({ type: 'revoked', provider: 'chatgpt' });
    ch.close();
  });
  await expect(page.getByRole('heading', { name: 'Sharing turned off' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await expect(composer).toHaveCount(0);
  state.releaseHeldSend?.();
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'Sharing turned off' })).toBeVisible();

  // Expired connection state offers Reconnect to D25.
  state.providers[0] = { ...state.providers[0], connection: 'expired', consent: 'granted' };
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await expect(page.getByRole('heading', { name: 'Your connection has expired' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Reconnect' })).toHaveAttribute(
    'href',
    '/account/chat-connection?provider=chatgpt',
  );

  // Allowance exhausted with Retry-After header.
  state.providers[0] = { ...state.providers[0], connection: 'connected', consent: 'granted' };
  state.nextSendOutcome = { kind: 'error', status: 429, code: 'provider_allowance_exhausted', retryAfter: '120' };
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await page.getByLabel('Your question').fill('Quota check');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('heading', { name: 'Chat allowance reached' })).toBeVisible();
  await expect(page.getByText(/Available again/)).toBeVisible();

  // Unqualified provider cannot open chat.
  await page.goto(origin + '/account/chat?provider=claude');
  await expect(page.getByRole('heading', { name: 'Claude is not yet available in RAFIQ' })).toBeVisible();

  // Sign-out clears active conversation and suppresses late replies.
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await page.getByLabel('Your question').fill('Question before sign-out');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('[data-chat-turn="reply"]').first()).toBeVisible();
  holdNextSend(state);
  await page.getByLabel('Your question').fill('Question during sign-out');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByLabel('Your question').fill('Unsent draft before sign-out');
  await page.evaluate(() => {
    const channel = new BroadcastChannel('rafiq-private-access');
    channel.postMessage({ type: 'signedOut', sessionId: 'sess_chat-b' });
    channel.close();
  });
  await expect(page.getByRole('heading', { name: 'Sign in to continue' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await expect(page.getByLabel('Your question')).toHaveCount(0);
  state.releaseHeldSend?.();
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'Sign in to continue' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  expect(state.preferencesPutCalls).toBe(0);
  expect(state.contactsPostCalls).toBe(0);
});

test('D26 classifies provider unavailable, single-flight Retry, allowance hints, provider switch, and expired Reconnect into fresh chat', async ({ page }) => {
  await signInFixture(page, 'chat-c');
  await installAnalysisAccount(page);
  const state = defaultState();
  state.providers[1] = {
    provider: 'claude',
    qualification: 'qualified',
    connection: 'connected',
    consent: 'granted',
    disclosureVersion: 'chat-disclosure-1',
    disclosure: 'Synthetic Claude disclosure.',
  };
  await installTemporaryChatRoutes(page, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + '/account/chat?provider=chatgpt');

  const composer = page.getByLabel('Your question');
  const sendBtn = page.getByRole('button', { name: 'Send' });

  // Provider temporarily unavailable keeps the question once and enforces one active attempt on Retry.
  state.nextSendOutcome = { kind: 'error', status: 503, code: 'provider_unavailable' };
  await composer.fill('Unavailable retry check');
  await sendBtn.click();
  await expect(page.getByText('ChatGPT is temporarily unavailable.')).toBeVisible();
  const retryBtn = page.getByRole('button', { name: 'Retry' });
  holdNextSend(state);
  await retryBtn.dblclick();
  await expect(page.getByText(/Sending…|Waiting for ChatGPT…/)).toBeVisible();
  await expect(sendBtn).toHaveAttribute('aria-disabled', 'true');
  expect(state.sentRequests).toHaveLength(2);
  state.releaseHeldSend?.();
  await expect(page.locator('[data-chat-turn="user"]')).toHaveCount(1);
  await expect(page.locator('[data-chat-turn="reply"]').first()).toBeVisible();

  // Allowance exhausted without Retry-After omits reset time and allows switching provider via Connections.
  state.nextSendOutcome = { kind: 'error', status: 429, code: 'provider_allowance_exhausted' };
  await composer.fill('Quota without reset time');
  await sendBtn.click();
  await expect(page.getByRole('heading', { name: 'Chat allowance reached' })).toBeVisible();
  await expect(page.getByText(/Available again/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check availability' })).not.toHaveAttribute('aria-disabled', 'true');
  await page.locator('.chat-gate-panel').getByRole('link', { name: 'Back to Connections' }).click();
  await expect(page).toHaveURL(/\/account\/connections$/);
  await page.locator('[data-chat-provider="claude"]').getByRole('link', { name: 'Open chat with Claude' }).click();
  await expect(page).toHaveURL(/\/account\/chat\?provider=claude$/);
  await page.getByLabel('Your question').fill('Switch provider works');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('[data-chat-turn="reply"]').first()).toContainText('Claude reply');

  // Allowance exhausted with Retry-After honors retry hint by disabling Check availability until window passes.
  await page.goto(origin + '/account/chat?provider=chatgpt');
  state.nextSendOutcome = { kind: 'error', status: 429, code: 'provider_allowance_exhausted', retryAfter: '2' };
  await page.getByLabel('Your question').fill('Quota with retry hint');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('heading', { name: 'Chat allowance reached' })).toBeVisible();
  await expect(page.getByText(/Available again/)).toBeVisible();
  const checkBtn = page.getByRole('button', { name: 'Check availability' });
  await expect(checkBtn).toHaveAttribute('aria-disabled', 'true');
  await expect(checkBtn).not.toHaveAttribute('aria-disabled', 'true', { timeout: 4000 });
  await checkBtn.click();
  await expect(page.getByLabel('Your question')).toBeVisible();

  // Expired connection mid-turn disables send, reconnects via D25, and opens a fresh conversation requiring explicit send.
  state.nextSendOutcome = { kind: 'error', status: 409, code: 'provider_connection_expired' };
  state.providers[0] = { ...state.providers[0], connection: 'expired', consent: 'granted' };
  await page.getByLabel('Your question').fill('Message on expired link');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('heading', { name: 'Your connection has expired' })).toBeVisible();
  await expect(page.getByLabel('Your question')).toHaveCount(0);
  await page.getByRole('link', { name: 'Reconnect' }).click();
  await expect(page).toHaveURL(/\/account\/chat-connection\?provider=chatgpt$/);
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeVisible();
  await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  await page.locator('[data-chat-provider="chatgpt"]').getByRole('link', { name: 'Open chat with ChatGPT' }).click();
  await expect(page.getByRole('heading', { name: 'Ask about your sessions' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await expect(page.getByLabel('Your question')).toHaveValue('');
});

test('D26 mid-flight close during outage, disconnect, account switch, suspension, deletion, and source deletion', async ({ page }) => {
  await signInFixture(page, 'chat-d');
  await installAnalysisAccount(page);
  const state = defaultState();
  await installTemporaryChatRoutes(page, state);

  await page.setViewportSize({ width: 1280, height: 800 });

  // 1. Close chat while send is in flight and DELETE fails with 503 outage.
  await page.goto(origin + '/account/chat?provider=chatgpt');
  state.closeOutcome = 'outage';
  holdNextSend(state);
  await page.getByLabel('Your question').fill('In-flight during outage close');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByLabel('Your question').fill('Unsent draft during outage');
  await page.getByRole('button', { name: 'Close chat' }).click();
  await expect(page).toHaveURL(/\/account\/connections$/);
  await expect(page.locator('[data-chat-provider="chatgpt"] h3')).toBeFocused();
  state.releaseHeldSend?.();
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/account\/connections$/);
  state.closeOutcome = 'ok';

  // 2. Disconnect mid-flight clears transcript, draft, and suppresses late reply.
  await page.goto(origin + '/account/chat?provider=chatgpt');
  holdNextSend(state);
  await page.getByLabel('Your question').fill('Question before disconnect');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByLabel('Your question').fill('Unsent draft before disconnect');
  await page.evaluate(() => {
    const ch = new BroadcastChannel('rafiq-chat-lifecycle');
    ch.postMessage({ type: 'disconnected', provider: 'chatgpt' });
    ch.close();
  });
  await expect(page.getByRole('heading', { name: 'ChatGPT disconnected' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await expect(page.getByLabel('Your question')).toHaveCount(0);
  state.releaseHeldSend?.();
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'ChatGPT disconnected' })).toBeVisible();

  // 3. Account switch mid-flight clears Driver A state, suppresses Driver A reply, and isolates Driver B.
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await page.getByLabel('Your question').fill('Driver A initial question');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('[data-chat-turn="reply"]').first()).toBeVisible();

  holdNextSend(state);
  await page.getByLabel('Your question').fill('Driver A held turn');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByLabel('Your question').fill('Driver A private draft');
  const nextIdentity = fixtureIdentity('chat-d-switched');
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
  }, nextIdentity);
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  state.releaseHeldSend?.();
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'Ask about your sessions' })).toBeVisible();
  await expect(page.getByLabel('Your question')).toHaveValue('');
  const switchedStored = await page.evaluate(async () => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  expect(JSON.stringify(switchedStored)).not.toContain('Driver A');

  // 4. Admin suspension mid-flight (403 account_restricted) clears chat immediately.
  holdNextSend(state);
  state.nextSendOutcome = { kind: 'error', status: 403, code: 'account_restricted' };
  await page.getByLabel('Your question').fill('Question right before suspension');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByLabel('Your question').fill('Draft right before suspension');
  state.releaseHeldSend?.();
  await expect(page.getByRole('heading', { name: 'Account restricted' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await expect(page.getByLabel('Your question')).toHaveCount(0);

  // 5. Account deletion mid-flight clears chat immediately and suppresses late reply.
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
  }, fixtureIdentity('chat-e'));
  await expect(page.getByRole('heading', { name: 'Ask about your sessions' })).toBeVisible();
  holdNextSend(state);
  await page.getByLabel('Your question').fill('Question before account delete');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByLabel('Your question').fill('Draft before account delete');
  await page.evaluate(() => {
    const ch = new BroadcastChannel('rafiq-private-access');
    ch.postMessage({ type: 'accountDeleted', userId: 'user_chat-e', accountId: 'synthetic-analysis-account' });
    ch.close();
  });
  await expect(page.getByRole('heading', { name: 'Account access removed' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  state.releaseHeldSend?.();
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'Account access removed' })).toBeVisible();
});

test('D26 mid-flight source session deletion removes clickable Sessions used links and recovers with remaining scope', async ({ page }) => {
  await signInFixture(page, 'chat-f');
  await installAnalysisAccount(page);
  const state = defaultState();
  await installTemporaryChatRoutes(page, state);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await page.getByLabel('Your question').fill('Turn with Session 1');
  await page.getByRole('button', { name: 'Send' }).click();
  const firstReply = page.locator('[data-chat-turn="reply"]').first();
  await firstReply.locator('details.chat-sessions-used summary').click();
  await expect(firstReply.locator('details.chat-sessions-used a')).toHaveCount(2);

  holdNextSend(state);
  state.nextSendOutcome = { kind: 'error', status: 404, code: 'resource_unavailable' };
  await page.getByLabel('Your question').fill('Turn during session deletion');
  await page.getByRole('button', { name: 'Send' }).click();
  state.sessionsItems = [
    {
      sessionId: SESSION_2,
      startedAt: '2026-11-07T14:00:00Z',
      endedAt: '2026-11-07T14:30:00Z',
      state: 'ended',
      analyticsState: 'ready',
      lastDurableObservationMs: 1800000,
      versions: { catalog: 'fixture-catalog-1', model: 'fixture-model-1', policy: 'fixture-policy-1' },
      finalizationKind: 'normal',
    },
  ];
  await page.evaluate((sid) => {
    const ch = new BroadcastChannel('rafiq-private-access');
    ch.postMessage({ type: 'sessionDeleted', accountId: 'synthetic-analysis-account', resourceId: sid });
    ch.close();
  }, SESSION_1);
  // Clickable link for deleted SESSION_1 is removed immediately.
  await expect(firstReply.locator('details.chat-sessions-used a')).toHaveCount(1);
  await expect(firstReply.locator('details.chat-sessions-used')).toContainText('details unavailable');

  state.releaseHeldSend?.();
  await expect(page.getByText('A session in your scope is no longer available.')).toBeVisible();
  state.nextSendOutcome = { kind: 'ok', reply: 'Recovered with remaining session.', scope: [SESSION_2] };
  await page.getByRole('button', { name: 'Retry' }).click();
  const secondReply = page.locator('[data-chat-turn="reply"]').nth(1);
  await expect(secondReply).toContainText('Recovered with remaining session.');
  await secondReply.locator('details.chat-sessions-used summary').click();
  await expect(secondReply.locator('details.chat-sessions-used a')).toHaveCount(1);
  await expect(secondReply.locator('details.chat-sessions-used a')).toHaveAttribute('href', `/account/detail?session=${SESSION_2}`);

  // If SESSION_2 later expires without a broadcast event, the next turn refreshes eligible sessions and drops its link.
  state.sessionsItems = [];
  state.nextSendOutcome = { kind: 'ok', reply: 'Session 2 expired before this turn.', scope: [] };
  await page.getByLabel('Your question').fill('Follow up after expiry');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('[data-chat-turn="reply"]').nth(2)).toContainText('Session 2 expired before this turn.');
  await expect(secondReply.locator('details.chat-sessions-used a')).toHaveCount(0);
  await expect(secondReply.locator('details.chat-sessions-used')).toContainText('details unavailable');
});
