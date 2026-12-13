import { createHmac } from 'node:crypto';
import { expect, test, type APIRequestContext, type APIResponse, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  analysisFixtureApi as api,
  analysisFixtureOrigin as origin,
  corsHeaders,
  fixtureIdentity,
  signInFixture,
} from './analysis-fixture';

const durableApi = process.env.RAFIQ_DAT04_BROWSER_API;
const cameraId = 'synthetic-integrated-camera';

type J8Fixture = {
  rana: { adminId: string; subject: string; email: string };
  omar: { subject: string; email: string };
  wrong: { subject: string; email: string };
  nour: { ownerId: string; subject: string; email: string; sessionId: string };
  unverified: { ownerId: string; email: string };
  dates: { oldDay: string; goodDay: string; smallDay: string };
  mcpOrigin: string;
};

type TotpTracker = {
  secret: string;
  lastStep: number;
};

function decodeBase32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotpAtStep(secret: string, step: number): string {
  const key = decodeBase32(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step), 0);
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

async function nextTotpCode(page: Page, tracker: TotpTracker): Promise<string> {
  let currentStep = Math.floor(Date.now() / 1000 / 30);
  let targetStep = tracker.lastStep < 0 ? currentStep - 1 : Math.max(tracker.lastStep + 1, currentStep - 1);
  if (targetStep > currentStep + 1) {
    const waitMs = (targetStep - currentStep - 1) * 30_000 - (Date.now() % 30_000) + 400;
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    currentStep = Math.floor(Date.now() / 1000 / 30);
    targetStep = Math.max(tracker.lastStep + 1, currentStep - 1);
  }
  tracker.lastStep = targetStep;
  return hotpAtStep(tracker.secret, targetStep);
}

async function installSyntheticCamera(page: Page) {
  await page.addInitScript(({ cameraId }) => {
    const state = { mode: 'granted', stopped: 0 };
    Object.assign(window, { syntheticCamera: state });
    const originalContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (args[0] === '2d' && this.width === 160 && this.height === 120) {
        return {
          drawImage() {},
          getImageData() {
            const data = new Uint8ClampedArray(160 * 120 * 4);
            for (let index = 0; index < data.length; index += 4) {
              const shade = (index / 4) % 2 === 0 ? 200 : 40;
              data[index] = shade;
              data[index + 1] = shade;
              data[index + 2] = shade;
              data[index + 3] = 255;
            }
            return { data, width: 160, height: 120 };
          },
        };
      }
      return (originalContext as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext;
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'videoinput', deviceId: cameraId, label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints?.audio !== false) throw new Error('Recording must request camera only');
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = '#808080';
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      const stream = canvas.captureStream(12);
      if (context) {
        window.setInterval(() => {
          context.fillStyle = context.fillStyle === '#808080' ? '#888888' : '#808080';
          context.fillRect(0, 0, canvas.width, canvas.height);
        }, 100);
      }
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => {
          state.stopped += 1;
          sessionStorage.setItem('syntheticCameraStopped', String(state.stopped));
          stop();
        };
      }
      return stream;
    };
  }, { cameraId });
}

function isContextClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Request context disposed|Target page, context or browser has been closed/.test(message);
}

