'use client';

import Link from 'next/link';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { CameraPreview, type CameraReadiness } from './camera-readiness';
import type { Preferences } from './monitoring-preferences';
import {
  pendingRecordingWithdrawal, recordingSnapshotForSession, subscribeToRecordingWithdrawal,
  type RecordingConsent, type RequestRecordingConsent,
} from './recording-consent';
import { PrivateKeyPanel } from './private-key-panel';
import {
  GateRequest, monitoringTabId, parseSession, stableDeviceId, StartSessionPayload, type OperatingMode,
} from './session-contract';
import { verifyVisionAssets, type AssetCheck } from './vision-assets';
import { createVisionClient, type VisionClient } from './vision-client';

type Choice = 'saved' | 'decline' | 'unresolved';
type Initialization = { state: 'waiting' | 'initializing' | 'failed' } | { state: 'ready'; client: VisionClient };
type PendingAdmission = { id: string; payload: StartSessionPayload; preferences: Preferences };
export type RequestAdmission = (sessionId: string, signal: AbortSignal, payload: StartSessionPayload) => Promise<
  { state: 'received'; value: Record<string, unknown> } | { state: 'rejected'; code: string }
>;

const consentChanged = 'The clip choice changed. Review the current choice before starting.';
const conditionsChanged = 'The controlled-use conditions changed. Check the current conditions before starting.';

