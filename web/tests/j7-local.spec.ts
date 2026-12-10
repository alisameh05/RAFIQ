import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  signInFixture,
} from './analysis-fixture';

const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;

type J7Fixture = {
  j7A: {
    ownerId: string;
    subject: string;
    session1: string;
    session2: string;
    sessionDelete: string;
    sessionExpire: string;
  };
  j7B: {
    ownerId: string;
    subject: string;
    sessionB: string;
  };
  j7Signup: {
    subject: string;
  };
};

type AuditResponse = {
  outboundPayloads: Array<{
    provider: string;
    historyLength: number;
    drivingContext: {
      allowlistVersion?: string;
      sessions?: Array<{
        sessionId: string;
        startedAt: string;
        endedAt: string;
        durationMs: number;
        coverage: number | null;
        incidentCount: number | null;
        behaviorCounts: Array<Record<string, unknown>>;
        validatedMetrics: Array<{ code: string; value: number; unit: string; method: string }>;
        events: Array<{ eventId: string; class: string; relativeStartMs: number; durationMs: number; severity: string }>;
        limitations: string[];
      }>;
    };
  }>;
  disconnectCalls: string[];
  sensitiveLogHits: string[];
  chatConnectionColumns: string[];
  chatConnectionRows: Array<{
    provider: string;
    connection_status: string;
    consent_decision: string;
    accepted_disclosure_version: string | null;
    has_credentials: boolean;
  }>;
};

async function checkViewportReflow(page: Page, width: number, zoom = 1) {
  await page.setViewportSize({ width, height: 800 });
  if (zoom !== 1) {
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, zoom);
  }
  try {
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    await page.getByRole('heading', { level: 1 }).focus();
    await page.keyboard.press('Tab');
    const focusStyle = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      const style = el ? getComputedStyle(el) : null;
      return {
        matches: Boolean(el?.matches(':focus-visible')),
        outlineStyle: style?.outlineStyle ?? 'none',
        outlineWidth: style?.outlineWidth ?? '0px',
      };
    });
    expect(focusStyle.matches).toBe(true);
    expect(focusStyle.outlineStyle).not.toBe('none');
    expect(focusStyle.outlineWidth).not.toBe('0px');
    await expect(page.locator(':focus-visible')).toBeInViewport();
  } finally {
    if (zoom !== 1) {
      await page.evaluate(() => {
        document.documentElement.style.zoom = '';
      });
    }
  }
}

async function checkAllViewportsAndZoom(page: Page) {
  for (const width of [1440, 1024, 390, 320]) {
    await checkViewportReflow(page, width);
  }
  for (const width of [1440, 1024, 640, 390]) {
    await checkViewportReflow(page, width, 2);
  }
}

async function startHeldSend(page: Page, request: APIRequestContext, prompt: string, draft: string) {
  await request.put(durableApi + '/fixture/j7/adapter', { data: { holdNextSend: true } });
  const composer = page.getByLabel('Your question');
  await composer.fill(prompt);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect.poll(async () => {
    const resp = await request.get(durableApi + '/fixture/j7/send-held');
    const body = await resp.json() as { held: boolean };
    return body.held;
  }).toBe(true);
  await composer.fill(draft);
}

async function tabUntilFocused(page: Page, selector: string, maxTabs = 40) {
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Tab');
    const matched = await page.locator(selector).evaluate((el) => el === document.activeElement).catch(() => false);
    if (matched) return;
  }
  throw new Error(`Did not reach focus target ${selector} within ${maxTabs} Tab presses.`);
}

