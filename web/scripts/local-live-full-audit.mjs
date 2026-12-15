/**
 * Full-site 45-touchpoint `local-live` wiring audit & J1-J8 sign-off runner (#224).
 *
 * Runs against the live `compose.local-live.yaml` stack:
 *   http://127.0.0.1:3000 -> http://127.0.0.1:8000 -> cloud Supabase PG & Storage
 *   + Clerk Dev + allowlisted Resend + R `worker` + `report-worker` + `/mcp`
 *
 * Usage:
 *   node web/scripts/local-live-full-audit.mjs   (from repo root)
 *   node scripts/local-live-full-audit.mjs       (from web/)
 *
 * Security & privacy:
 *   - Reads `.env.local` in memory only; never prints secrets, DB URLs, or personal emails.
 *   - Uses disposable synthetic Clerk users and Resend's synthetic sink (`delivered@resend.dev`).
 *   - Teardown revokes the synthetic drivers' access, deletes the Clerk users and removes the admin rows.
 *     Withdrawn driver rows await the DAT-03 purge, and admin audit events keep their 90-day retention.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WEB_DIR = resolve(__dirname, '..');
const REPO_ROOT = resolve(WEB_DIR, '..');
const require = createRequire(join(WEB_DIR, 'package.json'));
const { chromium } = require('playwright');

const BUNDLE_PIN = JSON.parse(readFileSync(join(WEB_DIR, 'app/account/vision-bundle-pin.json'), 'utf8'));
const FIXTURE_WRAP_KEY = Buffer.from('rafiq-fixture-wrap-key-000000001', 'utf8');
const AES_KW_DEFAULT_IV = Buffer.from('a6a6a6a6a6a6a6a6', 'hex');
const LIVE_VERSIONS = {
  catalog: 'rafiq-phase2-catalog-1',
  model: BUNDLE_PIN.sha256,
  policy: 'rafiq-phase2-policy-1',
};
const ALL_TOUCHPOINTS = [
  'P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08',
  'D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'D07', 'D08', 'D09', 'D10', 'D11', 'D12', 'D13',
  'D14', 'D15', 'D16', 'D17', 'D18', 'D19', 'D20', 'D21', 'D22', 'D23', 'D24', 'D25', 'D26',
  'A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A08', 'A09',
  'X01', 'X02',
];

function loadEnvLocal() {
  const envPath = join(REPO_ROOT, '.env.local');
  if (!existsSync(envPath)) {
    throw new Error('Missing .env.local at repository root');
  }
  const parsed = {};
  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
  }
  return parsed;
}

const ENV = loadEnvLocal();
const WEB_ORIGIN = (ENV.RAFIQ_WEB_ORIGIN || 'http://127.0.0.1:3000').replace(/\/$/, '');
const API_ORIGIN = (ENV.RAFIQ_ACCOUNT_API_ORIGIN || 'http://127.0.0.1:8000').replace(/\/$/, '');
const API_BASE = `${API_ORIGIN}/api/v1`;
const CLERK_SECRET_KEY = ENV.CLERK_SECRET_KEY || '';
const ALLOWED_RECIPIENTS = (ENV.RAFIQ_RESEND_ALLOWED_RECIPIENTS || '')
  .split(',')
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean);

if (!CLERK_SECRET_KEY.startsWith('sk_test_')) {
  throw new Error('CLERK_SECRET_KEY (sk_test_...) is required in .env.local');
}
if (!ALLOWED_RECIPIENTS.includes('delivered@resend.dev')) {
  throw new Error('RAFIQ_RESEND_ALLOWED_RECIPIENTS must include delivered@resend.dev for synthetic Option A Resend checks');
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function log(message) {
  const stamp = new Date().toISOString().slice(11, 19);
  console.log(`[${stamp}] ${message}`);
}

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function wrapDek(dekBytes) {
  const cipher = createCipheriv('id-aes256-wrap', FIXTURE_WRAP_KEY, AES_KW_DEFAULT_IV);
  return base64UrlEncode(Buffer.concat([cipher.update(dekBytes), cipher.final()]));
}

function encryptItemPayload({ ownerId, sessionId, deviceId, keyId, dekBytes, item }) {
  const iv = randomBytes(12);
  const aad = Buffer.from(JSON.stringify({ ownerId, sessionId, deviceId, keyId, itemId: item.itemId }), 'utf8');
  const cipher = createCipheriv('aes-256-gcm', dekBytes, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(item), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    iv: base64UrlEncode(iv),
    ciphertext: base64UrlEncode(Buffer.concat([encrypted, tag])),
  };
  return base64UrlEncode(Buffer.from(JSON.stringify(envelope), 'utf8'));
}

function ebml(tag, payload) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = payloadBuf.length;
  let width = 1;
  while (len + 1 >= 2 ** (7 * width) && width < 8) width += 1;
  const sizeVal = BigInt(len) | (1n << BigInt(7 * width));
  const sizeBuf = Buffer.alloc(width);
  for (let i = width - 1; i >= 0; i -= 1) {
    sizeBuf[i] = Number((sizeVal >> BigInt(8 * (width - 1 - i))) & 0xffn);
  }
  const tagHex = tag.toString(16);
  const tagBuf = Buffer.from(tagHex.length % 2 ? '0' + tagHex : tagHex, 'hex');
  return Buffer.concat([tagBuf, sizeBuf, payloadBuf]);
}

function buildValidWebm(durationMs = 4000) {
  const header = ebml(0x1a45dfa3, ebml(0x4282, Buffer.from('webm', 'ascii')));
  const durBuf = Buffer.alloc(8);
  durBuf.writeDoubleBE(durationMs, 0);
  const info = ebml(0x1549a966, ebml(0x4489, durBuf));
  const track = ebml(
    0xae,
    Buffer.concat([ebml(0xd7, Buffer.from([1])), ebml(0x83, Buffer.from([1])), ebml(0x86, Buffer.from('V_VP8', 'ascii'))]),
  );
  const keyframe = Buffer.from([0x81, 0x00, 0x00, 0x80, 0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x20, 0x00, 0x20, 0x00]);
  const cluster = ebml(0x1f43b675, Buffer.concat([ebml(0xe7, Buffer.from([0])), ebml(0xa3, keyframe)]));
  return Buffer.concat([header, Buffer.from([0x18, 0x53, 0x80, 0x67, 0xff]), info, ebml(0x1654ae6b, track), cluster]);
}

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function computeTotpForStep(base32Secret, step) {
  const key = base32Decode(base32Secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step), 0);
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const codeInt =
    ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(codeInt % 1_000_000).padStart(6, '0');
}

async function nextTotpCode(base32Secret, state) {
  let step = Math.floor(Date.now() / 30_000);
  if (state.lastStep !== null && step <= state.lastStep) {
    const waitMs = (state.lastStep + 1) * 30_000 - Date.now() + 600;
    log(`Waiting ${Math.ceil(waitMs / 1000)}s for next 30s TOTP step (last_totp_step guard)...`);
    await sleep(waitMs);
    step = Math.floor(Date.now() / 30_000);
  } else {
    const remainingMs = (step + 1) * 30_000 - Date.now();
    if (remainingMs < 2500) {
      await sleep(remainingMs + 400);
      step = Math.floor(Date.now() / 30_000);
    }
  }
  state.lastStep = step;
  return computeTotpForStep(base32Secret, step);
}

async function clerkRequest(method, path, body, { allowMissing = false } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const res = await fetch(`https://api.clerk.com/v1${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${CLERK_SECRET_KEY}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* raw text */ }
      if (!res.ok) {
        if (allowMissing && res.status === 404) return null;
        if ((res.status === 429 || res.status >= 500) && attempt < 3) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        throw new Error(`Clerk ${method} ${path} failed (${res.status}): ${text}`);
      }
      return json;
    } catch (err) {
      lastErr = err;
      if (attempt < 3 && err instanceof TypeError) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function findClerkUsersByEmail(email) {
  const q = new URLSearchParams({ email_address: email });
  return clerkRequest('GET', `/users?${q.toString()}`);
}

async function createSyntheticClerkUser(email, password) {
  return clerkRequest('POST', '/users', {
    email_address: [email],
    password,
    skip_password_checks: true,
    skip_password_requirement: false,
  });
}

async function deleteClerkUser(userId) {
  return clerkRequest('DELETE', `/users/${encodeURIComponent(userId)}`, undefined, { allowMissing: true });
}

async function createSignInToken(userId) {
  const data = await clerkRequest('POST', '/sign_in_tokens', {
    user_id: userId,
    expires_in_seconds: 600,
  });
  return data.token;
}

function runMigrate(args) {
  return execFileSync(
    'docker',
    ['compose', '-f', 'compose.local-live.yaml', '--env-file', '.env.local', 'run', '--rm', '--no-deps', '-T', 'migrate', 'python', ...args],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

const runMigratePython = (code) => runMigrate(['-c', code]);
const runMigrateOperator = (args) => runMigrate(['-m', 'fixture.admin_operator', ...args]);

// A retry keeps one transient 5xx from aborting a run early, but the run still fails at assertClean().
const apiServerErrors = [];

async function apiJson(path, token, { method = 'GET', body, headers = {}, noRetry = false } = {}) {
  const maxAttempts = noRetry ? 1 : 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
      if (res.status >= 500) {
        apiServerErrors.push(`[direct api] HTTP ${res.status} ${method} ${path} (${data?.code || 'no code'})`);
        log(`  [5xx] ${method} ${path} -> ${res.status} ${data?.code || ''}`);
      }
      if (!noRetry && res.status === 503 && data?.code === 'account_unavailable' && attempt < maxAttempts - 1) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      return { status: res.status, headers: res.headers, data, text };
    } catch (err) {
      if (!noRetry && attempt < maxAttempts - 1 && err instanceof TypeError) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

class AuditTracker {
  constructor() {
    this.touchpoints = new Map();
    this.errors = [];
    this.allowedConsolePatterns = [];
  }

  pass(id, detail) {
    this.touchpoints.set(id, { status: 'PASS', detail });
    log(`  [PASS] ${id}: ${detail}`);
  }

  attachPage(page, label) {
    page.on('pageerror', (err) => {
      this.errors.push(`[${label}] pageerror: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // MediaPipe / TFLite WASM writes its XNNPACK initialization banner to stderr (mapped to console.error by Chromium).
      if (/^INFO: Created TensorFlow Lite XNNPACK delegate for CPU\.?$/.test(text)) return;
      // Chromium's failed-resource message leaves out the endpoint. Drop the query, which can carry tokens.
      const source = msg.location().url.split('?')[0];
      const entry = source ? `${text} (${source})` : text;
      if (this.allowedConsolePatterns.some((re) => re.test(entry))) return;
      this.errors.push(`[${label}] console.error: ${entry}`);
    });
    const startedAt = new WeakMap();
    page.on('request', (req) => startedAt.set(req, Date.now()));
    page.on('requestfailed', (req) => {
      const errText = req.failure()?.errorText || 'unknown';
      if (errText === 'net::ERR_ABORTED') {
        // The app gives up on a slow API request by aborting it. Navigation aborts are short and expected.
        const waited = Date.now() - (startedAt.get(req) ?? Date.now());
        if (req.url().startsWith(API_BASE) && waited > 9_000) {
          log(`  [slow] [${label}] ${req.method()} ${new URL(req.url()).pathname} abandoned after ${waited} ms`);
        }
        return;
      }
      this.errors.push(`[${label}] requestfailed ${req.method()} ${req.url()}: ${errText}`);
    });
    page.on('response', async (res) => {
      if (res.status() >= 500) {
        const body = await res.text().catch(() => '');
        this.errors.push(`[${label}] HTTP ${res.status()} ${res.request().method()} ${res.url()} :: ${body.slice(0, 240)}`);
      }
    });
  }

  async withAllowedConsole(pattern, fn) {
    this.allowedConsolePatterns.push(pattern);
    try {
      return await fn();
    } finally {
      const idx = this.allowedConsolePatterns.indexOf(pattern);
      if (idx >= 0) this.allowedConsolePatterns.splice(idx, 1);
    }
  }

  assertClean() {
    const errors = [...this.errors, ...apiServerErrors];
    if (errors.length > 0) {
      throw new Error(`Observed browser/network errors:\n  - ${errors.join('\n  - ')}`);
    }
    const missing = ALL_TOUCHPOINTS.filter((id) => !this.touchpoints.has(id));
    if (missing.length > 0) {
      throw new Error(`Missing touchpoint verifications: ${missing.join(', ')}`);
    }
  }
}

/** Leave an idle tab on a static page: no polling, and no landing animation competing with the camera frames. */
async function park(page) {
  await page.goto(`${WEB_ORIGIN}/healthz`, { waitUntil: 'domcontentloaded' });
}

/** Log each emergency request, including one the browser abandons, so a slow dispatch can be explained. */
function traceEmergencyRequests(page) {
  const describe = (req) => `${req.method()} ${new URL(req.url()).pathname.replace(/^.*\/emergency/, '/emergency').replace(/[0-9a-f-]{36}/g, '{id}')}`;
  const relevant = (req) => req.method() !== 'OPTIONS' && /\/emergency\//.test(req.url());
  page.on('requestfinished', async (req) => {
    if (!relevant(req)) return;
    const res = await req.response().catch(() => null);
    log(`  [emergency] ${describe(req)} -> ${res?.status()} in ${Math.round(req.timing().responseEnd)} ms`);
  });
  page.on('requestfailed', (req) => {
    if (relevant(req)) log(`  [emergency] ${describe(req)} -> ${req.failure()?.errorText}`);
  });
}

/**
 * A clip can finish while its incident is still open. The API then answers 409 incident_pending and the app
 * retries (DAT-01). Allow only that code: any other clip conflict is still an error.
 */
function allowPendingIncidentClips(page, tracker) {
  tracker.allowedConsolePatterns.push(/status of 409 .*\/api\/v1\/clips\/[0-9a-f-]{36}\)$/);
  page.on('response', async (res) => {
    if (res.status() !== 409 || !/\/api\/v1\/clips\/[0-9a-f-]{36}$/.test(res.url())) return;
    const code = await res.json().then((body) => body.code, () => 'unreadable');
    if (code !== 'incident_pending') tracker.errors.push(`[supervised] clip registration conflict: ${code}`);
  });
}

/** Hold synthetic drowsiness until the real countdown opens, resuming by hand after an observation loss. */
async function openCountdown(page) {
  await page.evaluate(() => { window.__auditVisionHarness.mode = 'drowsy'; });
  const heading = page.getByRole('heading', { name: 'Contact alert countdown' });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await heading.isVisible()) return;
    const resume = page.getByRole('button', { name: 'Resume monitoring' });
    if (await page.getByText('Monitoring paused', { exact: false }).first().isVisible() && await resume.isEnabled()) {
      log('Observation was lost; resuming monitoring by hand');
      await resume.click({ timeout: 5_000 }).catch(() => {});
    }
    await sleep(250);
  }
  throw new Error('Sustained drowsiness did not open the contact alert countdown within 60s');
}

/** Start waiting before the action; the empty handler keeps an early failure from killing Node before teardown. */
function expectResponse(page, method, pattern, { status = 200, timeout = 60_000, body = null } = {}) {
  const response = page.waitForResponse(
    async (res) => res.request().method() === method && pattern.test(res.url()) && res.status() === status
      && (!body || body(await res.json())),
    { timeout },
  );
  response.catch(() => {});
  return response;
}

async function signInPageWithTicket(page, userId, targetPath = '/sign-in') {
  const token = await createSignInToken(userId);
  await page.goto(`${WEB_ORIGIN}${targetPath}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.Clerk && window.Clerk.loaded), { timeout: 30_000 });
  const jwt = await page.evaluate(async (ticket) => {
    const signIn = await window.Clerk.client.signIn.create({ strategy: 'ticket', ticket });
    await window.Clerk.setActive({ session: signIn.createdSessionId });
    return window.Clerk.session.getToken();
  }, token);
  assert(typeof jwt === 'string' && jwt.split('.').length === 3, 'Failed to acquire live Clerk session JWT');
  return jwt;
}

/** Enter the fixed code that Clerk's test mode accepts. */
async function enterTestCode(page, label, submit) {
  await page.getByLabel(label, { exact: true }).fill('424242', { timeout: 20_000 });
  await page.getByRole('button', { name: submit, exact: true }).click();
}

async function submitPasswordSignIn(page, email, secret) {
  await page.goto(`${WEB_ORIGIN}/sign-in`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Email address').fill(email, { timeout: 25_000 });
  await page.getByLabel('Password', { exact: true }).fill(secret);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function recoverPassword(page, email, secret) {
  await page.goto(`${WEB_ORIGIN}/sign-in/recover`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Email address').fill(email, { timeout: 25_000 });
  await page.getByRole('button', { name: 'Request reset code' }).click();
  await enterTestCode(page, 'Reset code', 'Verify code');
  await page.getByLabel('New password', { exact: true }).fill(secret, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Reset password' }).click();
  await page.getByText('Your new password is ready to use.').waitFor({ state: 'visible', timeout: 20_000 });
}

async function getFreshJwt(page) {
  await page.waitForFunction(
    () => Boolean(window.Clerk && window.Clerk.loaded && window.Clerk.session),
    { timeout: 25_000 },
  );
  const jwt = await page.evaluate(async () => window.Clerk.session.getToken());
  assert(typeof jwt === 'string' && jwt.split('.').length === 3, 'Expected active Clerk session JWT');
  return jwt;
}

async function installHeadlessCameraHarness(page) {
  await page.addInitScript(() => {
    const harness = { realViews: 0, mode: 'normal' };
    Object.defineProperty(window, '__auditVisionHarness', { value: harness });
    const mediaDevices = navigator.mediaDevices;
    if (mediaDevices) {
      mediaDevices.getUserMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d');
        let tick = 0;
        const draw = () => {
          tick += 1;
          for (let y = 0; y < canvas.height; y += 80) {
            for (let x = 0; x < canvas.width; x += 80) {
              const shade = 60 + ((x * 7 + y * 13 + tick * 29) % 150);
              ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
              ctx.fillRect(x, y, 80, 80);
            }
          }
        };
        draw();
        // Monitoring treats a gap over 160 ms as missing observation, so leave room for timer jitter.
        window.setInterval(draw, 40);
        return canvas.captureStream(25);
      };
    }

    const NativeWorker = window.Worker;
    class AuditWorker extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        this.handler = null;
        this.kinds = new Map();
        this.addEventListener('message', (event) => {
          const reply = event.data;
          const kind = this.kinds.get(reply.id);
          this.kinds.delete(reply.id);
          if (kind === 'view') {
            harness.realViews += 1;
            this.deliver({ id: reply.id, result: true });
            return;
          }
          this.deliver(reply);
        });
      }
      get onmessage() { return this.handler; }
      set onmessage(fn) { this.handler = fn; }
      deliver(reply) {
        if (this.handler) this.handler({ data: reply });
      }
      postMessage(message, transfer) {
        const list = Array.isArray(transfer) ? transfer : [];
        if (message?.type === 'observe') {
          message.bitmap?.close?.();
          const id = message.id;
          const drowsy = harness.mode === 'drowsy';
          window.setTimeout(() => {
            this.deliver({
              id,
              result: {
                completed: { hands: true, objects: true },
                feedUsable: true,
                availability: { drowsiness: true, distraction: true, phoneUse: true, eating: true, drinking: true },
                positive: { drowsiness: drowsy, distraction: false, phoneUse: false, eating: false, drinking: false },
                confidence: 0.91,
                confidenceByBehavior: {},
                scoresByBehavior: { drowsiness: drowsy ? 0.92 : 0.11, distraction: 0.08, phoneUse: 0.02, eating: 0.01, drinking: 0.01 },
                telemetry: {
                  driverState: drowsy ? 'Drowsy' : 'Normal',
                  activeStates: [drowsy ? 'Drowsy' : 'Normal'],
                  ear: drowsy ? 0.14 : 0.315,
                  leftEar: 0.312,
                  rightEar: 0.318,
                  blinkRatePerMin: 14,
                  blinkCount: 2,
                  headPose: 'Forward',
                  detector: 'yolox',
                },
              },
            });
          }, 20);
          return;
        }
        if (message?.type === 'initialize' || message?.type === 'view') {
          this.kinds.set(message.id, message.type);
        }
        super.postMessage(message, list);
      }
    }
    window.Worker = AuditWorker;
  });
}

async function completeAdminTotpEnrollment(page, totpState) {
  await page.getByText('Connect authenticator').first().waitFor({ state: 'visible', timeout: 25_000 });
  // The heading renders before the setup key loads, and the key starts behind the QR code.
  const secret = page.locator('.admin-setup-method code');
  await secret.waitFor({ state: 'attached', timeout: 25_000 });
  if (!(await secret.isVisible())) {
    await page.locator('.admin-setup-method summary').click();
    await secret.waitFor({ state: 'visible', timeout: 5_000 });
  }
  const secretCode = (await secret.innerText()).trim();
  assert(/^[A-Z2-7]{16,}$/i.test(secretCode), 'Expected valid base32 TOTP setup secret');

  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: 'Verify code', level: 2 }).waitFor({ state: 'visible' });
  const code = await nextTotpCode(secretCode, totpState);
  await page.locator('#admin-enroll-otp').fill(code);
  await page.getByRole('button', { name: 'Verify' }).click();

  await page.getByRole('heading', { name: 'Save recovery codes', level: 2 }).waitFor({ state: 'visible', timeout: 20_000 });
  const recoveryCodes = await page.locator('.admin-recovery-list li').allInnerTexts();
  assert(recoveryCodes.length >= 6, `Expected recovery codes list, got ${recoveryCodes.length}`);
  await page.locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  return { secret: secretCode, recoveryCodes };
}

async function solveStepUpMfaIfVisible(dialog, secret, totpState) {
  const input = dialog.locator('input[id$="-otp"], #admin-challenge-otp, input[autocomplete="one-time-code"]');
  await input.first().waitFor({ state: 'visible', timeout: 15_000 });
  const code = await nextTotpCode(secret, totpState);
  await input.first().fill(code);
  await dialog.getByRole('button', { name: /^Verify/ }).click();
}

function buildFinalizedRichSessionPayloads({ accountId, sessionId, deviceId, keyId, dekBytes, startedAt }) {
  const captureTime = startedAt.toISOString();
  const makeItem = (body) => ({
    itemId: randomUUID(),
    sessionId,
    schemaVersion: 'local-item-1',
    versions: LIVE_VERSIONS,
    captureTime,
    ...body,
  });

  // 0..10s usable, 10s..12s deliberatePause, 12s..13s observationLoss, 13s..20s usable => 17s usable / 18s monitored = 0.944
  const intervals = [
    makeItem({
      kind: 'observationInterval',
      startMs: 0,
      endMs: 10_000,
      status: 'usable',
      reason: null,
      observableBehaviors: ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'],
    }),
    makeItem({
      kind: 'observationInterval',
      startMs: 10_000,
      endMs: 12_000,
      status: 'deliberatePause',
      reason: 'driverPaused',
      observableBehaviors: [],
    }),
    makeItem({
      kind: 'observationInterval',
      startMs: 12_000,
      endMs: 13_000,
      status: 'observationLoss',
      reason: 'lowLight',
      observableBehaviors: [],
    }),
    makeItem({
      kind: 'observationInterval',
      startMs: 13_000,
      endMs: 20_000,
      status: 'usable',
      reason: null,
      observableBehaviors: ['drowsiness', 'distraction', 'phoneUse', 'eating', 'drinking'],
    }),
  ];

  // Build exact 250ms slots for both usable windows [0, 10000) and [13000, 20000)
  const usableTicks = [];
  for (let t = 0; t < 10_000; t += 250) usableTicks.push(t);
  for (let t = 13_000; t < 20_000; t += 250) usableTicks.push(t);

  const scoreMap = {
    drowsiness: { code: 'drowsinessScore', fn: (t) => (t >= 3000 && t < 6000 ? 0.88 : 0.14) },
    distraction: { code: 'distractionScore', fn: () => 0.12 },
    phoneUse: { code: 'phoneUseScore', fn: () => 0.05 },
    eating: { code: 'eatingScore', fn: () => 0.03 },
    drinking: { code: 'drinkingScore', fn: () => 0.02 },
  };
  const measurements = [];
  for (const [, cfg] of Object.entries(scoreMap)) {
    for (let offset = 0; offset < usableTicks.length; offset += 40) {
      const slice = usableTicks.slice(offset, offset + 40);
      measurements.push(makeItem({
        kind: 'measurement',
        seriesVersion: 'local-live-what-if-series-v1',
        samples: slice.map((atMs) => ({ atMs, code: cfg.code, value: cfg.fn(atMs), unit: 'score' })),
      }));
    }
  }

  const detection = makeItem({
    kind: 'detection',
    behavior: 'drowsiness',
    startMs: 3000,
    endMs: 6000,
    confidence: 0.88,
    measurementRefs: [],
  });
  const incident = makeItem({
    kind: 'incident',
    startMs: 3000,
    endMs: 6000,
    detectionIds: [detection.itemId],
  });
  const warning = makeItem({
    kind: 'warning',
    incidentId: incident.itemId,
    detectionIds: [detection.itemId],
    level: 1,
    atMs: 4000,
  });
  const warningAck = makeItem({
    kind: 'warningAcknowledgment',
    warningId: warning.itemId,
    atMs: 5000,
  });
  const datasetRecords = [
    makeItem({
      kind: 'datasetRecord',
      atMs: 1000,
      behavior: 'Normal',
      ear: 0.312,
      headPose: 'Forward',
      confidence: 0.91,
      alert: 'OFF',
    }),
    makeItem({
      kind: 'datasetRecord',
      atMs: 4000,
      behavior: 'Drowsy',
      ear: 0.142,
      headPose: 'Down/Side',
      confidence: 0.88,
      alert: 'ON',
    }),
  ];

  const allItems = [
    ...intervals,
    ...measurements,
    detection,
    incident,
    warning,
    warningAck,
    ...datasetRecords,
  ];

  const syncItems = allItems.map((item) => {
    let endMs = null;
    if (item.kind === 'observationInterval' || item.kind === 'detection' || item.kind === 'incident') {
      endMs = item.endMs;
    } else if (item.kind === 'warning' || item.kind === 'warningAcknowledgment' || item.kind === 'datasetRecord') {
      endMs = item.atMs;
    }
    return {
      itemId: item.itemId,
      kind: item.kind,
      schemaVersion: 'local-item-1',
      versions: LIVE_VERSIONS,
      payload: encryptItemPayload({ ownerId: accountId, sessionId, deviceId, keyId, dekBytes, item }),
      endMs,
    };
  });

  return {
    syncItems,
    requiredItemIds: allItems.map((item) => item.itemId),
    incidentId: incident.itemId,
  };
}

async function main() {
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const tracker = new AuditTracker();
  const createdClerkUsers = [];
  const createdEmergencyAttemptIds = [];
  const teardownProblems = [];
  let browser = null;

  const revision = execFileSync('git', ['describe', '--always', '--dirty'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  log(`Starting RAFIQ local-live 45-touchpoint full audit (runId=${runId}, revision=${revision})`);

  try {
    // 0. Pre-flight DB & health/discovery verification
    const preflightDb = runMigratePython(`
import os, psycopg
url = os.environ["RAFIQ_MIGRATE_DATABASE_URL"].replace("postgresql+psycopg", "postgresql")
with psycopg.connect(url) as conn:
    admins = conn.execute("SELECT count(*) FROM rafiq_fixture.admin_principals").fetchone()[0]
    gates = conn.execute("SELECT count(*) FROM rafiq_fixture.admin_release_gates").fetchone()[0]
    alembic = conn.execute("SELECT version_num FROM rafiq_fixture.alembic_version").fetchone()[0]
    accepted = conn.execute("SELECT count(*) FROM rafiq_fixture.admin_emergency_delivery_events WHERE accepted_at IS NOT NULL AND created_at >= now() - interval '24 hours'").fetchone()[0]
    print(f"{alembic}|{admins}|{gates}|{accepted}")
`);
    const [alembicRev, adminCountStr, gateCountStr, baselineAcceptedStr] = preflightDb.split('|');
    assert(alembicRev === '0038_admin_telemetry_writers', `Expected migration 0038, got ${alembicRev}`);
    assert(Number(adminCountStr) === 0, `Refusing to run: admin_principals already has ${adminCountStr} rows`);
    assert(Number(gateCountStr) === 6, `Expected 6 seeded release gates, got ${gateCountStr}`);
    const baselineAccepted = Number(baselineAcceptedStr);

    const existingSinkUsers = await findClerkUsersByEmail('delivered@resend.dev');
    assert(existingSinkUsers.length === 0, 'Refusing to run: Clerk already has a user for delivered@resend.dev');

    // Health & OAuth/MCP discovery
    const webHealth = await fetch(`${WEB_ORIGIN}/healthz`);
    assert(webHealth.status === 200, `Web /healthz returned ${webHealth.status}`);
    const apiLive = await fetch(`${API_ORIGIN}/internal/livez`);
    assert(apiLive.status === 200, `API /internal/livez returned ${apiLive.status}`);
    const apiReady = await fetch(`${API_ORIGIN}/internal/readyz`);
    assert(apiReady.status === 200, `API /internal/readyz returned ${apiReady.status}`);
    const prm = await fetch(`${API_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    assert(prm.status === 200, `Protected resource metadata returned ${prm.status}`);
    const authMeta = await fetch(`${API_ORIGIN}/.well-known/oauth-authorization-server`);
    assert(authMeta.status === 200, `OAuth server metadata returned ${authMeta.status}`);
    const unauthMcp = await fetch(`${API_ORIGIN}/mcp`, { method: 'POST', body: '{}' });
    assert(unauthMcp.status === 401, `Unauth POST /mcp returned ${unauthMcp.status}`);
    assert((unauthMcp.headers.get('www-authenticate') || '').includes('resource_metadata='), 'Missing resource_metadata challenge');
    log('Pre-flight health, discovery, and DB checks passed.');

    // Provision synthetic Clerk users
    const password = `Audit!${randomBytes(8).toString('hex')}9`;
    const driverAEmail = `rafiq-audit-a-${runId}@example.com`;
    const driverAUser = await createSyntheticClerkUser(driverAEmail, password);
    createdClerkUsers.push({ id: driverAUser.id, kind: 'driver', email: driverAEmail });
    // Clerk accepts a fixed code for +clerk_test addresses, so driver B can use the real sign-in forms.
    const driverBEmail = `rafiq-audit-b-${runId}+clerk_test@example.com`;
    const driverBUser = await createSyntheticClerkUser(driverBEmail, password);
    createdClerkUsers.push({ id: driverBUser.id, kind: 'driver', email: driverBEmail });
    const driverSupportUser = await createSyntheticClerkUser('delivered@resend.dev', password);
    createdClerkUsers.push({ id: driverSupportUser.id, kind: 'driver', email: 'delivered@resend.dev' });
    const adminOwnerEmail = `rafiq-audit-owner-${runId}@example.com`;
    const adminOwnerUser = await createSyntheticClerkUser(adminOwnerEmail, password);
    createdClerkUsers.push({ id: adminOwnerUser.id, kind: 'admin', email: adminOwnerEmail });
    const adminStaffEmail = `rafiq-audit-staff-${runId}@example.com`;
    const adminStaffUser = await createSyntheticClerkUser(adminStaffEmail, password);
    createdClerkUsers.push({ id: adminStaffUser.id, kind: 'admin', email: adminStaffEmail });

    log('Provisioned 5 disposable synthetic Clerk users.');

    browser = await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    });

    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    await ctxA.grantPermissions(['camera', 'clipboard-read', 'clipboard-write'], { origin: WEB_ORIGIN });
    const pageA = await ctxA.newPage();
    tracker.attachPage(pageA, 'driverA');

    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageB = await ctxB.newPage();
    tracker.attachPage(pageB, 'driverB');

    const ctxSupport = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageSupport = await ctxSupport.newPage();
    tracker.attachPage(pageSupport, 'driverSupport');

    // ==================== J1 & J2 (P01-P08, D19-D22) ====================
    log('--- J1-J2: P01-P08 & D19-D22 ---');

    await pageA.goto(`${WEB_ORIGIN}/`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('link', { name: /Create account/i }).first().waitFor({ state: 'visible' });
    await pageA.getByRole('link', { name: /Sign in/i }).first().waitFor({ state: 'visible' });
    tracker.pass('P01', 'Public landing rendered Create account and Sign in');

    await pageA.goto(`${WEB_ORIGIN}/sign-up`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: /Create an account/i }).waitFor({ state: 'visible' });
    tracker.pass('P02', 'Sign-up route rendered');

    const recoveredPassword = `${randomBytes(18).toString('base64url')}aA1!`;
    // Recovery makes its browser a trusted device, and P03 needs a browser that Clerk has not seen.
    const ctxRecovery = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageRecovery = await ctxRecovery.newPage();
    tracker.attachPage(pageRecovery, 'recovery');
    await recoverPassword(pageRecovery, driverBEmail, recoveredPassword);
    await ctxRecovery.close();
    tracker.pass('P05', 'Recovery form accepted the emailed code and set a new password');

    await tracker.withAllowedConsole(/status of 422 .*\/v1\/client\/sign_ins/, async () => {
      await submitPasswordSignIn(pageB, driverBEmail, password);
      await pageB.getByText('Check your email and password, then try again.').waitFor({ state: 'visible', timeout: 20_000 });
    });
    await submitPasswordSignIn(pageB, driverBEmail, recoveredPassword);
    await pageB.getByRole('heading', { name: 'Verify your email' }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageB.getByRole('button', { name: 'Send verification code' }).click();
    await enterTestCode(pageB, 'Verification code', 'Verify email');
    await pageB.getByRole('heading', { name: 'Controlled-use onboarding' }).waitFor({ state: 'visible', timeout: 40_000 });
    tracker.pass('P03', 'A new browser asked for the emailed code and accepted it');
    tracker.pass('P04', 'Sign-in form refused the replaced password and accepted the new one');

    let jwtA = await signInPageWithTicket(pageA, driverAUser.id, '/sign-in');

    // Verify Clerk email verified status for P03 gate parity
    const acctPre = await apiJson('/account', jwtA);
    assert(acctPre.status === 200 && acctPre.data.verified === true, `Expected verified Clerk user, got ${acctPre.status}`);
    const accountIdA = acctPre.data.accountId;

    // Sign in driverB & driverSupport and onboard them via API so cross-driver / A07 checks are ready
    const jwtB = await getFreshJwt(pageB);
    const acctB = await apiJson('/account/controlled-use', jwtB, { method: 'PUT', body: { version: 'controlled-use-1', accepted: true } });
    assert(acctB.status === 200, `driverB onboarding failed: ${acctB.status}`);
    await park(pageB);

    const jwtSupport = await signInPageWithTicket(pageSupport, driverSupportUser.id, '/sign-in');
    const acctSupport = await apiJson('/account/controlled-use', jwtSupport, { method: 'PUT', body: { version: 'controlled-use-1', accepted: true } });
    assert(acctSupport.status === 200, `driverSupport onboarding failed: ${acctSupport.status}`);
    const supportAccountId = acctSupport.data.accountId;
    await park(pageSupport);

    // P06: Driver A controlled-use onboarding in browser UI
    await pageA.goto(`${WEB_ORIGIN}/account`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Controlled-use onboarding', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByLabel('I accept the current controlled-use conditions.').check();
    await pageA.getByRole('button', { name: 'Accept and continue' }).click();
    await pageA.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    tracker.pass('P06', 'Controlled-use conditions accepted in UI and entered Dashboard');

    // D19: Profile PATCH
    await pageA.goto(`${WEB_ORIGIN}/account/profile`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Profile', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.locator('#display-name').fill('Audit Driver A');
    await pageA.getByRole('button', { name: 'Save changes' }).click();
    await pageA.locator('.profile-status').filter({ hasText: 'Saved' }).first().waitFor({ state: 'visible', timeout: 15_000 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.locator('#display-name').waitFor({ state: 'visible', timeout: 25_000 });
    assert((await pageA.locator('#display-name').inputValue()) === 'Audit Driver A', 'D19 displayName did not persist after reload');
    tracker.pass('D19', 'Profile PATCH persisted across reload');

    // D20: Monitoring preferences PUT & D22: Recording consent enable
    await pageA.goto(`${WEB_ORIGIN}/account/monitoring`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Monitoring settings', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    const allowClipsBox = pageA.getByRole('checkbox', { name: 'Allow video-only incident clips' });
    await allowClipsBox.waitFor({ state: 'visible', timeout: 15_000 });
    await allowClipsBox.check();
    await pageA.getByRole('checkbox', { name: 'Drowsiness' }).check();
    await pageA.getByRole('switch', { name: 'Warning audio' }).check();
    await pageA.getByRole('radio', { name: 'Enhanced visibility' }).check();
    await pageA.getByRole('button', { name: 'Save' }).click();
    await pageA.getByRole('button', { name: 'Confirm recording' }).click();
    await pageA.getByText(/Monitoring preferences saved\.|Saved\. Changes apply to later sessions\./).waitFor({ state: 'visible', timeout: 15_000 });
    await pageA.getByText('Incident recording settings saved.').waitFor({ state: 'visible', timeout: 15_000 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.getByRole('radio', { name: 'Enhanced visibility' }).waitFor({ state: 'visible', timeout: 25_000 });
    assert(await pageA.getByRole('radio', { name: 'Enhanced visibility' }).isChecked(), 'D20 enhanced visibility did not persist');
    assert(await pageA.getByRole('switch', { name: 'Warning audio' }).isChecked(), 'D20 warning audio did not persist');
    tracker.pass('D20', 'Monitoring preferences PUT persisted across reload');

    // D22: Privacy retention + recording status check
    await pageA.goto(`${WEB_ORIGIN}/account/privacy`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Privacy', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('heading', { name: 'How long RAFIQ keeps data' }).waitFor({ state: 'visible' });
    for (const [data, duration] of [['Clip stored in RAFIQ', '7 days'], ['Session and incident details', '90 days']]) {
      const row = pageA.getByRole('row').filter({ hasText: data });
      assert((await row.innerText()).includes(duration), `D22 retention for ${data} is not ${duration}`);
    }
    const recordingStatus = pageA.locator('section[aria-labelledby="privacy-recording"] .pen-privacy-consent-head');
    await recordingStatus.filter({ hasText: 'Allowed for selected incidents' }).waitFor({ state: 'visible', timeout: 15_000 });
    tracker.pass('D22', 'Retention windows and enabled clip recording displayed');

    // D21: Emergency contacts CRUD + reorder + location consent
    await pageA.goto(`${WEB_ORIGIN}/account/emergency-contacts`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Emergency contacts', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    // Two contacts is the limit, so edit and remove a throwaway one first.
    await pageA.getByRole('button', { name: 'Add contact' }).click();
    await pageA.locator('#emergency-name').fill('Draft Contact');
    await pageA.locator('#emergency-email').fill('draft-contact@example.com');
    await pageA.getByRole('button', { name: 'Save contact' }).click();
    await pageA.getByRole('button', { name: 'Edit Draft Contact' }).click({ timeout: 15_000 });
    await pageA.locator('#emergency-name').fill('Edited Contact');
    await pageA.getByRole('button', { name: 'Save changes' }).click();
    await pageA.getByRole('button', { name: 'Remove Edited Contact' }).click({ timeout: 15_000 });
    await pageA.getByRole('alertdialog').getByRole('button', { name: 'Remove contact' }).click();
    await pageA.getByText('draft-contact@example.com').waitFor({ state: 'detached', timeout: 15_000 });

    await pageA.getByRole('button', { name: 'Add contact' }).click();
    await pageA.locator('#emergency-name').fill('Allowed Sink');
    await pageA.locator('#emergency-email').fill('delivered@resend.dev');
    await pageA.getByRole('button', { name: 'Save contact' }).click();
    await pageA.getByText('delivered@resend.dev').waitFor({ state: 'visible', timeout: 15_000 });

    await pageA.getByRole('button', { name: 'Add contact' }).click();
    await pageA.locator('#emergency-name').fill('Blocked Sink');
    await pageA.locator('#emergency-email').fill('not-allowlisted@example.com');
    await pageA.getByRole('button', { name: 'Save contact' }).click();
    await pageA.getByText('not-allowlisted@example.com').waitFor({ state: 'visible', timeout: 15_000 });

    // End with the blocked contact first, so X01 proves that only the allowlist excludes it.
    await pageA.getByRole('button', { name: 'Move down Allowed Sink' }).click();
    await pageA.getByRole('button', { name: 'Move up Allowed Sink' }).waitFor({ state: 'visible', timeout: 15_000 });
    await pageA.getByRole('button', { name: 'Move up Allowed Sink' }).click();
    await pageA.getByRole('button', { name: 'Move down Allowed Sink' }).click({ timeout: 15_000 });
    await pageA.getByRole('button', { name: 'Move up Allowed Sink' }).waitFor({ state: 'visible', timeout: 15_000 });

    // Toggle location consent (controlled async switch — wait for server confirmation)
    const locSwitch = pageA.getByLabel('Share precise location with emergency contacts');
    await locSwitch.click();
    await pageA.getByText('Location sharing saved on.', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.getByText('delivered@resend.dev').waitFor({ state: 'visible', timeout: 25_000 });
    assert(await pageA.getByLabel('Share precise location with emergency contacts').isChecked(), 'D21 location consent did not persist');
    assert(await pageA.getByRole('button', { name: 'Move up Allowed Sink' }).isVisible(), 'D21 contact order did not persist');
    tracker.pass('D21', 'Emergency contacts CRUD, reorder, and location consent persisted');

    // P08: Unavailable link check (nonexistent session detail returns unavailable state)
    await tracker.withAllowedConsole(/404|Failed to load resource/, async () => {
      await pageA.goto(`${WEB_ORIGIN}/account/detail?session=00000000-0000-4000-8000-000000000000`, { waitUntil: 'domcontentloaded' });
      await pageA.getByRole('heading', { name: 'Unavailable link', level: 1 }).waitFor({ state: 'visible', timeout: 20_000 });
      await pageA.getByText('This item is unavailable.').waitFor({ state: 'visible', timeout: 10_000 });
    });
    tracker.pass('P08', 'Unavailable private link shows safe unavailable message');

    // ==================== J3 (D01-D03, D05, D10-D11) ====================
    log('--- J3: D01-D03, D05, D10-D11 ---');

    // D01 initial state
    await pageA.goto(`${WEB_ORIGIN}/account/dashboard`, { waitUntil: 'domcontentloaded' });
    await pageA.getByText('No sessions yet.').waitFor({ state: 'visible', timeout: 25_000 });

    // D02 real browser readiness check (no worker mock)
    await pageA.goto(`${WEB_ORIGIN}/account/readiness`, { waitUntil: 'domcontentloaded' });
    await pageA.getByText('Monitoring files verified.').waitFor({ state: 'visible', timeout: 30_000 });
    await pageA.getByText('Monitoring initialized on this device.').waitFor({ state: 'visible', timeout: 45_000 });
    await pageA.getByText('Driver-bound key ready and wrapped.').waitFor({ state: 'visible', timeout: 20_000 });
    await pageA.getByRole('button', { name: 'Enable camera' }).click();
    await pageA.locator('#camera-view-state').waitFor({ state: 'visible', timeout: 15_000 });
    tracker.pass('D02', 'Readiness verified cpu-v1 assets, WASM initialization, camera permission, and wrapped device key');

    // D02 -> D03 -> D05 live browser session against real FastAPI + Supabase using headless camera/worker canvas shim
    await park(pageA);
    const ctxLiveCam = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctxLiveCam.grantPermissions(['camera'], { origin: WEB_ORIGIN });
    const pageCam = await ctxLiveCam.newPage();
    tracker.attachPage(pageCam, 'driverA-cam');
    await installHeadlessCameraHarness(pageCam);
    await signInPageWithTicket(pageCam, driverAUser.id, '/sign-in');
    await pageCam.goto(`${WEB_ORIGIN}/account/readiness`, { waitUntil: 'domcontentloaded' });
    await pageCam.getByText('Monitoring initialized on this device.').waitFor({ state: 'visible', timeout: 45_000 });
    await pageCam.getByText('Driver-bound key ready and wrapped.').waitFor({ state: 'visible', timeout: 20_000 });
    await pageCam.getByRole('button', { name: 'Enable camera' }).click();
    await pageCam.locator('#camera-view-state').filter({ hasText: 'Camera view is usable.' }).waitFor({ state: 'visible', timeout: 20_000 });
    await pageCam.locator('button.start-session[aria-disabled="false"]').waitFor({ state: 'visible', timeout: 15_000 });
    const committedSync = expectResponse(pageCam, 'PUT', /\/sessions\/[0-9a-f-]+\/sync$/, {
      body: ({ receipts }) => receipts.some((receipt) => receipt.status === 'committed'),
    });
    await pageCam.locator('button.start-session').click();
    await pageCam.waitForURL(/\/account\/session\?session=/, { timeout: 25_000 });
    await pageCam.getByRole('heading', { name: 'Live driver telemetry' }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageCam.locator('.live-telemetry[data-driver-state="Normal"]').waitFor({ state: 'visible', timeout: 20_000 });
    await sleep(3500); // record >= 2.5s usable observationInterval + live What-If series
    await committedSync;
    tracker.pass('D03', 'Live monitoring session admitted, telemetry active, encrypted records committed during the session');

    await pageCam.getByRole('button', { name: 'End session' }).click();
    await pageCam.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
    await pageCam.waitForURL(/\/account\/summary\?session=/, { timeout: 35_000 });
    await pageCam.getByRole('heading', { name: /Session ended/i }).waitFor({ state: 'visible', timeout: 20_000 });
    // Nothing here calls the API: ending the session must be enough to get its analytics from the live R worker.
    await pageCam.getByRole('link', { name: 'Open session details' }).click({ timeout: 90_000 });
    await pageCam.waitForURL(/\/account\/detail\?session=/, { timeout: 25_000 });
    await pageCam.getByRole('region', { name: 'Full-session metrics' }).waitFor({ state: 'visible', timeout: 25_000 });
    tracker.pass('D05', 'Live browser session ended cleanly, and its R analytics started and opened from D05');
    await ctxLiveCam.close();

    // Also create deterministic rich sessionA with encrypted sync batch + What-If series + incident + datasetRecord + WebM clip
    await pageA.goto(`${WEB_ORIGIN}/account/profile`, { waitUntil: 'domcontentloaded' });
    jwtA = await getFreshJwt(pageA);
    const sessionA = randomUUID();
    const deviceA = randomUUID();
    const keyIdA = randomUUID();
    const dekA = randomBytes(32);
    const consentState = await apiJson('/recording-consent', jwtA);
    assert(consentState.status === 200 && consentState.data.settings.enabled, 'Expected recording consent enabled');

    const storeKeyRes = await apiJson(`/devices/${deviceA}/key`, jwtA, {
      method: 'PUT',
      body: {
        keyId: keyIdA,
        deviceId: deviceA,
        keyVersion: 'wrap-1',
        algorithm: 'aes-kw-fixture',
        wrappedKey: wrapDek(dekA),
      },
    });
    assert(storeKeyRes.status === 200, `storeDeviceBoundKey failed (${storeKeyRes.status}): ${storeKeyRes.text}`);

    const startedAt = new Date(Date.now() - 25_000);
    const endedAt = new Date(startedAt.getTime() + 20_000);
    const admitA = await apiJson(`/sessions/${sessionA}`, jwtA, {
      method: 'PUT',
      body: {
        deviceId: deviceA,
        startedAt: startedAt.toISOString(),
        versions: LIVE_VERSIONS,
        readiness: {
          cameraReady: true,
          assetsReady: true,
          stationary: true,
          recordingDecision: 'granted',
          operatingMode: 'stationary',
          supervisorDelegated: false,
        },
        consentRevision: consentState.data.revision,
        monitoringTabId: randomUUID(),
      },
    });
    assert(admitA.status === 201, `startSession failed (${admitA.status}): ${admitA.text}`);

    const richPayload = buildFinalizedRichSessionPayloads({
      accountId: accountIdA,
      sessionId: sessionA,
      deviceId: deviceA,
      keyId: keyIdA,
      dekBytes: dekA,
      startedAt,
    });
    const syncRes = await apiJson(`/sessions/${sessionA}/sync`, jwtA, {
      method: 'PUT',
      body: { keyId: keyIdA, ending: true, items: richPayload.syncItems },
    });
    assert(syncRes.status === 200, `syncSessionItems failed (${syncRes.status}): ${syncRes.text}`);
    assert(
      syncRes.data.receipts.every((r) => r.status === 'committed' || r.status === 'duplicate'),
      `Unexpected sync receipt statuses: ${JSON.stringify(syncRes.data.receipts)}`,
    );

    const regIncRes = await apiJson(`/sessions/${sessionA}/incidents/${richPayload.incidentId}?behaviors=drowsiness&startMs=3000`, jwtA, {
      method: 'PUT',
    });
    assert(regIncRes.status === 200, `registerIncident failed (${regIncRes.status})`);

    // Register & upload WebM clip BEFORE finalizing (or within capture window)
    const clipIdA = randomUUID();
    const webmBytes = buildValidWebm(4000);
    const regClip = await apiJson(`/clips/${clipIdA}`, jwtA, {
      method: 'PUT',
      body: {
        incidentId: richPayload.incidentId,
        consentRevision: consentState.data.revision,
        capturedAt: new Date(startedAt.getTime() + 5000).toISOString(),
        durationMs: 4000,
        byteLength: webmBytes.length,
        truncated: false,
      },
    });
    assert(regClip.status === 201 || regClip.status === 200, `registerClip failed (${regClip.status}): ${regClip.text}`);

    const uploadRes = await fetch(`${API_BASE}/clips/${clipIdA}/content`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${jwtA}`,
        'Content-Type': 'video/webm',
      },
      body: webmBytes,
    });
    assert(uploadRes.status === 200, `uploadClip failed (${uploadRes.status}): ${await uploadRes.text()}`);

    const finalizeA = await apiJson(`/sessions/${sessionA}/finalization`, jwtA, {
      method: 'PUT',
      body: {
        kind: 'normal',
        endedAt: endedAt.toISOString(),
        elapsedMs: 20_000,
        requiredItemIds: richPayload.requiredItemIds,
      },
    });
    assert(finalizeA.status === 200, `finalizeSession failed (${finalizeA.status}): ${finalizeA.text}`);

    // Trigger analytics job on sessionA and wait for live R worker
    const startAnalytic = await apiJson(`/sessions/${sessionA}/analytics`, jwtA, {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      body: { schemaVersion: 1 },
    });
    assert(startAnalytic.status === 200 || startAnalytic.status === 202, `startAnalytics failed (${startAnalytic.status})`);

    // D10 -> D11 clip library, 206 byte-range playback, Driver B 404 isolation, and UI delete withdrawal
    await pageA.goto(`${WEB_ORIGIN}/account/clips`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Clips', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('link', { name: /Open clip/i }).first().waitFor({ state: 'visible', timeout: 25_000 });
    tracker.pass('D10', 'Clips library lists consented WebM clip uploaded to Supabase Storage');

    await pageA.getByRole('link', { name: /Open clip/i }).first().click();
    await pageA.waitForURL(/\/account\/replay\?clip=/, { timeout: 20_000 });
    await pageA.getByRole('heading', { name: 'Clip replay', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });

    const rangeRes = await fetch(`${API_BASE}/clips/${clipIdA}/content`, {
      headers: { Authorization: `Bearer ${await getFreshJwt(pageA)}`, Range: 'bytes=0-15' },
    });
    assert(rangeRes.status === 206, `Expected 206 Partial Content for clip range, got ${rangeRes.status}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert(rangeBuf.equals(webmBytes.subarray(0, 16)), '206 range bytes did not match uploaded WebM prefix');

    await pageB.goto(`${WEB_ORIGIN}/account/profile`, { waitUntil: 'domcontentloaded' });
    const crossClip = await apiJson(`/clips/${clipIdA}/playback`, await getFreshJwt(pageB));
    await park(pageB);
    assert(crossClip.status === 404, `Expected Driver B 404 on clip playback, got ${crossClip.status}`);

    // Delete clip via D11 UI and verify immediate withdrawal
    await pageA.getByRole('button', { name: 'Delete clip' }).click();
    const delClipDialog = pageA.getByRole('alertdialog');
    await delClipDialog.waitFor({ state: 'visible', timeout: 15_000 });
    await delClipDialog.getByRole('button', { name: 'Delete clip' }).click();
    await pageA.waitForURL(/\/account\/clips/, { timeout: 25_000 });
    const afterDel = await apiJson(`/clips/${clipIdA}/playback`, await getFreshJwt(pageA));
    assert(afterDel.status === 404, `Expected 404 after clip deletion, got ${afterDel.status}`);
    tracker.pass('D11', '206 byte-range playback, Driver B 404 isolation, and UI clip deletion withdrawal passed');

    // ==================== J4 (D06-D09, D12-D16) ====================
    log('--- J4: D01 KPIs, D06-D09, D12-D16 ---');

    // Poll until live R worker finishes sessionA analytics
    let analyticsReady = false;
    for (let i = 0; i < 45; i += 1) {
      const check = await apiJson(`/sessions/${sessionA}/analytics`, await getFreshJwt(pageA));
      if (check.status === 200 && check.data?.state === 'ready') {
        analyticsReady = true;
        break;
      }
      await sleep(1000);
    }
    assert(analyticsReady, 'Live R worker did not complete sessionA analytics within 45s');

    // D01 live KPIs & timeline
    await pageA.goto(`${WEB_ORIGIN}/account/dashboard`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('region', { name: 'Full-session metrics' }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByText('Observation coverage').waitFor({ state: 'visible' });
    await pageA.getByRole('heading', { name: 'Session timeline', level: 2 }).waitFor({ state: 'visible', timeout: 25_000 });
    tracker.pass('D01', 'Dashboard rendered live R session KPIs and timeline');

    // D06 Sessions + pagination check
    await pageA.goto(`${WEB_ORIGIN}/account/sessions`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Sessions', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('link', { name: 'View details' }).first().waitFor({ state: 'visible', timeout: 20_000 });
    const page1 = await apiJson('/sessions?limit=1', await getFreshJwt(pageA));
    assert(page1.status === 200 && page1.data.items.length === 1 && page1.data.nextCursor, 'Expected cursor pagination on /sessions?limit=1');
    const page2 = await apiJson(`/sessions?limit=1&cursor=${encodeURIComponent(page1.data.nextCursor)}`, await getFreshJwt(pageA));
    assert(page2.status === 200 && page2.data.items.length === 1 && page2.data.items[0].sessionId !== page1.data.items[0].sessionId, 'Page 2 session mismatch');
    tracker.pass('D06', 'Sessions list rendered and cursor pagination verified');

    // D07: Session detail, confidence distributions, CSV export
    await pageA.goto(`${WEB_ORIGIN}/account/detail?session=${sessionA}`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('region', { name: 'Full-session metrics' }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('region', { name: 'Confidence score distributions', exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
    const csvDownloadPromise = pageA.waitForEvent('download', { timeout: 25_000 });
    await pageA.getByRole('button', { name: 'Download session CSV' }).click();
    const csvDownload = await csvDownloadPromise;
    const csvPath = await csvDownload.path();
    const csvText = readFileSync(csvPath, 'utf8');
    assert(csvText.startsWith('Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert'), 'Unexpected session CSV header');
    assert(csvText.includes(sessionA), 'Session CSV missing sessionA ID');
    await pageB.goto(`${WEB_ORIGIN}/account/profile`, { waitUntil: 'domcontentloaded' });
    const crossCsv = await apiJson(`/sessions/${sessionA}/export`, await getFreshJwt(pageB));
    assert(crossCsv.status === 404, `Expected Driver B 404 on CSV export, got ${crossCsv.status}`);
    await ctxB.close();
    tracker.pass('D07', 'Session Detail R analytics, confidence distributions, and CSV export passed');

    // D09: Personal Overview live R job
    await pageA.goto(`${WEB_ORIGIN}/account/overview`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Personal Overview', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByText('Completed sessions', { exact: false }).first().waitFor({ state: 'visible', timeout: 45_000 });
    tracker.pass('D09', 'Personal Overview live R job completed and rendered');

    // D12 -> D13: What-If live replay on created sessionA
    await pageA.goto(`${WEB_ORIGIN}/account/what-if?sessionId=${sessionA}`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'What-If', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('button', { name: 'Run simulation' }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('button', { name: 'Run simulation' }).click();
    await pageA.waitForURL(/\/account\/what-if\?runId=/, { timeout: 25_000 });
    await pageA.getByText('Recorded baseline').first().waitFor({ state: 'visible', timeout: 45_000 });
    await pageA.getByText('Simulated result').first().waitFor({ state: 'visible', timeout: 15_000 });
    tracker.pass('D12', 'What-If selected live camera-format session and submitted simulation');
    tracker.pass('D13', 'What-If result rendered Recorded baseline vs Simulated result from R worker');

    // D14 -> D15: Experiment Studio live R run + aggregate JSON download
    await pageA.goto(`${WEB_ORIGIN}/account/studio`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Experiment Studio', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    const datasetSelect = pageA.locator('#study-dataset');
    await datasetSelect.waitFor({ state: 'visible', timeout: 20_000 });
    const datasetOptions = await datasetSelect.locator('option').evaluateAll((opts) => opts.map((o) => o.value).filter(Boolean));
    assert(datasetOptions.length >= 1, 'Expected at least 1 study dataset in D14');
    await datasetSelect.selectOption(datasetOptions[0]);
    const cond1 = pageA.getByLabel('First condition');
    const cond2 = pageA.getByLabel('Second condition');
    const condOpts = await cond1.locator('option').evaluateAll((opts) => opts.map((o) => o.value).filter(Boolean));
    assert(condOpts.length >= 2, 'Expected at least 2 condition options in D14');
    await cond1.selectOption(condOpts[0]);
    await cond2.selectOption(condOpts[1]);
    await pageA.getByRole('button', { name: 'Run study' }).click();
    await pageA.waitForURL(/\/account\/studio\?studyId=/, { timeout: 25_000 });
    tracker.pass('D14', 'Experiment Studio submitted predefined R study');

    await pageA.getByRole('button', { name: 'Export aggregate' }).waitFor({ state: 'visible', timeout: 45_000 });
    const aggDownloadPromise = pageA.waitForEvent('download', { timeout: 25_000 });
    await pageA.getByRole('button', { name: 'Export aggregate' }).click();
    const aggDownload = await aggDownloadPromise;
    const aggJson = JSON.parse(readFileSync(await aggDownload.path(), 'utf8'));
    assert(aggJson.format === 'rafiq-studio-aggregate-json-v1', `Unexpected Studio aggregate format: ${aggJson.format}`);
    tracker.pass('D15', 'Study result rendered R inference and exported rafiq-studio-aggregate-json-v1 JSON');

    // D16: Benchmark live read
    await pageA.goto(`${WEB_ORIGIN}/account/benchmark`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Benchmark', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByText('synthetic-controlled-release-v1', { exact: false }).first().waitFor({ state: 'visible', timeout: 20_000 });
    await pageA.getByRole('heading', { name: 'Confusion counts' }).first().waitFor({ state: 'visible' });
    tracker.pass('D16', 'Benchmark displayed synthetic-controlled-release-v1 metrics and confusion counts');

    // ==================== J5 (D04, X01) ====================
    log('--- J5: D04 Supervised Emergency & X01 Live Resend ---');

    // Admit a supervised session using live camera harness so D04 UI renders in /account/session
    await park(pageA);
    const ctxSupCam = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctxSupCam.grantPermissions(['camera'], { origin: WEB_ORIGIN });
    const pageSup = await ctxSupCam.newPage();
    tracker.attachPage(pageSup, 'driverA-supervised');
    traceEmergencyRequests(pageSup);
    allowPendingIncidentClips(pageSup, tracker);
    await installHeadlessCameraHarness(pageSup);
    await signInPageWithTicket(pageSup, driverAUser.id, '/sign-in');
    await pageSup.goto(`${WEB_ORIGIN}/account/readiness`, { waitUntil: 'domcontentloaded' });
    await pageSup.getByText('Monitoring initialized on this device.').waitFor({ state: 'visible', timeout: 45_000 });
    await pageSup.getByText('Driver-bound key ready and wrapped.').waitFor({ state: 'visible', timeout: 20_000 });
    await pageSup.getByRole('radio', { name: 'Supervised (live Emergency Mode)' }).check();
    await pageSup.getByRole('button', { name: 'Authorize supervisor' }).click();
    await pageSup.getByText('Supervisor authorized for this session.').waitFor({ state: 'visible' });
    await pageSup.getByRole('button', { name: 'Enable camera' }).click();
    await pageSup.locator('#camera-view-state').filter({ hasText: 'Camera view is usable.' }).waitFor({ state: 'visible', timeout: 20_000 });
    await pageSup.locator('button.start-session[aria-disabled="false"]').waitFor({ state: 'visible', timeout: 15_000 });

    let capturedAdmitBody = null;
    pageSup.on('request', (req) => {
      if (req.method() === 'PUT' && /\/api\/v1\/sessions\/[0-9a-f-]+$/.test(req.url())) {
        try { capturedAdmitBody = JSON.parse(req.postData() || '{}'); } catch { /* ignore */ }
      }
    });
    await pageSup.locator('button.start-session').click();
    await pageSup.waitForURL(/\/account\/session\?session=/, { timeout: 25_000 });
    await pageSup.getByRole('heading', { name: 'Emergency Mode' }).waitFor({ state: 'visible', timeout: 20_000 });
    const supSessionId = new URL(pageSup.url()).searchParams.get('session');
    const supTabId = capturedAdmitBody?.monitoringTabId;
    assert(supSessionId && supTabId, 'Failed to capture supervised session ID and monitoringTabId');

    // Sustained synthetic drowsiness starts the real countdown, which the driver cancels before any contact.
    const countdownStarted = expectResponse(pageSup, 'PUT', /\/emergency\/sequences\/[0-9a-f-]+$/);
    const countdownInvalidated = expectResponse(pageSup, 'PUT', /\/emergency\/sequences\/[0-9a-f-]+\/invalidation$/, { status: 204 });
    await openCountdown(pageSup);
    const started = await countdownStarted;
    await started.finished();
    log(`Emergency sequence start took ${Math.round(started.request().timing().responseEnd)} ms`);
    await pageSup.getByRole('button', { name: 'Cancel contact alert' }).click();
    await pageSup.getByText('Contact alert canceled.').first().waitFor({ state: 'visible', timeout: 10_000 });
    await countdownInvalidated;
    await pageSup.evaluate(() => { window.__auditVisionHarness.mode = 'normal'; });
    tracker.pass('D04', 'Sustained drowsiness opened the live countdown, and cancellation invalidated it on the server');

    // X01 refusals, posted as the active tab so each has a positive control
    const jwtSup = await getFreshJwt(pageSup);
    const emergencySettings = await apiJson('/emergency/settings', jwtSup);
    assert(emergencySettings.status === 200, 'Failed to read emergency settings');
    const allowedContact = emergencySettings.data.contacts.find((c) => c.email === 'delivered@resend.dev');
    const blockedContact = emergencySettings.data.contacts.find((c) => c.email === 'not-allowlisted@example.com');
    assert(allowedContact && blockedContact, 'Expected both contacts in emergency settings');
    assert(emergencySettings.data.contacts[0] === blockedContact, 'Expected the blocked contact to be first in order');

    const seqId = randomUUID();
    const emergencyIncidentId = randomUUID();
    const beginSeq = await apiJson(`/sessions/${supSessionId}/emergency/sequences/${seqId}`, jwtSup, {
      method: 'PUT',
      body: { monitoringTabId: supTabId, incidentId: emergencyIncidentId },
    });
    assert(beginSeq.status === 200 && beginSeq.data.state === 'active', `beginEmergencySequence failed (${beginSeq.status}): ${beginSeq.text}`);
    const countdownStartedAt = beginSeq.data.countdownStartedAt;

    const confirmContact = async (contact) => apiJson(`/sessions/${supSessionId}/emergency/confirmation`, await getFreshJwt(pageSup), {
      method: 'POST',
      body: {
        monitoringTabId: supTabId,
        sequenceId: seqId,
        contactId: contact.contactId,
        destinationVersion: contact.destinationVersion,
        channel: 'email',
        countdownStartedAt,
      },
    });
    // The same request succeeds once the window closes, so this refusal comes from the window.
    const earlyConfirm = await confirmContact(allowedContact);
    assert(Date.now() - Date.parse(countdownStartedAt) < 15_000, 'Early confirmation was sent after the cancellation window');
    assert(earlyConfirm.status === 409, `Expected 409 inside the cancellation window, got ${earlyConfirm.status}`);

    log('Waiting 16s for Emergency Mode 15s cancellation window...');
    await sleep(16_000);

    // 1. Fail-closed check: the first contact in order is excluded only because it is not allowlisted
    const blockedConfirm = await confirmContact(blockedContact);
    assert(blockedConfirm.status === 409, `Expected fail-closed 409 for unapproved contact, got ${blockedConfirm.status}`);

    // 2. Positive control: the next contact can be confirmed. Nothing is sent, and the sequence is closed
    const allowedConfirm = await confirmContact(allowedContact);
    assert(allowedConfirm.status === 200 && allowedConfirm.data.challenge, `Allowlisted contact was refused (${allowedConfirm.status}): ${allowedConfirm.text}`);
    const closed = await apiJson(`/sessions/${supSessionId}/emergency/sequences/${seqId}/invalidation`, await getFreshJwt(pageSup), {
      method: 'PUT',
      body: { monitoringTabId: supTabId, reason: 'canceled' },
    });
    assert(closed.status < 300, `Could not close the X01 control sequence (${closed.status}): ${closed.text}`);

    // 3. The app runs a full countdown, confirms from the active tab and dispatches through live Resend by itself
    const appSequence = expectResponse(pageSup, 'PUT', /\/emergency\/sequences\/[0-9a-f-]{36}$/, { timeout: 120_000 });
    await openCountdown(pageSup);
    const appSequenceId = new URL((await appSequence).url()).pathname.split('/').at(-1);
    await pageSup.getByText('Contact 2 · Email · Accepted').first().waitFor({ state: 'visible', timeout: 90_000 });
    // Read the saved outcome: the browser may stop waiting for a dispatch that the server has accepted.
    const outcome = await apiJson(`/sessions/${supSessionId}/emergency/sequences/${appSequenceId}`, await getFreshJwt(pageSup));
    assert(outcome.status === 200 && outcome.data.attempts.length === 1, `Expected one saved attempt (${outcome.status}): ${outcome.text}`);
    const [dispatch] = outcome.data.attempts;
    createdEmergencyAttemptIds.push(dispatch.attemptId);
    assert(dispatch.state === 'accepted' && dispatch.contactOrder === 2, `Expected contact 2 to be accepted, got contact ${dispatch.contactOrder} ${dispatch.state}`);
    await pageSup.evaluate(() => { window.__auditVisionHarness.mode = 'normal'; });

    // End supervised session in UI right away, then verify persisted resend_message_id and D08 on D07
    await pageSup.getByRole('button', { name: 'End session' }).click();
    await pageSup.getByRole('dialog').getByRole('button', { name: 'End session' }).click();
    await pageSup.waitForURL(/\/account\/summary\?session=/, { timeout: 35_000 });

    const resendMessageId = runMigratePython(`
import os, psycopg
url = os.environ["RAFIQ_MIGRATE_DATABASE_URL"].replace("postgresql+psycopg", "postgresql")
with psycopg.connect(url) as conn:
    row = conn.execute("SELECT resend_message_id FROM rafiq_fixture.emergency_attempts WHERE id = %s", (${JSON.stringify(dispatch.attemptId)},)).fetchone()
    print(row[0] or "")
`);
    assert(resendMessageId.length > 0, 'Expected non-null persisted resend_message_id in emergency_attempts');
    tracker.pass('X01', `The app skipped the unapproved first contact and dispatched to the allowlisted one (202 accepted, resend_message_id=${resendMessageId})`);

    await pageSup.goto(`${WEB_ORIGIN}/account/detail?session=${supSessionId}`, { waitUntil: 'domcontentloaded' });
    await pageSup.locator('.timeline-marker-emergency').first().waitFor({ state: 'visible', timeout: 25_000 });
    // The canceled countdowns have markers too, and the dispatched one is the latest.
    await pageSup.locator('.timeline-marker-emergency').last().click();
    await pageSup.getByRole('heading', { name: /Emergency Mode details/i }).waitFor({ state: 'visible', timeout: 15_000 });
    await pageSup.getByText('Email · Accepted', { exact: false }).first().waitFor({ state: 'visible', timeout: 15_000 });
    tracker.pass('D08', 'Session Detail D08 Emergency Mode alert panel rendered Email · Accepted outcome');
    await ctxSupCam.close();

    // ==================== J6 (D17-D18, D23-D24, X02) ====================
    log('--- J6: D23-D24, X02 MCP Reference Client, D17-D18 PDF/Word Parity ---');

    await pageA.goto(`${WEB_ORIGIN}/account/connections`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Connections', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    const gallery = pageA.getByRole('region', { name: 'Local MCP Client Gallery' });
    await gallery.waitFor({ state: 'visible', timeout: 15_000 });
    await gallery.getByRole('tab', { name: 'Cursor' }).click();
    await gallery.getByRole('tab', { name: 'Claude Desktop' }).click();
    tracker.pass('D23', 'Connections rendered Local MCP Client Gallery and active grants view');

    // Run unmodified ops/validation/mcp_reference_client.py against live /mcp
    const mcpProc = spawn(
      'python',
      [
        join(REPO_ROOT, 'ops/validation/mcp_reference_client.py'),
        '--endpoint', `${API_ORIGIN}/mcp`,
        '--print-url',
        '--exercise-reads',
        '--exercise-report', sessionA,
        '--submit-report',
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let mcpStdout = '';
    let mcpStderr = '';
    let authUrl = '';
    const authUrlPromise = new Promise((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => rejectUrl(new Error('Timed out waiting for mcp_reference_client.py authorization URL')), 25_000);
      mcpProc.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        mcpStdout += text;
        const match = text.match(/https?:\/\/127\.0\.0\.1:8000\/oauth\/authorize\S+/);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[0]);
        }
      });
      mcpProc.stderr.on('data', (chunk) => { mcpStderr += chunk.toString('utf8'); });
      mcpProc.on('exit', (code) => {
        if (!authUrl) {
          clearTimeout(timer);
          rejectUrl(new Error(`mcp_reference_client.py exited early (${code}): ${mcpStderr}`));
        }
      });
    });

    authUrl = await authUrlPromise;
    await pageA.goto(authUrl, { waitUntil: 'domcontentloaded' });
    await pageA.waitForURL(/\/account\/mcp-authorize\?ticket=/, { timeout: 25_000 });
    await pageA.getByRole('heading', { name: 'MCP authorization', level: 1 }).waitFor({ state: 'visible', timeout: 20_000 });
    for (const permission of ['Read driving data', 'Author reports']) {
      const choice = pageA.getByRole('checkbox', { name: permission });
      assert(!(await choice.isChecked()), `D24 preselected the ${permission} grant`);
      await choice.check();
    }
    await pageA.getByRole('button', { name: 'Allow selected' }).click();
    const returnClientBtn = pageA.getByRole('button', { name: /^Return to /i });
    await returnClientBtn.waitFor({ state: 'visible', timeout: 20_000 });
    tracker.pass('D24', 'MCP authorization approved scopes and completed return flow');

    const mcpExitPromise = new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => rejectExit(new Error('Timed out waiting for mcp_reference_client.py completion')), 60_000);
      mcpProc.on('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          rejectExit(new Error(`mcp_reference_client.py failed (${code}):\nSTDOUT:\n${mcpStdout}\nSTDERR:\n${mcpStderr}`));
        } else {
          resolveExit();
        }
      });
    });

    await Promise.all([
      returnClientBtn.click(),
      mcpExitPromise,
    ]);
    const publishedMatch = mcpStdout.match(/Published job:\s*([0-9a-f-]{36})/i);
    assert(publishedMatch, `Could not parse Published job ID from mcp_reference_client.py output:\n${mcpStdout}`);
    const publishedJobId = publishedMatch[1];
    tracker.pass('X02', `Unmodified mcp_reference_client.py published report job ${publishedJobId}`);

    // D17 -> D18 Reports list & PDF/Word export parity
    await pageA.goto(`${WEB_ORIGIN}/account/reports`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Reports', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageA.getByRole('link', { name: /Review report/i }).first().waitFor({ state: 'visible', timeout: 30_000 });
    tracker.pass('D17', 'Reports list displayed ready authored report');

    await pageA.getByRole('link', { name: /Review report/i }).first().click();
    await pageA.waitForURL(/\/account\/report\?id=/, { timeout: 20_000 });
    await pageA.getByRole('heading', { name: 'Findings', level: 3 }).waitFor({ state: 'visible', timeout: 25_000 });
    const reportTitle = (await pageA.locator('.report-header h2, .report-title, h2').first().innerText()).trim();
    const findingClaims = await pageA.locator('.report-finding h4').allInnerTexts();
    assert(findingClaims.length >= 1, 'Expected at least 1 finding claim on D18');

    // Trigger PDF & Word exports and download both
    await pageA.getByRole('button', { name: /^Export/i }).click();
    await pageA.getByRole('menuitem', { name: 'Export PDF' }).click();
    await pageA.getByRole('button', { name: 'Download PDF' }).waitFor({ state: 'visible', timeout: 45_000 });
    const pdfDownloadPromise = pageA.waitForEvent('download', { timeout: 25_000 });
    await pageA.getByRole('button', { name: 'Download PDF' }).click();
    const pdfDownload = await pdfDownloadPromise;
    const pdfBytes = readFileSync(await pdfDownload.path());
    assert(pdfBytes.subarray(0, 5).toString('ascii') === '%PDF-', 'D18 PDF download did not start with %PDF-');

    await pageA.getByRole('button', { name: /^Export/i }).click();
    await pageA.getByRole('menuitem', { name: /Export Word/i }).click();
    await pageA.getByRole('button', { name: /Download Word/i }).waitFor({ state: 'visible', timeout: 45_000 });
    const docxDownloadPromise = pageA.waitForEvent('download', { timeout: 25_000 });
    await pageA.getByRole('button', { name: /Download Word/i }).click();
    const docxDownload = await docxDownloadPromise;
    const docxText = execFileSync(
      'python',
      [join(REPO_ROOT, 'ops/validation/j6_export_text.py'), 'docx', await docxDownload.path()],
      { encoding: 'utf8' },
    );
    // `docker build --target mcp-render-test --tag rafiq-mcp-render-test:local server` provides Poppler.
    const pdfText = execFileSync(
      'docker',
      ['run', '--rm', '-i', '--network', 'none', '--cap-drop', 'ALL', '--entrypoint', 'pdftotext',
        'rafiq-mcp-render-test:local', '-', '-'],
      { encoding: 'utf8', input: pdfBytes },
    );
    const flatten = (value) => value.replace(/\s+/g, ' ').trim();
    for (const expected of [reportTitle, ...findingClaims].map(flatten)) {
      assert(flatten(pdfText).includes(expected), `D18 PDF text is missing "${expected}"`);
      assert(flatten(docxText).includes(expected), `D18 Word text is missing "${expected}"`);
    }
    tracker.pass('D18', `Title and ${findingClaims.length} finding claims matched across D18, PDF, and Word (.docx) text`);

    // Return to D23 and independently revoke scopes
    await pageA.goto(`${WEB_ORIGIN}/account/connections`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('button', { name: /Revoke report authoring/i }).waitFor({ state: 'visible', timeout: 20_000 });
    await pageA.getByRole('button', { name: /Revoke report authoring/i }).click();
    await pageA.getByRole('alertdialog').getByRole('button', { name: 'Revoke report authoring' }).click();
    await pageA.getByRole('button', { name: /Revoke read access/i }).waitFor({ state: 'visible', timeout: 15_000 });
    await pageA.getByRole('button', { name: /Revoke read access/i }).click();
    await pageA.getByRole('alertdialog').getByRole('button', { name: 'Revoke read access' }).click();
    await pageA.getByText('No MCP clients have access.').waitFor({ state: 'visible', timeout: 15_000 });

    // ==================== J7 (D25-D26) ====================
    log('--- J7: D25-D26 Honest notQualified Chat State ---');

    await pageA.getByText('Not qualified').first().waitFor({ state: 'visible' });
    await pageA.goto(`${WEB_ORIGIN}/account/chat-connection?provider=chatgpt`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Chat connection and consent', level: 1 }).waitFor({ state: 'visible', timeout: 20_000 });
    await pageA.getByText('isn’t available in RAFIQ yet', { exact: false }).first().waitFor({ state: 'visible', timeout: 15_000 });
    tracker.pass('D25', 'Chat connection and consent displayed honest notQualified state');

    await pageA.goto(`${WEB_ORIGIN}/account/chat?provider=chatgpt`, { waitUntil: 'domcontentloaded' });
    await pageA.getByRole('heading', { name: 'Temporary chat', level: 1 }).waitFor({ state: 'visible', timeout: 20_000 });
    await pageA.getByRole('heading', { name: 'ChatGPT is not yet available in RAFIQ' }).waitFor({ state: 'visible', timeout: 15_000 });
    tracker.pass('D26', 'Temporary chat displayed honest notQualified state with zero console/5xx errors');
    await ctxA.close();

    // ==================== J8 (A01-A09 + P07) ====================
    log('--- J8: A01-A09 Admin Console & P07 Restricted Account ---');

    const bootOut = runMigrateOperator(['bootstrap-owner', '--subject', adminOwnerUser.id, '--email', adminOwnerEmail]);
    const ownerUuidMatch = bootOut.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    assert(ownerUuidMatch, `Could not parse bootstrapped Owner UUID from: ${bootOut}`);

    const ctxOwner = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageOwner = await ctxOwner.newPage();
    tracker.attachPage(pageOwner, 'adminOwner');
    const ownerTotpState = { lastStep: null };

    await signInPageWithTicket(pageOwner, adminOwnerUser.id, '/admin');
    await pageOwner.goto(`${WEB_ORIGIN}/admin`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByRole('heading', { name: 'Connect authenticator', level: 2 }).waitFor({ state: 'visible', timeout: 25_000 });
    tracker.pass('A01', 'Admin entry signed in Owner and routed to authenticator setup');

    const ownerMfa = await completeAdminTotpEnrollment(pageOwner, ownerTotpState);
    tracker.pass('A02', 'Owner completed TOTP authenticator enrollment and saved recovery codes');

    // A04 Service Health: wait for live worker heartbeat + emergency delivery accepted increment
    await pageOwner.getByRole('heading', { name: 'Service Health', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    let healthVerified = false;
    let emailCounts = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const h = await apiJson('/admin/health?window=24h', await getFreshJwt(pageOwner));
      if (h.status === 200) {
        const workerSig = h.data.signals.find((s) => s.signal === 'workerAvailability');
        const emailDeliv = h.data.delivery.find((d) => d.channel === 'email');
        // A provider acceptance stays counted after it ages to unconfirmed or a receipt marks it delivered.
        const { accepted = 0, unconfirmed = 0, delivered = 0 } = emailDeliv?.counts ?? {};
        if (workerSig?.status === 'healthy' && accepted + unconfirmed + delivered >= baselineAccepted + 1) {
          healthVerified = true;
          emailCounts = emailDeliv.counts;
          break;
        }
      }
      await sleep(5000);
    }
    assert(healthVerified, 'A04 did not observe healthy worker telemetry and emergency accepted counter increment');
    await pageOwner.reload({ waitUntil: 'domcontentloaded' });
    await pageOwner.getByText('Healthy').first().waitFor({ state: 'visible', timeout: 20_000 });
    const emailRow = pageOwner.getByRole('row').filter({ has: pageOwner.locator('td[data-label="Channel"]', { hasText: 'Email' }) });
    const shownCounts = {};
    for (const label of ['Accepted', 'Unconfirmed', 'Delivered']) {
      shownCounts[label] = Number(await emailRow.locator(`td[data-label="${label}"]`).innerText());
    }
    assert(
      shownCounts.Accepted + shownCounts.Unconfirmed + shownCounts.Delivered
        >= emailCounts.accepted + emailCounts.unconfirmed + emailCounts.delivered,
      `A04 shows ${JSON.stringify(shownCounts)}, expected at least ${JSON.stringify(emailCounts)}`,
    );
    tracker.pass('A04', 'Service Health displayed live worker signals and incremented Resend accepted count');

    // A05 Release Readiness
    await pageOwner.goto(`${WEB_ORIGIN}/admin/release-readiness`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByRole('heading', { name: 'Release Readiness', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    for (const gateId of ['public-launch', 'campus-demo', 'local-live-readiness', 'emergency-email', 'admin-console-live', 'optional-chat-chatgpt']) {
      await pageOwner.getByText(gateId, { exact: false }).first().waitFor({ state: 'visible', timeout: 15_000 });
    }
    tracker.pass('A05', 'Release Readiness rendered all 6 seeded baseline gates');

    // A06 Adoption (live Docker R in api container)
    await pageOwner.goto(`${WEB_ORIGIN}/admin/adoption`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByRole('heading', { name: 'Adoption', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageOwner.getByText('Signups', { exact: false }).first().waitFor({ state: 'visible', timeout: 45_000 });
    tracker.pass('A06', 'Adoption executed R in Docker api container and rendered aggregates');

    // A07 Account Support: lookup, allowlisted Resend email, unapproved fail-closed, suspend -> P07, reinstate
    await pageOwner.goto(`${WEB_ORIGIN}/admin/support`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByRole('heading', { name: 'Account Support', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageOwner.getByLabel('Registered email or account ID').fill('delivered@resend.dev');
    await pageOwner.getByRole('button', { name: 'Find account' }).click();
    await pageOwner.getByText(supportAccountId).waitFor({ state: 'visible', timeout: 20_000 });

    await pageOwner.getByRole('button', { name: 'Request recovery email' }).click();
    await pageOwner.getByText('Recovery email request accepted').waitFor({ state: 'visible', timeout: 20_000 });

    // Unapproved recipient fail-closed check
    await tracker.withAllowedConsole(/409|Failed to load resource/, async () => {
      await pageOwner.getByLabel('Registered email or account ID').fill(driverAEmail);
      await pageOwner.getByRole('button', { name: 'Find account' }).click();
      await pageOwner.getByText(accountIdA).waitFor({ state: 'visible', timeout: 20_000 });
      await pageOwner.getByRole('button', { name: 'Request recovery email' }).click();
      await pageOwner.getByText('We couldn’t confirm the email request').waitFor({ state: 'visible', timeout: 20_000 });
    });

    // Suspension revokes the driver's Clerk sessions, so P07 is reached from a tab already in hosted use.
    await pageSupport.goto(`${WEB_ORIGIN}/account/dashboard`, { waitUntil: 'domcontentloaded' });
    await pageSupport.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });

    // Look up driverSupport again -> Suspend -> verify P07 -> Reinstate
    await pageOwner.getByLabel('Registered email or account ID').fill('delivered@resend.dev');
    await pageOwner.getByRole('button', { name: 'Find account' }).click();
    await pageOwner.getByText(supportAccountId).waitFor({ state: 'visible', timeout: 20_000 });

    await pageOwner.getByRole('button', { name: 'Suspend account' }).click();
    let supportDialog = pageOwner.getByRole('dialog');
    await supportDialog.waitFor({ state: 'visible' });
    await supportDialog.locator('select').selectOption('controlledUseEligibility');
    await supportDialog.getByRole('button', { name: /Continue/i }).click();
    await solveStepUpMfaIfVisible(supportDialog, ownerMfa.secret, ownerTotpState);
    await tracker.withAllowedConsole(/Failed to load resource: the server responded with a status of 40[13]/, async () => {
      await supportDialog.getByRole('button', { name: /Suspend account/i }).click();
      await pageOwner.getByText('Restricted', { exact: true }).first().waitFor({ state: 'visible', timeout: 25_000 });
      // No reload: the open dashboard learns about the restriction on its next authority check.
      await pageSupport.getByRole('heading', { name: 'Account restricted', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    });
    tracker.pass('P07', 'Open driver dashboard switched to Restricted account after the live suspension');
    await ctxSupport.close();

    // Reinstate driverSupport
    await pageOwner.getByRole('button', { name: 'Reinstate account' }).click();
    supportDialog = pageOwner.getByRole('dialog');
    await supportDialog.waitFor({ state: 'visible' });
    await supportDialog.locator('select').selectOption('eligibilityVerified');
    await supportDialog.getByRole('button', { name: /Continue/i }).click();
    await solveStepUpMfaIfVisible(supportDialog, ownerMfa.secret, ownerTotpState);
    await supportDialog.getByRole('button', { name: /Reinstate account/i }).click();
    await pageOwner.getByText('Active', { exact: true }).first().waitFor({ state: 'visible', timeout: 25_000 });
    tracker.pass('A07', 'Account Support lookup, allowlisted Resend message, fail-closed unapproved message, suspend, and reinstate passed');

    // A08 Staff invite -> redeem on A01 -> enroll on A02 -> A03 MFA recovery -> Owner revoke
    await pageOwner.goto(`${WEB_ORIGIN}/admin/staff`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByRole('heading', { name: 'Staff Access', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageOwner.getByRole('button', { name: 'Invite staff' }).click();
    let staffDialog = pageOwner.getByRole('dialog');
    await staffDialog.waitFor({ state: 'visible' });
    await staffDialog.getByLabel(/Registered email/i).fill(adminStaffEmail);
    await staffDialog.getByLabel('View metrics').check();
    await staffDialog.getByRole('button', { name: 'Review invitation' }).click();
    await solveStepUpMfaIfVisible(staffDialog, ownerMfa.secret, ownerTotpState);
    await staffDialog.getByRole('button', { name: 'Create invitation' }).click();
    const inviteCodeEl = staffDialog.locator('code').first();
    await inviteCodeEl.waitFor({ state: 'visible', timeout: 20_000 });
    const inviteText = (await inviteCodeEl.innerText()).trim();
    const invitePathMatch = inviteText.match(/\/admin\/invite\/[A-Za-z0-9_-]+/);
    assert(invitePathMatch, `Failed to parse invite path from: ${inviteText}`);
    const invitePath = invitePathMatch[0];
    await staffDialog.getByRole('button', { name: 'Done' }).click();

    // Redeem invite as adminStaff
    await park(pageOwner);
    const ctxStaff = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageStaff = await ctxStaff.newPage();
    tracker.attachPage(pageStaff, 'adminStaff');
    const staffTotpState = { lastStep: null };

    await signInPageWithTicket(pageStaff, adminStaffUser.id, '/admin');
    await pageStaff.goto(`${WEB_ORIGIN}${invitePath}`, { waitUntil: 'domcontentloaded' });
    await pageStaff.getByRole('button', { name: /Accept invitation/i }).waitFor({ state: 'visible', timeout: 25_000 });
    await pageStaff.getByRole('button', { name: /Accept invitation/i }).click();
    const staffMfa = await completeAdminTotpEnrollment(pageStaff, staffTotpState);
    const staffCtx = await apiJson('/admin/session', await getFreshJwt(pageStaff));
    assert(staffCtx.status === 200 && staffCtx.data.adminId, 'Expected active admin session for invited staff');

    // A03 MFA recovery with adminStaff's recovery code
    await pageStaff.goto(`${WEB_ORIGIN}/admin/recovery`, { waitUntil: 'domcontentloaded' });
    await pageStaff.locator('#admin-recovery-code').waitFor({ state: 'visible', timeout: 20_000 });
    await pageStaff.locator('#admin-recovery-code').fill(staffMfa.recoveryCodes[0]);
    await pageStaff.getByRole('button', { name: 'Verify recovery code' }).click();
    await pageStaff.getByRole('heading', { name: 'Recovery code verified', level: 2 }).waitFor({ state: 'visible', timeout: 20_000 });
    tracker.pass('A03', 'Admin MFA recovery verified unused recovery code');
    await ctxStaff.close();

    // Owner revokes adminStaff in A08
    await pageOwner.goto(`${WEB_ORIGIN}/admin/staff`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByText(staffCtx.data.adminId).waitFor({ state: 'visible', timeout: 20_000 });
    await pageOwner.getByRole('button', { name: `Manage access for ${staffCtx.data.adminId}` }).click();
    await pageOwner.getByRole('button', { name: 'Revoke admin access' }).click();
    staffDialog = pageOwner.getByRole('dialog');
    await staffDialog.waitFor({ state: 'visible' });
    await solveStepUpMfaIfVisible(staffDialog, ownerMfa.secret, ownerTotpState);
    await staffDialog.getByRole('button', { name: 'Revoke admin access' }).click();
    await pageOwner.getByText('Access revoked').first().waitFor({ state: 'visible', timeout: 20_000 });
    tracker.pass('A08', 'Staff invitation, redemption, and access revocation passed');

    // A09 Audit review
    await pageOwner.goto(`${WEB_ORIGIN}/admin/audit`, { waitUntil: 'domcontentloaded' });
    await pageOwner.getByRole('heading', { name: 'Audit', level: 1 }).waitFor({ state: 'visible', timeout: 25_000 });
    const auditRows = pageOwner.locator('.admin-audit-table tbody tr');
    for (const action of [
      'Bootstrap first Owner', 'Redeem staff invitation', 'Revoke staff access',
      'Send driver support message', 'Suspend driver account', 'Reinstate driver account',
    ]) {
      await auditRows.filter({ hasText: action }).first().waitFor({ state: 'visible', timeout: 20_000 });
    }
    tracker.pass('A09', 'Audit log rendered live owner, staff, and support events');

    await ctxOwner.close();

    tracker.assertClean();
    log('ALL 45 TOUCHPOINTS PASSED WITH ZERO CONSOLE, PAGE, OR 5XX ERRORS!');
  } catch (err) {
    if (tracker.errors.length > 0) {
      log(`DEBUG tracker errors: ${JSON.stringify(tracker.errors)}`);
    }
    if (browser) {
      for (const ctx of browser.contexts()) {
        for (const pg of ctx.pages()) {
          if (pg.isClosed()) continue;
          // Tickets, invitation codes, setup keys and recovery codes can be in the URL or on these pages.
          const { pathname } = new URL(pg.url());
          const url = pathname.replace(/^(\/admin\/invite\/).+/, '$1<redacted>');
          if (/^\/(admin|account\/mcp-authorize)/.test(pathname)) {
            const heading = await pg.locator('h1').first().innerText({ timeout: 2_000 }).catch(() => '<no h1>');
            log(`DEBUG open page ${url} :: ${heading}`);
            continue;
          }
          const bodySnippet = await pg
            .evaluate(() => {
              const root = document.querySelector('main') || document.body;
              return root ? root.innerText.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
            })
            .catch(() => '<unavailable>');
          log(`DEBUG open page ${url} :: ${bodySnippet}`);
        }
      }
    }
    throw err;
  } finally {
    log('--- Running teardown ---');
    if (browser) {
      await browser.close().catch(() => {});
    }

    // 1. Delete driver accounts via DELETE /api/v1/account (revokes tokens + scrubs driver-linked audit rows)
    try {
      const cleanupBrowser = await chromium.launch({ headless: true });
      for (const user of createdClerkUsers.filter((u) => u.kind === 'driver')) {
        const ctx = await cleanupBrowser.newContext();
        const page = await ctx.newPage();
        try {
          await clerkRequest('POST', `/users/${encodeURIComponent(user.id)}/unban`, {}).catch(() => {});
          const jwt = await signInPageWithTicket(page, user.id, '/sign-in');
          const del = await apiJson('/account', jwt, { method: 'DELETE' });
          log(`  DELETE /api/v1/account -> ${del.status}`);
        } catch (err) {
          log(`  Driver API teardown warning: ${err.message}`);
        } finally {
          await ctx.close();
        }
      }
      await cleanupBrowser.close();
    } catch (err) {
      log(`  Cleanup browser warning: ${err.message}`);
    }

    // 2. Delete all created synthetic Clerk users
    for (const user of createdClerkUsers) {
      try {
        await deleteClerkUser(user.id);
        log(`  Deleted Clerk user ${user.id}`);
      } catch (err) {
        log(`  Clerk user delete warning (${user.id}): ${err.message}`);
        teardownProblems.push(`Clerk user ${user.id} was not deleted`);
      }
    }

    // 3. Remove synthetic admin rows, deny any driver the API did not delete, and verify both
    try {
      const cleanup = JSON.parse(runMigratePython(`
import json, os, sqlalchemy as sa
from sqlalchemy import text
from fixture.admin_audit import scrub_admin_audit_driver
from fixture.adoption import scrub_adoption_driver
from fixture.chat_connections import clear_owner_chat_records
from fixture.data_lifecycle import record_denial, withdraw_registered_email
users = json.loads(${JSON.stringify(JSON.stringify(createdClerkUsers.map((user) => user.id)))})
attempts = json.loads(${JSON.stringify(JSON.stringify(createdEmergencyAttemptIds))})
live_drivers = text('''
    SELECT a.id, a.clerk_subject FROM rafiq_fixture.driver_accounts a
    WHERE a.clerk_subject = ANY(:users) AND NOT EXISTS (
        SELECT 1 FROM rafiq_fixture.lifecycle_events e
        WHERE e.kind = 'account' AND e.reference = a.clerk_subject AND e.reason = 'deleted')
''')
engine = sa.create_engine(os.environ["RAFIQ_MIGRATE_DATABASE_URL"])
with engine.begin() as conn:
    denied = conn.execute(live_drivers, {"users": users}).mappings().all()
    for row in denied:
        conn.execute(text("SELECT set_config('rafiq.driver_subject', :sub, true)"), {"sub": row["clerk_subject"]})
        record_denial(conn, "account", row["clerk_subject"], row["id"])
        withdraw_registered_email(conn, row["id"])
        clear_owner_chat_records(conn, row["id"])
        scrub_adoption_driver(conn, row["id"])
        scrub_admin_audit_driver(conn, row["id"])
        conn.execute(text("SELECT rafiq_fixture.mcp_clear_driver_state(:owner)"), {"owner": row["id"]})
    # Found by Clerk subject, so an admin whose enrollment failed halfway is removed too.
    admins = conn.execute(text("SELECT id FROM rafiq_fixture.admin_principals WHERE clerk_subject = ANY(:users)"), {"users": users}).scalars().all()
    for statement in (
        "DELETE FROM rafiq_fixture.admin_support_messages WHERE actor_id = ANY(:ids)",
        "DELETE FROM rafiq_fixture.admin_support_lifecycle_ops WHERE actor_id = ANY(:ids)",
        "DELETE FROM rafiq_fixture.admin_invitations WHERE invited_by_admin_id = ANY(:ids) OR consumed_by_admin_id = ANY(:ids)",
        "DELETE FROM rafiq_fixture.admin_principals WHERE id = ANY(:ids)",
    ):
        conn.execute(text(statement), {"ids": admins})
    conn.execute(text("DELETE FROM rafiq_fixture.admin_emergency_delivery_events WHERE attempt_id = ANY(:ids)"), {"ids": attempts})
    print(json.dumps({
        "deniedInDatabase": len(denied),
        "liveDrivers": len(conn.execute(live_drivers, {"users": users}).all()),
        "remainingAdmins": conn.execute(text("SELECT count(*) FROM rafiq_fixture.admin_principals")).scalar_one(),
    }))
`));
      log(`  DB teardown: ${JSON.stringify(cleanup)}`);
      if (cleanup.liveDrivers !== 0 || cleanup.remainingAdmins !== 0) {
        teardownProblems.push(`Database rows remain: ${JSON.stringify(cleanup)}`);
      }
    } catch (err) {
      teardownProblems.push(`Database teardown failed: ${err.message.split('\n')[0]}`);
    }
    // A failed run reports its own error, so log these before anything can replace them.
    for (const problem of teardownProblems) log(`  TEARDOWN PROBLEM: ${problem}`);
  }
  if (teardownProblems.length > 0) throw new Error('Synthetic teardown is incomplete');
  // Teardown calls can add server errors after the first check.
  tracker.assertClean();
  log('Synthetic teardown verified.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
