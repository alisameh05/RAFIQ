'use client';

import { useEffect, useRef, useState } from 'react';
import { CameraPreview, type CameraReadiness } from './camera-readiness';
import type { Preferences } from './monitoring-preferences';
import { pendingRecordingWithdrawal, recordingSnapshotForSession, type RecordingConsent, type RequestRecordingConsent } from './recording-consent';
import { PrivateKeyPanel } from './private-key-panel';
import {
  GateRequest, monitoringTabId, parseSession, stableDeviceId, StartSessionPayload,
} from './session-contract';
import { verifyVisionAssets, type AssetCheck } from './vision-assets';

type Choice = 'saved' | 'decline' | 'unresolved';

export function SessionReadiness({ accountId, fixture, acceptedVersion, request,
  requestPreferences, requestRecordingConsent, requestAcceptedVersion, onCancel, onAdmitted }: {
  accountId: string;
  fixture: boolean;
  acceptedVersion: string;
  request: GateRequest;
  requestPreferences: (signal: AbortSignal) => Promise<Preferences>;
  requestRecordingConsent: RequestRecordingConsent;
  requestAcceptedVersion: (signal: AbortSignal) => Promise<string>;
  onCancel: () => void;
  onAdmitted: (sessionId: string) => void;
}) {
  const [camera, setCamera] = useState<CameraReadiness>({ state: 'unchecked', message: 'Camera is off.' });
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [consent, setConsent] = useState<RecordingConsent | null>(null);
  const [choice, setChoice] = useState<Choice>('unresolved');
  const [assets, setAssets] = useState<AssetCheck | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [online, setOnline] = useState(true);
  const [keyReady, setKeyReady] = useState(false);
  const startButton = useRef<HTMLButtonElement>(null);
  const stopCamera = useRef<(() => void) | null>(null);
  const cancel = useRef(onCancel);
  const inFlight = useRef(false);

  useEffect(() => { cancel.current = onCancel; }, [onCancel]);

  useEffect(() => {
    const cleanup = () => stopCamera.current?.();
    window.addEventListener('rafiq:camera-cleanup', cleanup);
    return () => window.removeEventListener('rafiq:camera-cleanup', cleanup);
  }, []);

  function leave() {
    stopCamera.current?.();
    onCancel();
  }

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
      stopCamera.current?.();
      cancel.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      requestPreferences(controller.signal),
      requestRecordingConsent(controller.signal),
    ]).then(([nextPreferences, nextConsent]) => {
      if (controller.signal.aborted) return;
      setPreferences(nextPreferences);
      setConsent(nextConsent);
      setChoice(nextConsent.settings.enabled && !pendingRecordingWithdrawal(accountId) ? 'saved' : 'decline');
      setLoad('ready');
    }, () => {
      if (!controller.signal.aborted) setLoad('failed');
    });
    return () => controller.abort();
    // Requests are fenced by the gate's Clerk session and this explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    void verifyVisionAssets(fixture, controller.signal).then((result) => {
      if (!controller.signal.aborted) setAssets(result);
    });
    return () => controller.abort();
  }, [fixture]);

  const snapshot = recordingSnapshotForSession(accountId, consent ?? undefined);
  const cameraReady = camera.state === 'ready';
  const recordingReady = Boolean(consent && (choice === 'decline' || (choice === 'saved' && snapshot)));
  const canStart = !starting && cameraReady && recordingReady && Boolean(preferences) && Boolean(acceptedVersion)
    && assets?.state === 'fixture' && load === 'ready' && online && keyReady;

  async function start() {
    if (!canStart || inFlight.current || !preferences || !consent || !keyReady
      || (choice === 'saved' && !snapshot) || !assets || assets.state !== 'fixture') {
      if (!cameraReady) startButton.current?.focus();
      return;
    }
    inFlight.current = true;
    setStarting(true);
    setError('');
    const controller = new AbortController();
    try {
      const [freshConsent, currentVersion] = await Promise.all([
        requestRecordingConsent(controller.signal),
        requestAcceptedVersion(controller.signal),
      ]);
      if (controller.signal.aborted) return;
      setConsent(freshConsent);

      if (currentVersion !== acceptedVersion) {
        setError('The controlled-use conditions changed. Review and accept them before starting.');
        startButton.current?.focus();
        return;
      }
      if (freshConsent.revision !== consent.revision || pendingRecordingWithdrawal(accountId)) {
        setChoice(freshConsent.settings.enabled && !pendingRecordingWithdrawal(accountId) ? choice : 'decline');
        setError('The clip choice changed. Refresh the choice before starting.');
        startButton.current?.focus();
        return;
      }
      const freshSnapshot = recordingSnapshotForSession(accountId, freshConsent);
      if (choice === 'saved' && !freshSnapshot) {
        setError('The saved clip choice is no longer eligible. Choose again before starting.');
        startButton.current?.focus();
        return;
      }

      const sessionId = crypto.randomUUID();
      const deviceId = stableDeviceId(preferences.cameraDeviceId);
      const payload: StartSessionPayload = {
        deviceId,
        startedAt: new Date().toISOString(),
        versions: assets.versions,
        readiness: {
          cameraReady: true,
          assetsReady: true,
          stationary: true,
          recordingDecision: choice === 'saved' ? 'granted' : 'declined',
          operatingMode: 'stationary',
          supervisorDelegated: false,
        },
        consentRevision: freshConsent.revision,
        monitoringTabId: monitoringTabId(),
      };
      const result = await request('/sessions/' + sessionId, controller.signal, 'PUT', payload);
      parseSession(result);
      if (controller.signal.aborted) return;
      try {
        sessionStorage.setItem('rafiq-session-recording-' + sessionId, choice === 'saved' ? 'saved' : 'decline');
        sessionStorage.setItem('rafiq-session-device-' + sessionId, payload.deviceId);
        sessionStorage.setItem('rafiq-session-camera-' + sessionId, preferences.cameraDeviceId ?? '');
        sessionStorage.setItem('rafiq-session-consent-' + sessionId, freshConsent.revision);
        sessionStorage.setItem('rafiq-session-record-categories-' + sessionId,
          JSON.stringify(freshSnapshot?.settings.behaviors ?? []));
        sessionStorage.setItem('rafiq-session-record-context-' + sessionId,
          JSON.stringify({ preSeconds: freshSnapshot?.settings.preSeconds ?? 3,
            postSeconds: freshSnapshot?.settings.postSeconds ?? 3 }));
        sessionStorage.setItem('rafiq-session-audio-' + sessionId, String(preferences.warningAudio));
        sessionStorage.setItem('rafiq-session-visibility-' + sessionId, preferences.warningVisibility);
      } catch {
        // D03 falls back to automatic camera selection when setup state cannot be kept.
      }
      onAdmitted(sessionId);
    } catch (caught) {
      if (!controller.signal.aborted) {
        const message = caught instanceof Error ? caught.message : '';
        setError(message === 'recording_consent_changed'
          ? 'The clip choice changed. Refresh the choice before starting.'
          : message === 'controlled_use_required'
            ? 'The controlled-use conditions changed. Review and accept them before starting.'
            : 'The session was not started. Check the readiness items and try again.');
        startButton.current?.focus();
      }
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }

  const rows: Array<{ label: string; value: string; ready: boolean }> = [
    { label: 'Conditions', value: acceptedVersion
      ? `Controlled-use version ${acceptedVersion} accepted while stationary.`
      : 'Checking current controlled-use acceptance.', ready: Boolean(acceptedVersion) },
    { label: 'Saved monitoring', value: preferences
      ? `${preferences.cameraDeviceId ? 'Saved built-in camera' : 'Automatic camera'}, warning audio ${preferences.warningAudio ? 'on' : 'off'}, ${preferences.warningVisibility} visibility.`
      : 'Loading saved monitoring preferences.', ready: Boolean(preferences) },
    { label: 'Camera view', value: camera.message, ready: cameraReady },
    { label: 'Vision assets', value: assets?.label ?? 'Checking vision assets…', ready: assets?.state === 'fixture' },
    { label: 'Connection', value: online ? 'Online for session admission.' : 'Offline. A new session needs an online admission.', ready: online },
    { label: 'Private key', value: keyReady ? 'Driver-bound key ready and wrapped.' : 'Preparing the driver-bound private key…', ready: keyReady },
  ];

  return <div className="session-readiness">
    <CameraPreview preferredDeviceId={preferences?.cameraDeviceId} onChange={(value) => setCamera(value)}
      registerStop={(stop) => { stopCamera.current = stop; }} />
    <section className="readiness-checks" aria-labelledby="readiness-checks-heading">
      <h2 id="readiness-checks-heading">Checks before starting</h2>
      <ul className="readiness-list">
        {rows.map((row) => <li key={row.label} data-ready={row.ready}>
          <strong>{row.label}</strong><span>{row.value}</span>
        </li>)}
      </ul>
      {load === 'failed' && <div className="profile-actions">
        <p role="alert">Couldn’t load the saved monitoring or recording choice.</p>
        <button className="entry-action entry-secondary" type="button"
          onClick={() => { setLoad('loading'); setAttempt((value) => value + 1); }}>Retry</button>
      </div>}
    </section>
    {load === 'ready' && preferences && <PrivateKeyPanel accountId={accountId}
      deviceId={stableDeviceId(preferences.cameraDeviceId)} request={request} onReady={() => setKeyReady(true)} />}
    <fieldset className="recording-choice" disabled={load !== 'ready'}>
      <legend>Recording for this session</legend>
      {consent?.settings.enabled && !pendingRecordingWithdrawal(accountId)
        ? <label className="monitoring-choice">
          <input type="radio" name="session-recording" checked={choice === 'saved'}
            onChange={() => setChoice('saved')} />
          <span>Use saved clip choice ({consent.revision})</span>
        </label>
        : null}
      <label className="monitoring-choice">
        <input type="radio" name="session-recording" checked={choice === 'decline'}
          onChange={() => setChoice('decline')} />
        <span>Don’t save clips this session</span>
      </label>
      <p>{pendingRecordingWithdrawal(accountId)
        ? 'A clip withdrawal is pending. Capture stays off for this session.'
        : choice === 'decline' ? 'No pre-event buffers or clip transfers are created for this session.'
          : 'Saved clip categories apply to this session.'}</p>
    </fieldset>
    <p role="status" className="session-start-status">{starting ? 'Starting session…' : ''}</p>
    {error && <p role="alert">{error}</p>}
    <div className="session-actions">
      <button ref={startButton} className="entry-action" type="button" aria-disabled={!canStart}
        onClick={() => void start()}>Start session</button>
      <button className="entry-action entry-secondary" type="button" onClick={leave}>Cancel</button>
    </div>
  </div>;
}