async function connectDurable(page: Page, initialDriver: string) {
  let driver = initialDriver;
  await signInFixture(page, initialDriver);
  const headers = {
    ...corsHeaders,
    'access-control-allow-headers': 'authorization, content-type, idempotency-key',
    'access-control-expose-headers': 'retry-after, x-request-id',
  };
  await page.route('https://entry.example/**', (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({
      status: 302,
      headers: { location: origin! + url.pathname + url.search },
    });
  });
  await page.route(api + '/**', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const { pathname, search } = new URL(req.url());
    const key = req.headers()['idempotency-key'];
    const requestDriver = driver;
    const response = await route.fetch({
      url: durableApi! + pathname + search,
      headers: {
        'x-rafiq-fixture-driver': requestDriver,
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
    });
    return route.fulfill({ response, headers: { ...response.headers(), ...headers } }).catch(() => {});
  });
  return {
    async switchDriver(next: string, { dispatch = false } = {}) {
      driver = next;
      const identity = fixtureIdentity(next);
      await page.context().addCookies([
        { url: origin!, name: '__session', value: identity.token },
        { url: origin!, name: '__client_uat', value: String(identity.now) },
      ]);
      if (dispatch) {
        await page.evaluate((detail) => {
          window.dispatchEvent(new CustomEvent('rafiq-fixture-switch', { detail }));
        }, identity);
      }
      return identity;
    },
  };
}

test.beforeEach(() => {
  test.skip(
    !origin || !process.env.RAFIQ_LOCAL_CLERK_KEY || !durableApi,
    'Requires the signed-in web fixture and authenticated PostgreSQL/R backend.',
  );
});

