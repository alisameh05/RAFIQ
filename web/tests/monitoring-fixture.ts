import { createHash } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import { analysisFixtureApi as api, corsHeaders, respondToPreflight, signInFixture } from './analysis-fixture';

const accountId = 'synthetic-monitoring-account';
const cameraId = 'synthetic-integrated-camera';
const behaviors = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking',
};
export const versions = { catalog: 'fixture-1', model: 'fixture-1', policy: 'fixture-1' };

type Session = Record<string, unknown> & { sessionId: string; state: string };
type Options = { visibility?: 'default' | 'enhanced'; recording?: boolean; emergencyDispatch?: boolean };

/** Synthetic owner, camera and API for the D03–D05 browser checks. No frame leaves the page. */
export async function installMonitoring(page: Page, driver: string, options: Options = {}) {
  await signInFixture(page, driver);
  await installCamera(page);
  const sessions = new Map<string, Session>();
  const durable = new Map<string, string[]>();
  const analytics = new Map<string, unknown>();
  let operatingMode = 'stationary';
  const gates: { finalization?: Promise<void> } = {};

  await page.route(api + '/**', async (route: Route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return respondToPreflight(route);
    const url = new URL(request.url());
    const path = url.pathname.replace('/api/v1', '');
    const reply = (json: unknown, status = 200) => route.fulfill({ status, headers: corsHeaders, json: json as object });
    const account = { accountId, status: 'active', verified: true, acceptedVersion: 'controlled-use-1' };
    if (path === '/account') return reply(account);
    if (path === '/account/workspace' || path === '/account/readiness') {
      return reply({ destination: path.endsWith('workspace') ? 'dashboard' : 'readiness', accountId, acceptedVersion: 'controlled-use-1' });
    }
    if (path === '/account/session-context') {
      const sessionId = url.searchParams.get('sessionId') ?? '';
      return reply({ destination: url.searchParams.get('destination'), accountId, acceptedVersion: 'controlled-use-1',
        sessionId, state: sessions.get(sessionId)?.state ?? 'active', operatingMode,
        ...(options.emergencyDispatch && { emergencyDispatch: true }) });
    }
    if (path === '/account/preferences') {
      return reply({ cameraDeviceId: cameraId, warningAudio: false, warningVisibility: options.visibility ?? 'default' });
    }
    if (path === '/account/controlled-use') {
      return reply({ stationary: 'Setup while stationary.', supervised: 'Use approved supervision.',
        camera: 'Check the camera.', recording: 'Clips are optional.' });
    }
    if (path === '/recording-consent') return reply({
      revision: options.recording ? 'consent-1' : 'consent-0',
      settings: { enabled: Boolean(options.recording), behaviors: options.recording ? ['drowsiness'] : [], preSeconds: 0, postSeconds: 0 },
      catalog: { version: 'phase-1-fixture-1', behaviors },
    });
    if (path === '/device-keys') return reply(request.postDataJSON());
    if (path === '/device-keys/unwrap') {
      return reply({ dataKey: createHash('sha256').update(request.postDataJSON().wrappedKey).digest('base64url') });
    }
    if (path === '/qualification/reaching') return reply({
      state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1',
      summary: 'Reaching is Pending until approved evidence passes every gate.', gates: [],
    });
    const match = /^\/sessions\/([0-9a-f-]{36})(?:\/(sync|finalization|analytics|incidents\/.*))?$/.exec(path);
    if (!match) return reply({ code: 'resource_unavailable' }, 404);
    const [, sessionId, part] = match;
    if (request.method() === 'PUT' && !part) {
      const body = request.postDataJSON();
      operatingMode = body.readiness.operatingMode;
      sessions.set(sessionId, sessionRecord(sessionId, { startedAt: body.startedAt, versions: body.versions }));
      return reply(sessions.get(sessionId), 201);
    }
    if (part?.startsWith('incidents/')) return reply({ state: 'registered' });
    if (part === 'sync') {
      const ids = durable.get(sessionId) ?? [];
      if (request.method() === 'GET') return reply({ sessionId, receipts: [], durableItemIds: ids });
      const items = request.postDataJSON().items as Array<{ itemId: string }>;
      durable.set(sessionId, [...ids, ...items.map((item) => item.itemId)]);
      return reply({ sessionId, receipts: items.map((item) => ({
        itemId: item.itemId, status: 'committed', detail: null, durableAt: new Date().toISOString(),
      })) });
    }
    if (part === 'finalization') {
      await gates.finalization;
      const body = request.postDataJSON();
      const current = sessions.get(sessionId)!;
      sessions.set(sessionId, { ...current, state: 'ended', finalizationKind: body.kind,
        endedAt: body.endedAt ?? new Date(Date.parse(String(current.startedAt)) + Number(current.lastDurableObservationMs ?? 0)).toISOString() });
      return reply(sessions.get(sessionId));
    }
    if (part === 'analytics') return reply(analytics.get(sessionId) ?? { state: 'pending', reason: null, result: null });
    const record = sessions.get(sessionId);
    return record ? reply(record) : reply({ code: 'resource_unavailable' }, 404);
  });
  return { sessions, durable, analytics, gates };
}