async function connectActorPage(
  page: Page,
  initialActor: string,
  opts: { offlineRef?: { value: boolean }; installCamera?: boolean } = {},
) {
  let actor = initialActor;
  if (opts.installCamera) {
    await installSyntheticCamera(page);
  }
  await signInFixture(page, initialActor);
  const headers = {
    ...corsHeaders,
    'access-control-allow-headers': 'authorization, content-type, idempotency-key, if-match',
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
    if (opts.offlineRef?.value) {
      return route.abort('internetdisconnected');
    }
    const { pathname, search } = new URL(req.url());
    const idempotencyKey = req.headers()['idempotency-key'];
    const ifMatch = req.headers()['if-match'];
    const range = req.headers()['range'];
    const requestActor = actor;
    let response: APIResponse;
    try {
      response = await route.fetch({
        url: durableApi! + pathname + search,
        headers: {
          'x-rafiq-fixture-driver': requestActor,
          'content-type': 'application/json',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
          ...(ifMatch ? { 'if-match': ifMatch } : {}),
          ...(range ? { range } : {}),
        },
      });
    } catch (error) {
      // A page's background polling can still be in flight when the test closes its context.
      if (isContextClosedError(error)) return;
      throw error;
    }
    return route.fulfill({ response, headers: { ...response.headers(), ...headers } }).catch(() => {});
  });
  return {
    async switchActor(next: string, { dispatch = false } = {}) {
      actor = next;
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

async function openActorContext(
  browser: Browser,
  actor: string,
  opts: { offlineRef?: { value: boolean }; installCamera?: boolean; reducedMotion?: 'reduce' | 'no-preference' } = {},
): Promise<{ context: BrowserContext; page: Page; switchActor: (next: string, o?: { dispatch?: boolean }) => Promise<unknown> }> {
  const context = await browser.newContext({
    reducedMotion: opts.reducedMotion ?? 'no-preference',
  });
  const page = await context.newPage();
  const conn = await connectActorPage(page, actor, opts);
  return { context, page, switchActor: conn.switchActor };
}

async function completeA02Enrollment(page: Page): Promise<{ tracker: TotpTracker; recoveryCodes: string[] }> {
  await expect(page.getByRole('heading', { level: 1, name: 'Set up authenticator' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Connect authenticator' })).toBeVisible();
  await page.locator('details summary', { hasText: 'Enter a setup key instead' }).click();
  const secretText = (await page.locator('details code').textContent())?.trim() ?? '';
  expect(secretText.length).toBeGreaterThanOrEqual(16);

  const tracker: TotpTracker = { secret: secretText, lastStep: -1 };
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Verify code' })).toBeVisible();

  const otpInput = page.locator('#admin-enroll-otp');
  await expect(otpInput).toHaveAttribute('inputmode', 'numeric');
  const code = await nextTotpCode(page, tracker);
  await otpInput.fill(code);
  await page.getByRole('button', { name: 'Verify' }).click();

  await expect(page.getByRole('heading', { level: 2, name: 'Save recovery codes' })).toBeVisible();
  const recoveryCodes = await page.getByRole('list', { name: 'Single-use recovery codes' }).locator('li').allTextContents();
  expect(recoveryCodes.length).toBeGreaterThanOrEqual(4);

  await page.getByLabel('I’ve saved my recovery codes').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  return { tracker, recoveryCodes };
}

async function checkViewportReflow(page: Page, width: number, zoom = 1) {
  await page.setViewportSize({ width, height: 800 });
  if (zoom !== 1) {
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, zoom);
  }
  try {
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  } finally {
    if (zoom !== 1) {
      await page.evaluate(() => {
        document.documentElement.style.zoom = '';
      });
    }
  }
}

async function submitStepUpModal(
  dialog: ReturnType<Page['getByRole']>,
  page: Page,
  tracker: TotpTracker,
  verifyButtonName: string,
  commitButtonName: string,
) {
  await dialog.locator('#admin-stepup-otp').fill(await nextTotpCode(page, tracker));
  await dialog.getByRole('button', { name: verifyButtonName }).click();
  await expect(dialog.getByText('Identity verified')).toBeVisible();
  const commitBtn = dialog.getByRole('button', { name: commitButtonName });
  await expect(commitBtn).toBeVisible();
  await commitBtn.click();
}

async function expectDialogFocusTrap(page: Page, dialog: ReturnType<Page['getByRole']>, trigger: ReturnType<Page['getByRole']>) {
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press('Tab');
    const inside = await dialog.evaluate((el) => el.contains(document.activeElement));
    expect(inside).toBe(true);
  }
  await page.keyboard.press('Shift+Tab');
  const stillInside = await dialog.evaluate((el) => el.contains(document.activeElement));
  expect(stillInside).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
}

async function checkAllViewportsAndZoom(page: Page) {
  for (const width of [1440, 1024, 390, 320]) {
    await checkViewportReflow(page, width);
  }
  for (const width of [1440, 1024, 640, 390, 320]) {
    await checkViewportReflow(page, width, 2);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function resetJ8Fixture(request: APIRequestContext): Promise<J8Fixture> {
  const res = await request.post(durableApi + '/fixture/j8/reset');
  expect(res.status()).toBe(200);
  return (await res.json()) as J8Fixture;
}

test.beforeEach(() => {
  test.skip(
    !origin || !process.env.RAFIQ_LOCAL_CLERK_KEY || !durableApi,
    'Requires the signed-in web fixture and authenticated PostgreSQL/R backend.',
  );
});

test('J8 full local journey: A01->A02->A04->A05->A06->A08->Staff A07->P07/offline/MCP->restore->reinstate->A09->A03->live revocation', async ({
  browser,
  request,
}) => {
  test.setTimeout(180_000);
  const j8 = await resetJ8Fixture(request);

  // 1. Public/social driver cannot access /admin (receives no-grant state without admin nav).
  const wrongCtx = await openActorContext(browser, 'j8-wrong');
  await wrongCtx.page.setViewportSize({ width: 1440, height: 900 });
  await wrongCtx.page.goto(`${origin}/admin`);
  await expect(wrongCtx.page.getByRole('heading', { level: 1, name: 'Staff access required' })).toBeVisible();
  await expect(wrongCtx.page.getByRole('navigation', { name: 'Administration' })).toHaveCount(0);

  // 2. Owner Rana opens /admin -> A02 3-step TOTP enrollment -> lands on A04 Service Health.
  const ranaCtx = await openActorContext(browser, 'j8-rana');
  const ranaPage = ranaCtx.page;
  await ranaPage.setViewportSize({ width: 1440, height: 900 });
  await ranaPage.goto(`${origin}/admin`);
  const { tracker: ranaTotp } = await completeA02Enrollment(ranaPage);

  await expect(ranaPage).toHaveURL(/\/admin\/health$/);
  await expect(ranaPage.getByRole('heading', { level: 1, name: 'Service Health' })).toBeVisible();

  // Verify A04 fresh healthy, fresh outage, stale unknown, zero activity, and unqualified -> qualified email delivery
  await expect(ranaPage.getByText('99.95 %')).toBeVisible();
  await expect(ranaPage.getByText('Unavailable · Outage confirmed')).toBeVisible();
  await expect(ranaPage.getByText('Unknown · Stale telemetry').first()).toBeVisible();
  await expect(ranaPage.getByText('Awaiting qualification')).toBeVisible();

  expect((await request.post(durableApi + '/fixture/j8/health-qualify-email')).status()).toBe(204);
  await ranaPage.getByRole('radio', { name: 'Last 7 days' }).click();
  const deliverySection = ranaPage.getByRole('region', { name: 'Emergency delivery' });
  await expect(deliverySection).toContainText('Qualified');
  await expect(deliverySection.locator('tbody td')).toHaveText(['Email', 'Qualified', '1', '1', '1', '1', '1']);

  // Keyboard chart navigation + accessible data table parity on A04
  const latencyCard = ranaPage.locator('article', { hasText: 'API p95 latency (ms)' });
  const healthChart = latencyCard.getByRole('group', { name: /API p95 latency \(ms\) trend chart/i });
  await healthChart.focus();
  await ranaPage.keyboard.press('ArrowLeft');
  await expect(latencyCard.locator('.admin-chart-readout')).toContainText('118 ms');
  await latencyCard.getByRole('button', { name: 'View data' }).click();
  await expect(ranaPage.getByRole('table', { name: 'API p95 latency (ms) observations' })).toContainText('135 ms');

  // 3. A05 Release Readiness (read-only) and return to A04 with 7d window + focus preserved
  await ranaPage.getByRole('link', { name: 'Release Readiness', exact: true }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/release-readiness$/);
  await expect(ranaPage.getByRole('heading', { level: 1, name: 'Release Readiness' })).toBeVisible();
  const readinessTable = ranaPage.getByRole('table', { name: 'Release readiness gates (read-only)' });
  await expect(readinessTable).toContainText('public-launch');
  await expect(readinessTable).toContainText('emergency-email');
  await expect(readinessTable).toContainText('optional-chat-chatgpt');
  await expect(readinessTable).toContainText('admin-isolation');
  await ranaPage.getByRole('button', { name: 'Evidence details for emergency-email' }).click();
  await expect(readinessTable).toContainText('Synthetic email dispatch receipt verified');
  await ranaPage.getByRole('link', { name: 'Back to Service Health' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/health$/);
  await expect(ranaPage.getByRole('radio', { name: 'Last 7 days' })).toBeChecked();
  await expect(ranaPage.getByRole('link', { name: 'Release Readiness', exact: true })).toBeFocused();

  // 4. A06 R-validated Adoption: good cohort, <10 suppression, chart/table parity, and post-expiry unavailable total
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Adoption' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/adoption$/);
  await expect(ranaPage.getByRole('heading', { level: 1, name: 'Adoption' })).toBeVisible();

  const customBtn = ranaPage.getByRole('button', { name: 'Custom dates' });
  await customBtn.click();
  await ranaPage.getByLabel('From').fill(j8.dates.goodDay);
  await ranaPage.getByLabel('Through').fill(j8.dates.goodDay);
  await ranaPage.getByRole('button', { name: 'Apply' }).click();
  await expect(ranaPage.getByRole('region', { name: 'Signup cohort' })).toContainText('20');

  await customBtn.click();
  await ranaPage.getByLabel('From').fill(j8.dates.smallDay);
  await ranaPage.getByLabel('Through').fill(j8.dates.smallDay);
  await ranaPage.getByRole('button', { name: 'Apply' }).click();
  await expect(ranaPage.getByText('Hidden to protect participant privacy').first()).toBeVisible();

  const trendChart = ranaPage.getByRole('group', { name: /Active drivers.*trend chart/i });
  await trendChart.focus();
  await ranaPage.keyboard.press('ArrowRight');
  await expect(ranaPage.getByRole('region', { name: 'Exact-value readout' })).toContainText(
    'Hidden to protect participant privacy',
  );
  await ranaPage.getByRole('button', { name: 'View trend data' }).click();
  await expect(ranaPage.getByRole('table', { name: 'Adoption trend data' })).toContainText(
    'Hidden to protect participant privacy',
  );

  await customBtn.click();
  await ranaPage.getByLabel('From').fill(j8.dates.oldDay);
  await ranaPage.getByLabel('Through').fill(j8.dates.oldDay);
  await ranaPage.getByRole('button', { name: 'Apply' }).click();
  await expect(ranaPage.getByText('Exact total unavailable')).toBeVisible();

  // 5. A08 Staff Access: verify last-Owner protection and invite Omar with accountSupport + suspension
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Staff Access' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/staff$/);
  await expect(ranaPage.getByRole('heading', { level: 1, name: 'Staff Access' })).toBeVisible();

  await ranaPage.getByRole('button', { name: `Manage access for ${j8.rana.adminId}` }).click();
  await expect(ranaPage.getByText('At least one active Owner is required.')).toBeVisible();
  await expect(ranaPage.getByRole('button', { name: 'Change to Staff' })).toBeDisabled();
  await expect(ranaPage.getByRole('button', { name: 'Revoke admin access' })).toBeDisabled();

  await ranaPage.getByRole('button', { name: 'Invite staff' }).click();
  const inviteDialog = ranaPage.getByRole('dialog');
  await inviteDialog.getByLabel('Registered email').fill(j8.omar.email);
  await inviteDialog.getByLabel('Suspension').check();
  await expect(inviteDialog).toContainText('Suspend and reinstate require Account support as well as Suspension.');
  await inviteDialog.getByLabel('Account support').check();
  await inviteDialog.getByRole('button', { name: 'Review invitation' }).click();

  // Step-up does NOT auto-commit
  await submitStepUpModal(inviteDialog, ranaPage, ranaTotp, 'Verify to continue', 'Create invitation');

  await expect(inviteDialog.getByRole('heading', { level: 2, name: 'Invitation created' })).toBeVisible();
  const invitePath = (await inviteDialog.locator('code').textContent())?.trim() ?? '';
  expect(invitePath).toMatch(/^\/admin\/invite\/.+$/);
  await inviteDialog.getByRole('button', { name: 'Done' }).click();

  // 6. Wrong driver cannot redeem Omar's invite; Omar redeems, enrolls on A02, lands on A07
  await wrongCtx.page.goto(`${origin}${invitePath}`);
  await expect(
    wrongCtx.page.getByRole('heading', { level: 2, name: 'Use the account that received this invitation' }),
  ).toBeVisible();
  await wrongCtx.context.close();

  const omarCtx = await openActorContext(browser, 'j8-omar');
  const omarPage = omarCtx.page;
  await omarPage.setViewportSize({ width: 1440, height: 900 });
  await omarPage.goto(`${origin}${invitePath}`);
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Staff invitation' })).toBeVisible();
  await omarPage.getByRole('button', { name: 'Accept invitation' }).click();
  const { tracker: omarTotp, recoveryCodes: omarRecoveryCodes } = await completeA02Enrollment(omarPage);

  await expect(omarPage).toHaveURL(/\/admin\/support$/);
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Account Support' })).toBeVisible();
  const omarNav = omarPage.getByRole('navigation', { name: 'Administration' });
  await expect(omarNav.getByRole('link', { name: 'Service Health' })).toHaveCount(0);
  await expect(omarNav.getByRole('link', { name: 'Adoption' })).toHaveCount(0);
  await expect(omarNav.getByRole('link', { name: 'Staff Access' })).toHaveCount(0);
  await expect(omarNav.getByRole('link', { name: 'Audit' })).toHaveCount(0);

  // 7. Omar performs unmatched lookup, exact normalized lookup of Nour, and rate-limited support messages
  const lookupInput = omarPage.getByLabel('Registered email or account ID');
  await lookupInput.fill('missing-j8@example.net');
  await omarPage.getByRole('button', { name: 'Find account' }).click();
  await expect(omarPage.getByText('No account matches that email or account ID.')).toBeVisible();

  await lookupInput.fill(`  ${j8.nour.email.toUpperCase()}  `);
  await omarPage.getByRole('button', { name: 'Find account' }).click();
  const matchedRegion = omarPage.getByRole('region', { name: 'Account record' });
  await expect(matchedRegion).toContainText(j8.nour.ownerId);
  await expect(matchedRegion).toContainText(j8.nour.email);
  await expect(matchedRegion).toContainText('Verified');
  await expect(matchedRegion).toContainText('Active');
  await expect(matchedRegion.locator('dt')).toHaveCount(5);

  await omarPage.getByRole('button', { name: 'Request recovery email' }).click();
  await expect(omarPage.getByText('Recovery email request accepted')).toBeVisible();

  // Hit per-target rate limit (max 3 within window -> 4th attempt shows 429 retry message)
  for (let i = 0; i < 3; i += 1) {
    await omarPage.getByRole('button', { name: 'Find account' }).click();
    await omarPage.getByRole('button', { name: 'Request recovery email' }).click();
  }
  await expect(omarPage.getByText(/Too many message requests\. Try again later/i)).toBeVisible();

  // 8. Nour starts monitoring offline (with active chat + MCP), Omar suspends Nour -> P07, offline warnings stay live,
  //    MCP/chat cleared, restore-drill keeps suspension, Rana denied driver data, Omar reinstates -> fresh sign-in & MCP consent
  const nourOffline = { value: false };
  const nourCtx = await openActorContext(browser, 'j8-nour', { offlineRef: nourOffline, installCamera: true });
  const nourPage = nourCtx.page;
  await nourPage.setViewportSize({ width: 1440, height: 900 });
  await nourPage.goto(`${origin}/account/readiness`);
  const nourMain = nourPage.getByRole('main');
  await nourMain.getByRole('button', { name: 'Enable camera' }).click();
  await expect(nourMain.getByRole('button', { name: 'Start session' })).toHaveAttribute('aria-disabled', 'false');
  await nourMain.getByRole('button', { name: 'Start session' }).click();
  await expect(nourPage).toHaveURL(/\/account\/session\?session=/);
  await nourMain.getByRole('button', { name: 'Enable camera' }).click();
  await expect(nourMain.locator('#camera-view-state')).toContainText(/Camera view is usable/);
  await expect(nourMain.locator('.session-records').getByText(/committed with durable receipts/)).toBeVisible({
    timeout: 15_000,
  });
  const resumeMonitoringBtn = nourMain.getByRole('button', { name: 'Resume monitoring' });
  if (await resumeMonitoringBtn.isEnabled()) {
    await resumeMonitoringBtn.click();
  }
  await expect(nourMain.getByRole('button', { name: 'Pause monitoring' })).toBeEnabled();

  // Verify Nour MCP token is active prior to suspension
  const mcpBefore = await (await request.get(durableApi + '/fixture/j8/mcp-status')).json() as {
    toolStatus: number;
    grants: unknown[];
  };
  expect(mcpBefore.toolStatus).toBe(200);
  expect(mcpBefore.grants.length).toBeGreaterThan(0);

  // Nour goes offline during active monitoring session
  nourOffline.value = true;
  await nourCtx.context.setOffline(true);
  await nourPage.waitForTimeout(2_000);
  await expect(nourPage.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();

  // Omar suspends Nour on A07 with approved reason & fresh TOTP
  await omarPage.getByRole('button', { name: 'Suspend account' }).click();
  const suspendDialog = omarPage.getByRole('dialog');
  await suspendDialog.getByLabel('Reason').selectOption('controlledUseEligibility');
  await suspendDialog.getByRole('button', { name: 'Continue to verification' }).click();
  await submitStepUpModal(suspendDialog, omarPage, omarTotp, 'Verify to continue', 'Suspend account');
  await expect(matchedRegion).toContainText('Restricted');

  // Offline monitoring tab stays usable and continues issuing local safety warnings after server suspension!
  await nourPage.bringToFront();
  await nourPage.getByRole('button', { name: 'Synthetic drowsiness' }).click();
  await expect(nourPage.locator('section.live-status .warning-cue')).toBeVisible({ timeout: 15_000 });
  await nourPage.waitForTimeout(9_000);
  await expect(nourPage.getByRole('heading', { name: 'Monitoring session' })).toBeVisible();

  // MCP calls and grants are immediately invalidated
  const mcpSuspended = await (await request.get(durableApi + '/fixture/j8/mcp-status')).json() as {
    toolStatus: number;
    grants: unknown[];
  };
  expect(mcpSuspended.toolStatus).toBe(401);
  expect(mcpSuspended.grants).toEqual([]);

  // Nour reconnects -> hosted sync fails with 403 account_restricted and UI transitions to P07
  nourOffline.value = false;
  await nourCtx.context.setOffline(false);
  await expect(nourPage.getByRole('heading', { name: 'Account restricted' })).toBeVisible({ timeout: 15_000 });
  await expect(nourPage.getByText('New sessions and hosted synchronization are blocked.')).toBeVisible();
  await expect(
    nourPage.getByText(
      'Queued recordings on this device remain encrypted and locked until your account is reinstated and you sign in again.',
    ),
  ).toBeVisible();
  await expect(nourPage.getByRole('link', { name: 'support@example.net' })).toHaveAttribute(
    'href',
    'mailto:support@example.net',
  );

  // Backup-restore drill confirms suspension & MCP revocation remain enforced before reopening reads
  const restoreRes = await (await request.post(durableApi + '/fixture/j8/restore-drill')).json() as {
    accountStatus: number;
    accountCode: string;
    mcpToolStatus: number;
    mcpGrants: unknown[];
  };
  expect(restoreRes.accountStatus).toBe(403);
  expect(restoreRes.accountCode).toBe('account_restricted');
  expect(restoreRes.mcpToolStatus).toBe(401);
  expect(restoreRes.mcpGrants).toEqual([]);

  // Negative HTTP isolation: Owner Rana cannot access Nour's sessions or clips
  const ranaDriverProbe = await request.get(`${durableApi}/api/v1/sessions/${j8.nour.sessionId}`, {
    headers: { 'x-rafiq-fixture-driver': 'j8-rana' },
  });
  expect(ranaDriverProbe.status()).toBe(403);

  // Omar reinstates Nour on A07
  await omarPage.getByRole('button', { name: 'Reinstate account' }).click();
  const reinstateDialog = omarPage.getByRole('dialog');
  await reinstateDialog.getByLabel('Reason').selectOption('eligibilityVerified');
  await reinstateDialog.getByRole('button', { name: 'Continue to verification' }).click();
  await submitStepUpModal(reinstateDialog, omarPage, omarTotp, 'Verify to continue', 'Reinstate account');
  await expect(matchedRegion).toContainText('Active');

  // Nour's OLD Clerk session stays rejected until fresh sign-in; fresh sign-in restores dashboard & requires fresh MCP consent
  const staleSessionRes = await request.get(`${durableApi}/api/v1/account`, {
    headers: { 'x-rafiq-fixture-driver': 'j8-nour' },
  });
  expect(staleSessionRes.status()).toBe(401);

  expect((await request.post(durableApi + '/fixture/j8/reauth-nour')).status()).toBe(200);
  await nourCtx.switchActor('j8-nour-reauth');
  await nourPage.goto(`${origin}/account/connections`);
  const mcpAfterReinstate = nourPage.getByRole('region', { name: 'MCP clients' });
  await expect(mcpAfterReinstate).toBeVisible();
  await expect(mcpAfterReinstate.locator('dd[data-state="ready"]')).toHaveCount(0);
  await expect(nourPage.locator('[data-chat-provider="chatgpt"]')).toContainText('Connected');
  await nourPage.goto(`${origin}/account/chat?provider=chatgpt`);
  await expect(nourPage.locator('[data-chat-turn]')).toHaveCount(0);
  await nourCtx.context.close();

  // 9. Rana inspects A09 Audit and verifies privacy hygiene across logs and audit rows
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Audit' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/audit$/);
  await expect(ranaPage.getByRole('heading', { level: 1, name: 'Audit' })).toBeVisible();
  const auditTable = ranaPage.locator('table.admin-audit-table');
  await expect(auditTable).toContainText('Suspend driver account');
  await expect(auditTable).toContainText('Reinstate driver account');
  await expect(auditTable).toContainText('Look up driver account');
  await expect(auditTable).not.toContainText('missing-j8@example.net');
  await auditTable.getByRole('button', { name: /^Details for/ }).first().click();
  await expect(auditTable).toContainText('Request ID');

  const auditCheck = await (await request.get(durableApi + '/fixture/j8/audit-check')).json() as {
    supportMessages: Array<{ email_address: string; kind: string }>;
    auditRows: Array<{ action: string; outcome: string; reasonCode: string | null }>;
    logs: string[];
  };
  expect(auditCheck.supportMessages.some((m) => m.email_address === j8.nour.email && m.kind === 'recovery')).toBe(true);
  const joinedLogs = auditCheck.logs.join('\n');
  expect(joinedLogs).not.toContain('missing-j8@example.net');
  expect(joinedLogs).not.toContain(omarTotp.secret);
  expect(joinedLogs).not.toContain(ranaTotp.secret);
  expect(joinedLogs).not.toContain(omarRecoveryCodes[0]);

  // 10. A03 MFA recovery -> A02 re-enrollment, Owner reset, and immediate cross-tab revocation of Omar's open tab
  await omarPage.goto(`${origin}/admin/recovery`);
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Recover admin access' })).toBeVisible();
  await omarPage.getByLabel('Recovery code').fill(omarRecoveryCodes[0]);
  await omarPage.getByRole('button', { name: 'Verify recovery code' }).click();
  await expect(omarPage.getByRole('heading', { level: 2, name: 'Recovery code verified' })).toBeVisible();
  await omarPage.getByRole('button', { name: 'Set up authenticator' }).click();
  await completeA02Enrollment(omarPage);
  await expect(omarPage).toHaveURL(/\/admin\/support$/);

  // Rana opens Staff Access, triggers Owner MFA reset on Omar, then revokes Omar while two Omar tabs are open
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Staff Access' }).click();
  const omarRow = ranaPage.locator('tr', { hasText: /Staff/ }).first();
  await omarRow.getByRole('button', { name: /Manage access/ }).click();
  await ranaPage.getByRole('button', { name: 'Reset authenticator' }).click();
  const resetDialog = ranaPage.getByRole('dialog');
  await submitStepUpModal(resetDialog, ranaPage, ranaTotp, 'Verify to continue', 'Reset authenticator');
  await expect(ranaPage.getByText('Enrollment required')).toBeVisible();

  // Omar's open session was invalidated by Owner reset -> reload lands on A02 enrollment; re-enroll, open a 2nd tab, then get revoked live!
  await omarPage.reload();
  await completeA02Enrollment(omarPage);
  await expect(omarPage).toHaveURL(/\/admin\/support$/);
  await omarPage.getByLabel('Registered email or account ID').fill(j8.nour.email);
  await omarPage.getByRole('button', { name: 'Find account' }).click();
  await expect(omarPage.getByRole('region', { name: 'Account record' })).toBeVisible();

  const omarTab2 = await omarCtx.context.newPage();
  await connectActorPage(omarTab2, 'j8-omar');
  await omarTab2.goto(`${origin}/admin/support`);
  await omarTab2.getByLabel('Registered email or account ID').fill(j8.nour.email);
  await omarTab2.getByRole('button', { name: 'Find account' }).click();
  await expect(omarTab2.getByRole('region', { name: 'Account record' })).toBeVisible();

  // Rana refreshes Staff Access to obtain Omar's updated ETag after re-enrollment, then revokes while both A07 tabs hold matched state
  await ranaPage.reload();
  await expect(ranaPage.getByRole('heading', { level: 1, name: 'Staff Access' })).toBeVisible();
  await ranaPage.locator('tr', { hasText: /Staff/ }).first().getByRole('button', { name: /Manage access/ }).click();
  await ranaPage.getByRole('button', { name: 'Revoke admin access' }).click();
  const revokeDialog = ranaPage.getByRole('dialog');
  await submitStepUpModal(revokeDialog, ranaPage, ranaTotp, 'Verify to continue', 'Revoke admin access');
  await expect(ranaPage.getByRole('cell', { name: 'Access revoked' })).toBeVisible();

  // First Omar tab hits 403 staff_access_revoked -> BroadcastChannel immediately tears down omarTab2 with zero clicks in omarTab2!
  await omarPage.getByRole('button', { name: 'Find account' }).click();
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Staff access has been removed' })).toBeVisible();
  await expect(omarPage.getByRole('region', { name: 'Account record' })).toHaveCount(0);
  await expect(omarTab2.getByRole('heading', { level: 1, name: 'Staff access has been removed' })).toBeVisible();
  await expect(omarTab2.getByRole('region', { name: 'Account record' })).toHaveCount(0);

  await omarTab2.close();
  await omarCtx.context.close();
  await ranaCtx.context.close();
});

test('NFR-04 accessibility floor across A01-A09 and P07: reduced motion, OTP focus, modal trap/restore, and 320px/200% zoom reflow', async ({
  browser,
  request,
}) => {
  test.setTimeout(180_000);
  const j8 = await resetJ8Fixture(request);

  // Reduced motion enabled across Owner Rana and Staff Omar
  const ranaCtx = await openActorContext(browser, 'j8-rana', { reducedMotion: 'reduce' });
  const ranaPage = ranaCtx.page;
  await ranaPage.setViewportSize({ width: 1440, height: 900 });
  await ranaPage.goto(`${origin}/admin`);

  // Verify A02 OTP control is single-tabbable and keyboard-accessible + reflow at 1440/1024/390/320 & 200% zoom
  await checkAllViewportsAndZoom(ranaPage);
  await ranaPage.locator('details summary', { hasText: 'Enter a setup key instead' }).click();
  const ranaSecret = (await ranaPage.locator('details code').textContent())?.trim() ?? '';
  const ranaTotp: TotpTracker = { secret: ranaSecret, lastStep: -1 };
  await ranaPage.getByRole('button', { name: 'Continue' }).click();
  const otpInputs = ranaPage.locator('.entry-code input');
  await expect(otpInputs).toHaveCount(1);
  // Single-tabbable six-slot OTP control: Tab into OTP -> one Tab moves directly to Verify button
  await ranaPage.getByRole('heading', { level: 2, name: 'Verify code' }).focus();
  await ranaPage.keyboard.press('Tab');
  await expect(otpInputs).toBeFocused();
  await ranaPage.keyboard.press('Tab');
  await expect(ranaPage.getByRole('button', { name: 'Verify' })).toBeFocused();
  await otpInputs.fill(await nextTotpCode(ranaPage, ranaTotp));
  await ranaPage.getByRole('button', { name: 'Verify' }).click();
  await ranaPage.getByLabel('I’ve saved my recovery codes').check();
  await ranaPage.getByRole('button', { name: 'Continue' }).click();

  // A04 Service Health reflow, zoom, and live status announcement
  await expect(ranaPage).toHaveURL(/\/admin\/health$/);
  await expect(ranaPage.getByText(/Showing Service Health for/)).toBeVisible();
  await checkAllViewportsAndZoom(ranaPage);

  // A05 Release Readiness reflow & immediate reduced-motion detail expansion (A05-C02)
  await ranaPage.getByRole('link', { name: 'Release Readiness', exact: true }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/release-readiness$/);
  await ranaPage.getByRole('button', { name: 'Evidence details for emergency-email' }).click();
  const readinessDetail = ranaPage.locator('.admin-readiness-detail');
  await expect(readinessDetail).toBeVisible();
  expect(await readinessDetail.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  expect(await readinessDetail.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  await checkAllViewportsAndZoom(ranaPage);

  // A06 Adoption reflow, zoom, and live announcement
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Adoption' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/adoption$/);
  await expect(ranaPage.getByText('Adoption metrics updated.')).toBeVisible();
  await checkAllViewportsAndZoom(ranaPage);

  // A08 Staff Access: modal focus trap + Escape focus restoration, reduced-motion A08-C05, and reflow
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Staff Access' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/staff$/);
  const inviteBtn = ranaPage.getByRole('button', { name: 'Invite staff' });
  await inviteBtn.click();
  const inviteDialog = ranaPage.getByRole('dialog');
  await expectDialogFocusTrap(ranaPage, inviteDialog, inviteBtn);

  await inviteBtn.click();
  await inviteDialog.getByLabel('Registered email').fill(j8.omar.email);
  await inviteDialog.getByLabel('Account support').check();
  await inviteDialog.getByLabel('Suspension').check();
  await inviteDialog.getByRole('button', { name: 'Review invitation' }).click();
  await inviteDialog.locator('#admin-stepup-otp').fill(await nextTotpCode(ranaPage, ranaTotp));
  await inviteDialog.getByRole('button', { name: 'Verify to continue' }).click();
  const verifiedIcon = inviteDialog.locator('.admin-verified-icon');
  expect(await verifiedIcon.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  expect(await verifiedIcon.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  await inviteDialog.getByRole('button', { name: 'Create invitation' }).click();
  const invitePath = (await inviteDialog.locator('code').textContent())?.trim() ?? '';
  await inviteDialog.getByRole('button', { name: 'Done' }).click();
  await checkAllViewportsAndZoom(ranaPage);

  // A09 Audit: live status announcement, reduced-motion detail expansion & reflow
  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Audit' }).click();
  await expect(ranaPage).toHaveURL(/\/admin\/audit$/);
  await expect(ranaPage.getByText(/audit records? loaded\./)).toBeVisible();
  await ranaPage.locator('table.admin-audit-table').getByRole('button', { name: /^Details for/ }).first().click();
  const auditDetail = ranaPage.locator('.admin-audit-detail-panel');
  expect(await auditDetail.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  expect(await auditDetail.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  await checkAllViewportsAndZoom(ranaPage);

  // A01 invite acceptance with reduced-motion A01-C01 + A03 + A07 reflow & focus trap
  const omarCtx = await openActorContext(browser, 'j8-omar', { reducedMotion: 'reduce' });
  const omarPage = omarCtx.page;
  await omarPage.goto(`${origin}${invitePath}`);
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Staff invitation' })).toBeVisible();
  await expect(omarPage.getByRole('button', { name: 'Accept invitation' })).toBeVisible();
  const cueGlyph = omarPage.locator('.admin-cue-glyph');
  await expect(cueGlyph).toHaveCSS('opacity', '1');
  await expect(cueGlyph).toHaveCSS('animation-name', 'none');
  await checkAllViewportsAndZoom(omarPage);
  await omarPage.getByRole('button', { name: 'Accept invitation' }).click();
  const { tracker: omarTotp } = await completeA02Enrollment(omarPage);

  await expect(omarPage).toHaveURL(/\/admin\/support$/);
  await omarPage.getByLabel('Registered email or account ID').fill(j8.nour.email);
  await omarPage.getByRole('button', { name: 'Find account' }).click();
  const suspendBtn = omarPage.getByRole('button', { name: 'Suspend account' });
  await suspendBtn.click();
  await expectDialogFocusTrap(omarPage, omarPage.getByRole('dialog'), suspendBtn);
  await checkAllViewportsAndZoom(omarPage);

  // Suspend Nour and verify P07 reflow & zoom
  await suspendBtn.click();
  const suspDlg = omarPage.getByRole('dialog');
  await suspDlg.getByLabel('Reason').selectOption('controlledUseEligibility');
  await suspDlg.getByRole('button', { name: 'Continue to verification' }).click();
  await submitStepUpModal(suspDlg, omarPage, omarTotp, 'Verify to continue', 'Suspend account');
  await expect(omarPage.getByRole('region', { name: 'Account record' })).toContainText('Restricted');

  const nourP07Ctx = await openActorContext(browser, 'j8-nour', { reducedMotion: 'reduce' });
  await nourP07Ctx.page.goto(`${origin}/account`);
  await expect(nourP07Ctx.page.getByRole('heading', { name: 'Account restricted' })).toBeVisible();
  await checkAllViewportsAndZoom(nourP07Ctx.page);
  await nourP07Ctx.context.close();

  await omarPage.goto(`${origin}/admin/recovery`);
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Recover admin access' })).toBeVisible();
  await checkAllViewportsAndZoom(omarPage);

  // Instantaneous access-loss clearing under reduced motion
  await omarPage.goto(`${origin}/admin/support`);
  await omarPage.getByLabel('Registered email or account ID').fill(j8.nour.email);
  await omarPage.getByRole('button', { name: 'Find account' }).click();
  await expect(omarPage.getByRole('region', { name: 'Account record' })).toBeVisible();

  await ranaPage.getByRole('navigation', { name: 'Administration' }).getByRole('link', { name: 'Staff Access' }).click();
  await ranaPage.locator('tr', { hasText: /Staff/ }).first().getByRole('button', { name: /Manage access/ }).click();
  await ranaPage.getByRole('button', { name: 'Revoke admin access' }).click();
  const revokeDlg = ranaPage.getByRole('dialog');
  await submitStepUpModal(revokeDlg, ranaPage, ranaTotp, 'Verify to continue', 'Revoke admin access');

  await omarPage.getByRole('button', { name: 'Find account' }).click();
  await expect(omarPage.getByRole('heading', { level: 1, name: 'Staff access has been removed' })).toBeVisible();
  await expect(omarPage.getByRole('region', { name: 'Account record' })).toHaveCount(0);

  await omarCtx.context.close();
  await ranaCtx.context.close();
});