export function SessionReadiness({ accountId, fixture, liveRuntime = false, acceptedVersion, request,
  requestPreferences, requestRecordingConsent, requestAcceptedVersion, requestAdmission, onCancel, onAdmitted }: {
  accountId: string;
  fixture: boolean;
  liveRuntime?: boolean;
  acceptedVersion: string;
  request: GateRequest;
  requestPreferences: (signal: AbortSignal) => Promise<Preferences>;
  requestRecordingConsent: RequestRecordingConsent;
  requestAcceptedVersion: (signal: AbortSignal) => Promise<string>;
  requestAdmission: RequestAdmission;
  onCancel: () => void;
  /** Return true when the next screen assumes ownership of the client and stream. */
  onAdmitted: (sessionId: string, operatingMode: OperatingMode, client?: VisionClient, stream?: MediaStream) => boolean | void;
}) {
  const effectiveFixture = fixture && !liveRuntime;
  const monitoringSupported = effectiveFixture || liveRuntime;
  const [camera, setCamera] = useState<CameraReadiness>({ state: 'unchecked', message: 'Camera is off.' });
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [consent, setConsent] = useState<RecordingConsent | null>(null);
  const [choice, setChoice] = useState<Choice>('unresolved');
  const [operatingMode, setOperatingMode] = useState<OperatingMode>('stationary');
  const [supervisor, setSupervisor] = useState<'pending' | 'authorized' | 'revoked'>('pending');
  const [assets, setAssets] = useState<AssetCheck | null>(null);
  const [initialization, setInitialization] = useState<Initialization>({ state: 'waiting' });
  const [attempt, setAttempt] = useState(0);
  const [assetAttempt, setAssetAttempt] = useState(0);
  const [initializationAttempt, setInitializationAttempt] = useState(0);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [admissionUncertain, setAdmissionUncertain] = useState(false);
  const [online, setOnline] = useState(true);
  const [readyDevice, setReadyDevice] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(() => pendingRecordingWithdrawal(accountId));
  const startButton = useRef<HTMLButtonElement>(null);
  const stopCamera = useRef<(() => void) | null>(null);
  const takeCamera = useRef<(() => MediaStream | null) | null>(null);
  const validateCamera = useRef<((signal: AbortSignal) => Promise<boolean>) | null>(null);
  const cameraUsable = useRef(false);
  const pendingAdmission = useRef<PendingAdmission | null>(null);
  const startRequest = useRef<AbortController | null>(null);
  const visionCleanup = useRef<(() => void) | null>(null);
  const transferredVision = useRef<VisionClient | null>(null);
  const departing = useRef(false);

  const stopWork = useCallback(() => {
    departing.current = true;
    cameraUsable.current = false;
    startRequest.current?.abort();
    pendingAdmission.current = null;
    visionCleanup.current?.();
  }, []);

  useLayoutEffect(() => {
    departing.current = false;
    const cleanup = () => {
      stopWork();
      stopCamera.current?.();
    };
    window.addEventListener('rafiq:camera-cleanup', cleanup);
    return () => {
      window.removeEventListener('rafiq:camera-cleanup', cleanup);
      stopWork();
    };
  }, [stopWork]);

  function leave() {
    if (departing.current) return;
    stopWork();
    stopCamera.current?.();
    onCancel();
  }
  const leaveFromKeyboard = useEffectEvent(() => leave());

  useEffect(() => {
    const update = () => setOnline(typeof navigator === 'undefined' || navigator.onLine !== false);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      leaveFromKeyboard();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => subscribeToRecordingWithdrawal(accountId, () => {
    setWithdrawing(pendingRecordingWithdrawal(accountId));
  }), [accountId]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      requestPreferences(controller.signal),
      requestRecordingConsent(controller.signal),
    ]).then(([nextPreferences, nextConsent]) => {
      if (controller.signal.aborted || departing.current) return;
      setPreferences(nextPreferences);
      setConsent(nextConsent);
      setChoice(monitoringSupported && nextConsent.settings.enabled && !pendingRecordingWithdrawal(accountId) ? 'saved'
        : monitoringSupported || nextConsent.revision !== 'consent-0' ? 'decline' : 'unresolved');
      setLoad('ready');
    }, () => {
      if (!controller.signal.aborted) setLoad('failed');
    });
    return () => controller.abort();
    // Requests are fenced by the gate's Clerk session and this explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, attempt, effectiveFixture, liveRuntime]);

  useEffect(() => {
    const controller = new AbortController();
    const cleanup = () => controller.abort();
    visionCleanup.current = cleanup;
    void verifyVisionAssets(effectiveFixture, controller.signal).then((result) => {
      if (!controller.signal.aborted && !departing.current) {
        setAssets(result);
        setInitialization({ state: result.state === 'verified' ? 'initializing' : 'waiting' });
      }
    }, () => {
      if (!controller.signal.aborted && !departing.current) {
        setAssets({ state: 'unavailable', label: 'Monitoring files couldn’t be verified. Retry setup.' });
      }
    });
    return cleanup;
  }, [assetAttempt, effectiveFixture]);

  useEffect(() => {
    if (assets?.state !== 'verified') return;
    const controller = new AbortController();
    let client: VisionClient | undefined;
    const cleanup = () => {
      if (client && transferredVision.current === client) return;
      controller.abort();
      client?.close();
      client = undefined;
    };
    visionCleanup.current = cleanup;
    void createVisionClient(assets.assets, controller.signal).then((readyClient) => {
      if (controller.signal.aborted || departing.current) {
        readyClient.close();
        return;
      }
      client = readyClient;
      setInitialization({ state: 'ready', client });
    }, () => {
      if (!controller.signal.aborted && !departing.current) setInitialization({ state: 'failed' });
    });
    return cleanup;
  }, [assets, initializationAttempt]);

  const visionClient = initialization.state === 'ready' ? initialization.client : undefined;
  const assessVision = useCallback(async (bitmap: ImageBitmap) => {
    if (!visionClient) {
      bitmap.close();
      return false;
    }
    try {
      return await visionClient.checkView(bitmap);
    } catch (error) {
      if (!departing.current) {
        visionClient.close();
        setInitialization({ state: 'failed' });
      }
      throw error;
    }
  }, [visionClient]);
  const deviceId = preferences && stableDeviceId(preferences.cameraDeviceId);
  const keyReady = readyDevice !== null && readyDevice === deviceId;
  const visionReady = assets?.state === 'fixture' || (assets?.state === 'verified' && Boolean(visionClient));

  const snapshot = recordingSnapshotForSession(accountId, consent ?? undefined);
  const cameraReady = camera.state === 'ready';
  const recordingReady = Boolean(consent && (choice === 'decline' || (choice === 'saved' && snapshot)));
  const supervised = monitoringSupported && operatingMode === 'supervised';
  const canStart = !starting && cameraReady && recordingReady && Boolean(preferences) && Boolean(acceptedVersion)
    && visionReady && load === 'ready' && online && keyReady && (!supervised || supervisor === 'authorized');

  async function start() {
    if (departing.current || startRequest.current || !canStart || !cameraUsable.current || !deviceId
      || !preferences || !consent || !assets || navigator.onLine === false) return;

    const controller = new AbortController();
    startRequest.current = controller;
    setStarting(true);
    setError('');
    const earlier = pendingAdmission.current;
    try {
      const [freshConsent, currentVersion] = await Promise.all([
        requestRecordingConsent(controller.signal),
        requestAcceptedVersion(controller.signal),
      ]);
      controller.signal.throwIfAborted();
      setConsent(freshConsent);

      if (currentVersion !== acceptedVersion) {
        setError(conditionsChanged);
        startButton.current?.focus();
        return;
      }
      if (freshConsent.revision !== (earlier?.payload.consentRevision ?? consent.revision)) {
        if (!earlier && choice === 'saved' && !recordingSnapshotForSession(accountId, freshConsent)) {
          setChoice('unresolved');
        }
        setError(consentChanged);
        startButton.current?.focus();
        return;
      }
      const freshSnapshot = recordingSnapshotForSession(accountId, freshConsent);
      if (choice === 'saved' && !freshSnapshot) {
        if (!earlier) setChoice('unresolved');
        setError('The saved clip choice is no longer eligible. Choose again before starting.');
        startButton.current?.focus();
        return;
      }

      if (!cameraUsable.current || !navigator.onLine) {
        setError('The camera or connection changed. Recheck readiness and try again.');
        return;
      }
      if (!effectiveFixture && !await validateCamera.current?.(controller.signal)) {
        setError('The camera view changed. Correct the framing and recheck the view before starting.');
        startButton.current?.focus();
        return;
      }
      controller.signal.throwIfAborted();

      const admission: PendingAdmission = earlier ?? {
        id: crypto.randomUUID(), preferences,
        payload: {
          deviceId,
          startedAt: new Date().toISOString(),
          versions: assets.versions,
          readiness: {
            cameraReady: true,
            assetsReady: true,
            stationary: true,
            recordingDecision: choice === 'saved' ? 'granted' : 'declined',
            operatingMode: supervised ? 'supervised' : 'stationary',
            supervisorDelegated: supervised && supervisor === 'authorized',
          },
          consentRevision: freshConsent.revision,
          monitoringTabId: monitoringTabId(),
        },
      };
      pendingAdmission.current = admission;
      const result = await requestAdmission(admission.id, controller.signal, admission.payload);
      controller.signal.throwIfAborted();
      if (result.state === 'rejected') {
        if (!earlier || result.code === 'session_ended' || result.code === 'session_conflict') {
          pendingAdmission.current = null;
          setAdmissionUncertain(false);
        }
        setError(result.code === 'recording_consent_changed' ? consentChanged : 'The session was not started. Check the readiness items and try again.');
        startButton.current?.focus();
        return;
      }

      const admitted = parseSession(result.value);
      const { id: sessionId, payload, preferences: appliedPreferences } = admission;
      if (admitted.sessionId !== sessionId || admitted.state !== 'active' || admitted.endedAt !== null
        || Date.parse(admitted.startedAt) !== Date.parse(payload.startedAt)
        || admitted.versions.catalog !== payload.versions.catalog || admitted.versions.model !== payload.versions.model
        || admitted.versions.policy !== payload.versions.policy) throw new Error('Invalid admission response');

      if (!cameraUsable.current || (payload.readiness.recordingDecision === 'granted' && pendingRecordingWithdrawal(accountId))) {
        setAdmissionUncertain(true);
        setError('The start was received, but camera or recording readiness changed. Recheck readiness before entering monitoring.');
        return;
      }
      try {
        sessionStorage.setItem('rafiq-session-recording-' + sessionId, payload.readiness.recordingDecision === 'granted' ? 'saved' : 'decline');
        sessionStorage.setItem('rafiq-session-device-' + sessionId, payload.deviceId);
        sessionStorage.setItem('rafiq-session-consent-' + sessionId, freshConsent.revision);
        sessionStorage.setItem('rafiq-session-record-categories-' + sessionId,
          JSON.stringify(freshSnapshot?.settings.behaviors ?? []));
        sessionStorage.setItem('rafiq-session-record-context-' + sessionId,
          JSON.stringify({ preSeconds: freshSnapshot?.settings.preSeconds ?? 3,
            postSeconds: freshSnapshot?.settings.postSeconds ?? 3 }));
        sessionStorage.setItem('rafiq-session-camera-' + sessionId, appliedPreferences.cameraDeviceId ?? '');
        sessionStorage.setItem('rafiq-session-audio-' + sessionId, String(appliedPreferences.warningAudio));
        sessionStorage.setItem('rafiq-session-visibility-' + sessionId, appliedPreferences.warningVisibility);
      } catch {
        // D03 falls back to automatic camera selection when setup state cannot be kept.
      }
      const stream = effectiveFixture ? undefined : takeCamera.current?.() ?? undefined;
      if (!effectiveFixture && !stream) {
        setAdmissionUncertain(true);
        setError('The start was received, but the camera disconnected. Reconnect and recheck the camera.');
        return;
      }
      let transferred = false;
      try {
        transferred = onAdmitted(sessionId, payload.readiness.operatingMode, visionClient, stream) === true;
        if (transferred && visionClient) transferredVision.current = visionClient;
      } finally {
        if (!transferred) for (const track of stream?.getTracks() ?? []) track.stop();
      }
      pendingAdmission.current = null;
      departing.current = true;
    } catch {
      if (!controller.signal.aborted) {
        const uncertain = pendingAdmission.current !== null;
        setAdmissionUncertain(uncertain);
        setError(uncertain ? 'The session start could not be confirmed. Try again to check the same start request.'
          : 'The session was not started. Check the readiness items and try again.');
        startButton.current?.focus();
      }
    } finally {
      if (startRequest.current === controller) startRequest.current = null;
      if (!controller.signal.aborted && !departing.current) setStarting(false);
    }
  }

  const rows: Array<{ label: string; value: string; ready: boolean; announce?: boolean }> = [
    { label: 'Conditions', value: acceptedVersion
      ? `Controlled-use version ${acceptedVersion} accepted while stationary.`
      : 'Checking current controlled-use acceptance.', ready: Boolean(acceptedVersion) },
    { label: 'Saved monitoring', value: preferences
      ? `${preferences.cameraDeviceId ? 'Saved built-in camera' : 'Automatic camera'}, warning audio ${preferences.warningAudio ? 'on' : 'off'}, ${preferences.warningVisibility} visibility.`
      : 'Loading saved monitoring preferences.', ready: Boolean(preferences) },
    { label: 'Camera view', value: camera.message, ready: cameraReady },
    { label: 'Monitoring files', value: assets?.label ?? 'Verifying monitoring files…',
      ready: assets?.state === 'fixture' || assets?.state === 'verified', announce: true },
    { label: 'Monitoring initialization', value: assets?.state === 'fixture' ? 'Vision initialization is skipped in the synthetic fixture.'
      : initialization.state === 'ready' ? 'Monitoring initialized on this device.'
      : initialization.state === 'initializing' ? 'Initializing monitoring…'
      : initialization.state === 'failed' ? 'Monitoring couldn’t start. Retry setup.'
      : 'Waiting for verified monitoring files.', ready: visionReady, announce: true },
    { label: 'Connection', value: online ? 'Online for session admission.' : 'Offline. A new session needs an online admission.', ready: online },
    { label: 'Private key', value: !monitoringSupported ? 'Private record setup is unavailable in this environment.'
      : keyReady ? 'Driver-bound key ready and wrapped.' : 'Preparing the driver-bound private key…', ready: keyReady },
  ];

  function retryVision() {
    visionCleanup.current?.();
    if (assets?.state === 'verified') {
      setInitialization({ state: 'initializing' });
      setInitializationAttempt((value) => value + 1);
    } else {
      setInitialization({ state: 'waiting' });
      setAssets(null);
      setAssetAttempt((value) => value + 1);
    }
  }

  const clipCategories = snapshot?.settings.behaviors.map((behavior) => snapshot.catalog.behaviors[behavior]).join(', ');

  return <div className="session-readiness">
    <CameraPreview preferredDeviceId={preferences?.cameraDeviceId} fixture={effectiveFixture}
      disabled={starting || !preferences} assessVision={effectiveFixture ? undefined : visionClient ? assessVision : null}
      onChange={(value) => { cameraUsable.current = value.state === 'ready'; setCamera(value); }}
      registerStop={(stop) => { stopCamera.current = stop; }}
      registerTakeStream={(take) => { takeCamera.current = take; }}
      registerValidation={(validate) => { validateCamera.current = validate; }} />
    <section className="readiness-checks" aria-labelledby="readiness-checks-heading">
      <h2 id="readiness-checks-heading">Checks before starting</h2>
      <ul className="readiness-list">
        {rows.map((row) => <li key={row.label} data-ready={row.ready}>
          <strong>{row.label}</strong><span aria-live={row.announce ? 'polite' : undefined}>{row.value}</span>
        </li>)}
      </ul>
      {(assets?.state === 'unavailable' || initialization.state === 'failed') && <div className="profile-actions">
        <button className="entry-action entry-secondary" type="button" onClick={retryVision}>Retry setup</button>
      </div>}
      {load === 'failed' && <div className="profile-actions">
        <p role="alert">Couldn’t load the saved monitoring or recording choice.</p>
        <button className="entry-action entry-secondary" type="button"
          onClick={() => { setLoad('loading'); setAttempt((value) => value + 1); }}>Retry</button>
      </div>}
    </section>
    {monitoringSupported && load === 'ready' && deviceId && <PrivateKeyPanel accountId={accountId}
      deviceId={deviceId} request={request} onReady={() => setReadyDevice(deviceId)} />}
    {monitoringSupported ? <fieldset className="recording-choice" disabled={load !== 'ready' || starting || admissionUncertain}>
      <legend>Session type</legend>
      <label className="monitoring-choice">
        <input type="radio" name="operating-mode" checked={operatingMode === 'stationary'}
          onChange={() => { setOperatingMode('stationary'); setSupervisor('pending'); }} />
        <span>Stationary</span>
      </label>
      <label className="monitoring-choice">
        <input type="radio" name="operating-mode" checked={supervised}
          onChange={() => setOperatingMode('supervised')} />
        <span>{effectiveFixture ? 'Supervised simulator' : 'Supervised (live Emergency Mode)'}</span>
      </label>
      {supervised && <>
        <p>While stationary, authorize the designated supervisor on this device for this session.</p>
        <p>They may acknowledge warnings, cancel contact alerts, and pause monitoring.</p>
        <p role="status">{{
          pending: 'Supervisor authorization required.', authorized: 'Supervisor authorized for this session.',
          revoked: 'Supervisor access revoked.',
        }[supervisor]}</p>
        <button className="entry-action entry-secondary" type="button"
          onClick={() => setSupervisor(supervisor === 'authorized' ? 'revoked' : 'authorized')}>
          {supervisor === 'authorized' ? 'Revoke supervisor access' : 'Authorize supervisor'}
        </button>
        <p>{effectiveFixture
          ? 'Emergency Mode simulates the countdown. Live contact delivery is unavailable.'
          : 'Emergency Mode dispatches a real email alert after the cancellation window.'}</p>
      </>}
    </fieldset> : <p>Session type: Stationary. Approved supervised setup is unavailable.</p>}
    <fieldset className="recording-choice" disabled={load !== 'ready' || starting || admissionUncertain}>
      <legend>Recording for this session</legend>
      {monitoringSupported && snapshot
        ? <label className="monitoring-choice">
          <input type="radio" name="session-recording" checked={choice === 'saved'}
            onChange={() => setChoice('saved')} />
          <span>Save incident clips using the saved choice</span>
        </label>
        : !monitoringSupported && load === 'ready'
          ? <p>Incident clip storage is unavailable in this environment. <Link href={privatePath('privacy')}
            prefetch={false}>Manage recording consent</Link></p>
          : null}
      <label className="monitoring-choice">
        <input type="radio" name="session-recording" checked={choice === 'decline'}
          onChange={() => setChoice('decline')} />
        <span>Don’t save clips this session</span>
      </label>
      {clipCategories && <p>Saved clip categories: {clipCategories}.</p>}
      <p>{withdrawing
        ? 'A clip withdrawal is pending. Capture stays off for this session.'
        : choice === 'decline' ? 'No pre-event buffers or clip transfers are created for this session.'
        : choice === 'saved' && snapshot ? 'Saved clip categories apply to this session.'
        : 'Choose whether to save clips before starting.'}</p>
    </fieldset>
    <p role="status" className="session-start-status">{starting ? 'Starting session…' : canStart ? 'Ready to start.' : ''}</p>
    {error && <p role="alert">{error}</p>}
    <div className="session-actions">
      <button ref={startButton} className="entry-action" type="button" aria-disabled={!canStart}
        onClick={() => void start()}>Start session</button>
      <button className="entry-action entry-secondary" type="button" onClick={leave}>Cancel</button>
    </div>
  </div>;
}