export function sessionRecord(sessionId: string, values: Record<string, unknown> = {}): Session {
  return {
    sessionId, startedAt: '2026-11-25T06:40:00.000Z', endedAt: null, state: 'active', analyticsState: 'pending',
    lastDurableObservationMs: null, versions, finalizationKind: null, ...values,
  } as Session;
}

export function readyAnalytics(sessionId: string) {
  return { state: 'ready', reason: null, result: {
    sessionId, versions, behaviors: ['drowsiness'], limitations: [],
    metrics: [{ code: 'monitoredMs', value: 30000, unit: 'ms', denominator: null }],
    provenance: {
      inputRevision: 'fixture-input-1', methodVersion: 'fixture-method-1', analysisVersion: 'fixture-analysis-1',
      observationUnit: 'session', seed: null, validation: {
        independentRerun: true, matchingCounts: true, maxAbsoluteError: 0, reviewer: 'fixture-reviewer',
        reviewedAt: '2026-11-25T07:05:00.000Z', publicationRevision: 'fixture-publication-1',
      },
    },
  } };
}

async function installCamera(page: Page) {
  await page.addInitScript((deviceId) => {
    const native = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      if (args[0] === '2d' && this.width === 160 && this.height === 120) return {
        drawImage() {},
        getImageData: () => ({ data: Uint8ClampedArray.from({ length: 160 * 120 * 4 },
          (_, index) => index % 4 === 3 ? 255 : (index >> 2) % 2 ? 40 : 200) }),
      };
      return (native as (...values: unknown[]) => unknown).apply(this, args);
    } as typeof HTMLCanvasElement.prototype.getContext;
    navigator.mediaDevices.enumerateDevices = async () => [
      { kind: 'videoinput', deviceId, label: 'Integrated Camera' },
    ] as MediaDeviceInfo[];
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const context = canvas.getContext('2d')!;
      let light = false;
      const paint = () => {
        light = !light;
        context.fillStyle = light ? '#5b625c' : '#586059';
        context.fillRect(0, 0, canvas.width, canvas.height);
      };
      paint();
      window.setInterval(paint, 100);
      const stream = canvas.captureStream(12);
      Object.assign(window, { syntheticStream: stream });
      return stream;
    };
  }, cameraId);
}

export const cue = (page: Page, scenario: string) => page.evaluate((name) =>
  window.dispatchEvent(new CustomEvent('rafiq-fixture-cue', { detail: { scenario: name } })), scenario);
export const motion = (page: Page, moving: boolean) => page.evaluate((detail) =>
  window.dispatchEvent(new CustomEvent('rafiq-fixture-motion', { detail })), moving);