test('J7 local journey verifies unqualified baseline, signup/MCP independence, D23->D25->D26->D23, PRD 8.8 allowlist, and NFR-04 a11y', async ({ page, request }) => {
  test.setTimeout(180_000);

  const fixtureReply = await request.get(durableApi + '/fixture/j7');
  expect(fixtureReply.status()).toBe(200);
  const j7 = await fixtureReply.json() as J7Fixture;

  // Reset isolated adapter to both providers notQualified / unavailable.
  expect((await request.put(durableApi + '/fixture/j7/adapter', {
    data: {
      qualifiedProviders: [],
      outageProviders: [],
      allowanceExhausted: {},
      timeoutProviders: [],
      dependencyErrorProviders: [],
      holdNextSend: false,
      expireNextSend: false,
      resetDisclosure: true,
      resetSentPayloads: true,
    },
  })).status()).toBe(204);

  // 1. Public pages remain healthy and a new driver completes onboarding while both chat providers are notQualified.
  const landingResponse = await page.goto(origin + '/');
  expect(landingResponse?.status()).toBe(200);
  const signUpResponse = await page.goto(origin + '/sign-up');
  expect(signUpResponse?.status()).toBe(200);
  const signInResponse = await page.goto(origin + '/sign-in');
  expect(signInResponse?.status()).toBe(200);

  const conn = await connectDurable(page, 'j7-signup');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/account');
  await expect(page.getByRole('heading', { name: 'Controlled-use onboarding' })).toBeVisible();
  await page.getByLabel('I accept the current controlled-use conditions.').check();
  await page.getByRole('button', { name: 'Accept and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

  await page.goto(origin + '/account/connections');
  const chatgptCard = page.locator('[data-chat-provider="chatgpt"]');
  const claudeCard = page.locator('[data-chat-provider="claude"]');
  await expect(chatgptCard).toContainText('Not qualified');
  await expect(chatgptCard).toContainText('Unavailable');
  await expect(claudeCard).toContainText('Not qualified');
  await expect(claudeCard).toContainText('Unavailable');
  await expect(page.getByRole('link', { name: /Connect ChatGPT|Open chat/ })).toHaveCount(0);

  // Switch to j7-a: active MCP read and author grants work cleanly while both chat providers are unqualified.
  await conn.switchDriver('j7-a');
  await page.reload();
  const mcpSection = page.getByRole('region', { name: 'MCP clients' });
  await expect(mcpSection).toContainText('RAFIQ Reference Client');
  await expect(mcpSection.locator('dd[data-state="ready"]')).toHaveCount(2);
  await expect(chatgptCard).toContainText('Not qualified');
  await expect(claudeCard).toContainText('Not qualified');

  // 2. Qualify ChatGPT in the isolated test adapter and traverse D23 -> D25 via keyboard only.
  expect((await request.put(durableApi + '/fixture/j7/adapter', {
    data: { qualifiedProviders: ['chatgpt'] },
  })).status()).toBe(204);
  await page.reload();
  await expect(chatgptCard).toContainText('Qualified');
  await expect(chatgptCard).toContainText('Not connected');
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(claudeCard).toContainText('Not qualified');

  await page.getByRole('heading', { level: 1 }).focus();
  await tabUntilFocused(page, '[data-chat-provider="chatgpt"] a[aria-label="Connect ChatGPT"]');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/account\/chat-connection\?provider=chatgpt$/);

  const stepsList = page.getByRole('list', { name: 'Connection steps' });
  await expect(stepsList.locator('li').first()).toHaveAttribute('aria-current', 'step');
  await expect(page.getByRole('region', { name: 'ChatGPT', exact: true })).toContainText('Available');
  await expect(page.getByRole('region', { name: 'ChatGPT', exact: true })).toContainText('Not connected');

  // Keyboard activate Connect -> real FastAPI /link -> real redirect -> real /link/completion -> focus on consent heading.
  await page.getByRole('heading', { level: 1 }).focus();
  await tabUntilFocused(page, '.chat-stage button');
  await page.keyboard.press('Enter');
  const consentHeading = page.getByRole('heading', { name: 'Share driving data with ChatGPT?' });
  await expect(consentHeading).toBeVisible({ timeout: 10_000 });
  await expect(consentHeading).toBeFocused();
  await expect(page).toHaveURL(/\/account\/chat-connection\?provider=chatgpt$/);
  await expect(page.getByRole('region', { name: 'ChatGPT', exact: true })).toContainText('Connected');
  await expect(page.getByRole('region', { name: 'ChatGPT', exact: true })).toContainText('Off');

  // Native <details> disclosure toggles via keyboard while keeping focus on <summary>.
  const policyDetails = page.locator('details.connections-disclosure');
  const policySummary = policyDetails.locator('summary');
  await expect(policyDetails).not.toHaveAttribute('open', '');
  await policySummary.focus();
  await page.keyboard.press('Enter');
  await expect(policyDetails).toHaveAttribute('open', '');
  await expect(policySummary).toBeFocused();
  await expect(policyDetails).toContainText('chat-disclosure-1');

  // Decline preserves connection with sharing off and returns focus to the provider row.
  await tabUntilFocused(page, 'button:has-text("Decline")');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/account\/connections$/);
  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('Off · review required');
  await expect(chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('link', { name: /Open chat/ })).toHaveCount(0);
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();

  // Reopen Review sharing, bump disclosure version server-side, verify 409 disclosure_version_changed recovery, then grant.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(consentHeading).toBeVisible();
  expect((await request.put(durableApi + '/fixture/j7/adapter', {
    data: {
      disclosureVersion: 'chat-disclosure-2',
      disclosure: 'Updated v2 J7 disclosure terms for local verification.',
    },
  })).status()).toBe(204);
  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('disclosure changed');
  await expect(page.getByText('Updated v2 J7 disclosure terms for local verification.')).toBeVisible();

  // NFR-04 reflow at 1440, 1024, 390, 320 CSS px and 200% zoom on D25 Review sharing with <details> open.
  await page.locator('details.connections-disclosure summary').focus();
  await page.keyboard.press('Enter');
  await checkAllViewportsAndZoom(page);

  // Test D25-C02 reduced motion skips animation immediately.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Allow sharing' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sharing on for ChatGPT (chat-disclosure-2).' })).toBeVisible();
  const d25Motion = await page.evaluate(() => {
    const cue = document.querySelector('.chat-confirm-cue.chat-confirm-animate');
    return {
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      animationName: cue ? getComputedStyle(cue).animationName : 'missing',
      runningAnimations: document.getAnimations().filter((item) => item.playState === 'running').length,
    };
  });
  expect(d25Motion).toEqual({ reducedMotion: true, animationName: 'none', runningAnimations: 0 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Return to Connections -> check D23 Setup disclosure + reflow at all widths/zoom -> keyboard open Temporary chat (D26).
  await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).focus();
  await page.keyboard.press('Enter');
  await expect(chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' })).toBeVisible();
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();
  const mcpSetupSummary = mcpSection.locator('details.connections-disclosure summary');
  await mcpSetupSummary.focus();
  await page.keyboard.press('Enter');
  await expect(mcpSetupSummary).toBeFocused();
  await expect(mcpSection.locator('details.connections-disclosure')).toHaveAttribute('open', '');
  await checkAllViewportsAndZoom(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await chatgptCard.getByRole('heading', { name: 'ChatGPT' }).focus();
  await tabUntilFocused(page, '[data-chat-provider="chatgpt"] a[aria-label="Open chat with ChatGPT"]');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/account\/chat\?provider=chatgpt$/);

  // 3. D26 Temporary chat: keyboard starter -> Send -> D26-C03 -> reduced motion follow-up -> Sessions used -> report boundary.
  await expect(page.getByRole('heading', { name: 'Temporary chat', level: 1 })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Data scope' })).toBeVisible();
  const composer = page.getByLabel('Your question');
  const sendBtn = page.getByRole('button', { name: 'Send' });

  await page.getByRole('button', { name: 'What stood out in my most recent completed session?' }).focus();
  await page.keyboard.press('Enter');
  await expect(composer).toBeFocused();
  await tabUntilFocused(page, '.chat-composer-footer button:has-text("Send")');
  await page.keyboard.press('Enter');

  const firstReply = page.getByRole('log', { name: 'Temporary conversation' }).locator('[data-chat-turn="reply"]').first();
  await expect(firstReply).toContainText('incidents/hour', { timeout: 15_000 });
  await expect(firstReply).toContainText('session-summary-v1');
  await expect(firstReply).toHaveClass(/chat-reply-enter/);
  expect(await firstReply.evaluate((el) => getComputedStyle(el).animationName)).toBe('chat-reply-fade');
  await expect(page.locator('p.sr-only[role="status"]')).toContainText('ChatGPT reply:');

  // Toggle Sessions used via keyboard and verify only j7-a's durable sessions appear.
  const sessionsSummary = firstReply.locator('details.chat-sessions-used summary');
  await sessionsSummary.focus();
  await page.keyboard.press('Enter');
  await expect(sessionsSummary).toBeFocused();
  const sessionLinks = firstReply.locator('details.chat-sessions-used a');
  await expect(sessionLinks).toHaveCount(4);
  const hrefs = await sessionLinks.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href')));
  expect(hrefs).toContain(`/account/detail?session=${j7.j7A.session1}`);
  expect(hrefs).toContain(`/account/detail?session=${j7.j7A.session2}`);
  expect(hrefs.join(' ')).not.toContain(j7.j7B.sessionB);

  // Follow-up under reduced motion skips D26-C03 animation immediately.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await composer.fill('How has my recorded incident rate changed over the last 30 days?');
  await sendBtn.click();
  const secondReply = page.locator('[data-chat-turn="reply"]').nth(1);
  await expect(secondReply).toContainText('Following up on your earlier question', { timeout: 15_000 });
  expect(await secondReply.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Report request displays read-only Report setup boundary without modifying data.
  await composer.fill('Can you write a driving report for me?');
  await sendBtn.click();
  const thirdReply = page.locator('[data-chat-turn="reply"]').nth(2);
  await expect(thirdReply.locator('.chat-report-boundary')).toContainText('In-app chat can’t start or submit reports.');

  // Verify NFR-04 reflow and 200% zoom across D26 with inline Data scope expanded via keyboard.
  await page.setViewportSize({ width: 1024, height: 800 });
  const inlineScope = page.locator('details.chat-scope-disclosure');
  await expect(inlineScope).toBeVisible();
  await inlineScope.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(inlineScope.locator('summary')).toBeFocused();
  await checkAllViewportsAndZoom(page);

  // Verify PRD §8.8 outbound payload allowlist against live FastAPI M08 context assembly.
  const auditReply = await request.post(durableApi + '/fixture/j7/audit', {
    data: {
      forbidden: [
        'EXCLUDED_RAW_SERIES_J7',
        'j7-private-contact@example.net',
        'Synthetic J7 Driver',
        j7.j7B.sessionB,
      ],
    },
  });
  expect(auditReply.status()).toBe(200);
  const audit = await auditReply.json() as AuditResponse;
  expect(audit.sensitiveLogHits).toEqual([]);
  expect(audit.outboundPayloads.length).toBeGreaterThanOrEqual(2);
  for (const entry of audit.outboundPayloads) {
    expect(entry.drivingContext.allowlistVersion).toBe('prd-8.8-v1');
    const serialized = JSON.stringify(entry.drivingContext);
    expect(serialized).not.toContain('EXCLUDED_RAW_SERIES_J7');
    expect(serialized).not.toContain('j7-private-contact@example.net');
    expect(serialized).not.toContain('Synthetic J7 Driver');
    expect(serialized).not.toContain(j7.j7B.sessionB);
    expect(serialized).not.toContain('video/webm');
    const sessionIds = (entry.drivingContext.sessions ?? []).map((s) => s.sessionId);
    expect(sessionIds).toContain(j7.j7A.session1);
    expect(sessionIds).toContain(j7.j7A.session2);
    const s1Ctx = (entry.drivingContext.sessions ?? []).find((s) => s.sessionId === j7.j7A.session1)!;
    expect(s1Ctx.validatedMetrics.some((m) => m.code === 'incidentsPerHour' && m.unit === 'incidents/hour')).toBe(true);
    expect(s1Ctx.events.length).toBeGreaterThanOrEqual(1);
  }

  // Close chat via keyboard returns to D23 and focuses ChatGPT row.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Close chat' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/account\/connections$/);
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();

  // 4. D23 Revoke & Disconnect alertdialogs + bidirectional MCP independence.
  const revokeBtn = chatgptCard.getByRole('button', { name: 'Revoke sharing with ChatGPT' });
  await revokeBtn.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const cancelBtn = dialog.getByRole('button', { name: 'Cancel' });
  await expect(cancelBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(revokeBtn).toBeFocused();

  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Revoke sharing' }).click();
  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('Revoked');
  await expect(chatgptCard.getByRole('status')).toHaveText('Sharing revoked for ChatGPT.');
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();
  await expect(mcpSection.locator('dd[data-state="ready"]')).toHaveCount(2);

  // Re-consent, then Disconnect (Cancel focus + restoration first, then confirm).
  await chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' }).click();
  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  const disconnectBtn = chatgptCard.getByRole('button', { name: 'Disconnect ChatGPT' });
  await disconnectBtn.focus();
  await page.keyboard.press('Enter');
  await expect(cancelBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(disconnectBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Disconnect' }).focus();
  await page.keyboard.press('Enter');
  await expect(chatgptCard).toContainText('Not connected');
  await expect(chatgptCard.getByRole('status')).toHaveText('ChatGPT disconnected.');
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();
  await expect(mcpSection.locator('dd[data-state="ready"]')).toHaveCount(2);

  // Reconnect & re-consent ChatGPT, then revoke one MCP grant and confirm ChatGPT remains Connected + On.
  await chatgptCard.getByRole('link', { name: 'Connect ChatGPT' }).click();
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(consentHeading).toBeVisible();
  await page.getByRole('button', { name: 'Allow sharing' }).click();
  await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  const mcpRevokeResp = await request.post(durableApi + '/fixture/j7/mcp-revoke');
  expect(mcpRevokeResp.status()).toBe(200);
  await page.reload();
  await expect(mcpSection.locator('dd[data-state="ready"]')).toHaveCount(1);
  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('On');
});

test('J7 isolation matrix verifies failures, reconnect, mid-flight invalidation, source deletion/expiry, restore drill, and zero sensitive logs', async ({ page, request }) => {
  test.setTimeout(180_000);

  const fixtureReply = await request.get(durableApi + '/fixture/j7');
  expect(fixtureReply.status()).toBe(200);
  const j7 = await fixtureReply.json() as J7Fixture;

  expect((await request.put(durableApi + '/fixture/j7/adapter', {
    data: {
      qualifiedProviders: ['chatgpt'],
      outageProviders: [],
      allowanceExhausted: {},
      timeoutProviders: [],
      dependencyErrorProviders: [],
      holdNextSend: false,
      expireNextSend: false,
      resetDisclosure: true,
      resetSentPayloads: true,
    },
  })).status()).toBe(204);

  const conn = await connectDurable(page, 'j7-a');
  await page.setViewportSize({ width: 1280, height: 800 });

  // Ensure j7-a is connected and consented on chat-disclosure-1.
  await page.goto(origin + '/account/connections');
  const chatgptCard = page.locator('[data-chat-provider="chatgpt"]');
  await expect(chatgptCard.getByRole('link')).toHaveCount(1);
  if (await chatgptCard.getByRole('link', { name: 'Connect ChatGPT' }).count()) {
    await chatgptCard.getByRole('link', { name: 'Connect ChatGPT' }).click();
    await page.getByRole('button', { name: 'Connect' }).click();
    await page.getByRole('button', { name: 'Allow sharing' }).click();
    await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  } else if (await chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' }).count()) {
    await chatgptCard.getByRole('link', { name: 'Review sharing for ChatGPT' }).click();
    await page.getByRole('button', { name: 'Allow sharing' }).click();
    await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  }
  await expect(chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' })).toBeVisible();

  // 1. Cross-owner & wrong-session link callback rejection against live FastAPI + RLS.
  const startedLink = await request.post(durableApi + '/api/v1/connections/chat/chatgpt/link', {
    headers: { 'x-rafiq-fixture-driver': 'j7-a' },
  });
  expect(startedLink.status()).toBe(200);
  const startedState = new URL((await startedLink.json() as { authorizationUrl: string }).authorizationUrl).searchParams.get('state')!;
  expect((await request.post(durableApi + '/api/v1/connections/chat/chatgpt/link/completion', {
    headers: { 'x-rafiq-fixture-driver': 'j7-b' },
    data: { state: startedState, code: 'local_test_primary_ok' },
  })).status()).toBe(400);
  expect((await request.post(durableApi + '/api/v1/connections/chat/chatgpt/link/completion', {
    headers: { 'x-rafiq-fixture-driver': 'j7-a-reauth' },
    data: { state: startedState, code: 'local_test_primary_ok' },
  })).status()).toBe(400);

  // Changed/foreign sessionIds denied neutrally with 404.
  const badConvId = '8e3a6200-4d85-4abd-a790-000000000777';
  for (const badScope of [[j7.j7B.sessionB], [j7.j7A.session1, j7.j7B.sessionB]]) {
    const denied = await request.post(durableApi + '/api/v1/connections/chat/chatgpt/messages', {
      headers: { 'x-rafiq-fixture-driver': 'j7-a' },
      data: { conversationId: badConvId, message: 'Cross-owner scope probe', sessionIds: badScope },
    });
    expect(denied.status()).toBe(404);
  }

  // 2. Live D26 failure classification: retryable 502, ambiguous 504, allowance 429 + Retry-After, and expired reconnect.
  await page.goto(origin + '/account/chat?provider=chatgpt');
  const composer = page.getByLabel('Your question');
  const sendBtn = page.getByRole('button', { name: 'Send' });

  await request.put(durableApi + '/fixture/j7/adapter', { data: { dependencyErrorProviders: ['chatgpt'] } });
  await composer.fill('J7_SECRET_PROMPT_RETRYABLE');
  await sendBtn.click();
  await expect(page.getByText('The provider didn’t receive this question.')).toBeVisible();
  await request.put(durableApi + '/fixture/j7/adapter', { data: { dependencyErrorProviders: [] } });
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('[data-chat-turn="user"]')).toHaveCount(1);
  await expect(page.locator('[data-chat-turn="reply"]').first()).toBeVisible();

  await request.put(durableApi + '/fixture/j7/adapter', { data: { timeoutProviders: ['chatgpt'] } });
  await composer.fill('J7_SECRET_PROMPT_TIMEOUT');
  await sendBtn.click();
  await expect(page.getByText('We couldn’t confirm the result. ChatGPT may have received your question.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await request.put(durableApi + '/fixture/j7/adapter', { data: { timeoutProviders: [] } });

  await request.put(durableApi + '/fixture/j7/adapter', { data: { allowanceExhausted: { chatgpt: 2 } } });
  await composer.fill('J7_SECRET_PROMPT_QUOTA');
  await sendBtn.click();
  await expect(page.getByRole('heading', { name: 'Chat allowance reached' })).toBeVisible();
  await expect(page.getByText(/Available again/)).toBeVisible();
  const checkBtn = page.getByRole('button', { name: 'Check availability' });
  await expect(checkBtn).toHaveAttribute('aria-disabled', 'true');
  await request.put(durableApi + '/fixture/j7/adapter', { data: { allowanceExhausted: {} } });
  await expect(checkBtn).not.toHaveAttribute('aria-disabled', 'true', { timeout: 5000 });
  await checkBtn.click();
  await expect(composer).toBeVisible();

  // Expired connection -> D25 Reconnect -> fresh chat requiring explicit send.
  await request.put(durableApi + '/fixture/j7/adapter', { data: { expireNextSend: true } });
  await composer.fill('J7_SECRET_PROMPT_EXPIRED');
  await sendBtn.click();
  await expect(page.getByRole('heading', { name: 'Your connection has expired' })).toBeVisible();
  await page.getByRole('link', { name: 'Reconnect' }).click();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect(page.getByRole('heading', { name: 'Driving-data sharing is on' })).toBeFocused();
  await page.locator('.chat-stage').getByRole('link', { name: 'Back to Connections' }).click();
  await chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' }).click();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await expect(composer).toHaveValue('');

  // 3. Mid-flight invalidations with live LocalTestChatAdapter holding send in flight.
  // 3a. Close chat during provider outage.
  await startHeldSend(page, request, 'J7_SECRET_PROMPT_HELD_OUTAGE_CLOSE', 'J7_SECRET_DRAFT_OUTAGE_CLOSE');
  await request.put(durableApi + '/fixture/j7/adapter', { data: { outageProviders: ['chatgpt'] } });
  await page.getByRole('button', { name: 'Close chat' }).click();
  await expect(page).toHaveURL(/\/account\/connections$/);
  await expect(chatgptCard.getByRole('heading', { name: 'ChatGPT' })).toBeFocused();
  await request.put(durableApi + '/fixture/j7/release-send');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/account\/connections$/);
  await request.put(durableApi + '/fixture/j7/adapter', { data: { outageProviders: [] } });

  // 3b. Revoke sharing mid-flight clears transcript & draft and FastAPI pre-release recheck discards the reply.
  await page.reload();
  await chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' }).click();
  await startHeldSend(page, request, 'J7_SECRET_PROMPT_HELD_REVOKE', 'J7_SECRET_DRAFT_HELD_REVOKE');
  const midFlightRevoke = await request.put(durableApi + '/api/v1/connections/chat/chatgpt/consent', {
    headers: { 'x-rafiq-fixture-driver': 'j7-a' },
    data: { decision: 'revoke', disclosureVersion: 'chat-disclosure-1' },
  });
  expect(midFlightRevoke.status()).toBe(200);
  await page.evaluate(() => {
    const channel = new BroadcastChannel('rafiq-chat-lifecycle');
    channel.postMessage({ type: 'revoked', provider: 'chatgpt' });
    channel.close();
  });
  await expect(page.getByRole('heading', { name: 'Sharing turned off' })).toBeVisible();
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await request.put(durableApi + '/fixture/j7/release-send');
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'Sharing turned off' })).toBeVisible();
  expect((await request.put(durableApi + '/api/v1/connections/chat/chatgpt/consent', {
    headers: { 'x-rafiq-fixture-driver': 'j7-a' },
    data: { decision: 'grant', disclosureVersion: 'chat-disclosure-1' },
  })).status()).toBe(200);

  // 3c. Account switch (j7-a -> j7-b) during held send clears j7-a state immediately and suppresses late reply.
  await page.goto(origin + '/account/connections');
  await chatgptCard.getByRole('link', { name: 'Open chat with ChatGPT' }).click();
  await startHeldSend(page, request, 'J7_SECRET_PROMPT_HELD_SWITCH', 'J7_SECRET_DRAFT_HELD_SWITCH');
  await conn.switchDriver('j7-b', { dispatch: true });
  await expect(page.locator('[data-chat-turn]')).toHaveCount(0);
  await request.put(durableApi + '/fixture/j7/release-send');
  await page.waitForTimeout(100);
  await expect(page.getByRole('heading', { name: 'Connect ChatGPT' })).toBeVisible();
  const browserStored = await page.evaluate(async () => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  expect(JSON.stringify(browserStored)).not.toContain('J7_SECRET_');

  // 4. Source session deletion & expiry immediately drop sessions from Sessions used and subsequent context.
  await conn.switchDriver('j7-a');
  await page.goto(origin + '/account/chat?provider=chatgpt');
  await composer.fill('Check active sessions before removal');
  await sendBtn.click();
  const preDeleteReply = page.locator('[data-chat-turn="reply"]').first();
  await expect(preDeleteReply).toBeVisible();
  await preDeleteReply.locator('details.chat-sessions-used summary').click();
  await expect(preDeleteReply.locator('details.chat-sessions-used a')).toHaveCount(4);

  expect((await request.delete(`${durableApi}/api/v1/sessions/${j7.j7A.sessionDelete}`, {
    headers: { 'x-rafiq-fixture-driver': 'j7-a' },
  })).status()).toBe(204);
  expect((await request.put(durableApi + '/fixture/j7/expire-session')).status()).toBe(204);

  await composer.fill('Check active sessions after delete and expiry');
  await sendBtn.click();
  const postDeleteReply = page.locator('[data-chat-turn="reply"]').nth(1);
  await expect(postDeleteReply).toBeVisible();
  await postDeleteReply.locator('details.chat-sessions-used summary').click();
  await expect(postDeleteReply.locator('details.chat-sessions-used a')).toHaveCount(2);
  const postHrefs = await postDeleteReply.locator('details.chat-sessions-used a').evaluateAll(
    (nodes) => nodes.map((node) => node.getAttribute('href')),
  );
  expect(postHrefs.join(' ')).not.toContain(j7.j7A.sessionDelete);
  expect(postHrefs.join(' ')).not.toContain(j7.j7A.sessionExpire);

  // 5. DAT-03 backup restore drill reapplies post-backup revocation and keeps ChatGPT revoked in D23.
  const restoreResp = await request.post(durableApi + '/fixture/j7/restore-drill');
  expect(restoreResp.status()).toBe(200);
  const restoredProviders = (await restoreResp.json() as { providers: Array<{ provider: string; consent: string }> }).providers;
  expect(restoredProviders.find((p) => p.provider === 'chatgpt')?.consent).toBe('revoked');

  await page.goto(origin + '/account/connections');
  await expect(chatgptCard).toContainText('Connected');
  await expect(chatgptCard).toContainText('Revoked');
  await expect(chatgptCard.getByRole('link', { name: /Open chat/ })).toHaveCount(0);

  // 6. Final zero-persisted-transcript & zero-sensitive-logging audit across PostgreSQL, browser, and server logs.
  const finalAuditResp = await request.post(durableApi + '/fixture/j7/audit', {
    data: {
      forbidden: [
        'J7_SECRET_PROMPT_RETRYABLE',
        'J7_SECRET_PROMPT_TIMEOUT',
        'J7_SECRET_PROMPT_QUOTA',
        'J7_SECRET_PROMPT_EXPIRED',
        'J7_SECRET_PROMPT_HELD_OUTAGE_CLOSE',
        'J7_SECRET_DRAFT_OUTAGE_CLOSE',
        'J7_SECRET_PROMPT_HELD_REVOKE',
        'J7_SECRET_DRAFT_HELD_REVOKE',
        'J7_SECRET_PROMPT_HELD_SWITCH',
        'J7_SECRET_DRAFT_HELD_SWITCH',
        'EXCLUDED_RAW_SERIES_J7',
        'j7-private-contact@example.net',
        'local-test-chatgpt-primary',
      ],
    },
  });
  expect(finalAuditResp.status()).toBe(200);
  const finalAudit = await finalAuditResp.json() as AuditResponse;
  expect(finalAudit.sensitiveLogHits).toEqual([]);
  expect(finalAudit.chatConnectionColumns).not.toContain('messages');
  expect(finalAudit.chatConnectionColumns).not.toContain('transcript');
  expect(finalAudit.chatConnectionColumns).not.toContain('prompt');
  expect(finalAudit.chatConnectionColumns).not.toContain('reply');
  const finalBrowserStorage = await page.evaluate(async () => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
    caches: typeof caches !== 'undefined' ? await caches.keys() : [],
  }));
  expect(JSON.stringify(finalBrowserStorage)).not.toContain('J7_SECRET_');
  expect(finalBrowserStorage.caches).toEqual([]);
});
