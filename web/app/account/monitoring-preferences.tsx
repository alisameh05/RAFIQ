'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { privatePath } from '../account-entry/return';
import { Banner, CompactArcLoader, ShimmerButton } from '../pen';
import { CheckIcon, CircleCheckIcon, VideoIcon } from './pen-settings-icons';
import type { RequestRecordingConsent } from './recording-consent';
import { RecordingControls, useRecordingSettings } from './recording-settings';

export type Preferences = {
  cameraDeviceId: string | null;
  warningAudio: boolean;
  warningVisibility: 'default' | 'enhanced';
};

type RequestPreferences = (signal: AbortSignal, draft?: Preferences) => Promise<Preferences>;
type Camera = { deviceId: string; label: string };
type CameraCheck = { state: 'listed'; cameras: Camera[] } | {
  state: 'checking' | 'unchecked' | 'blocked' | 'missing' | 'unavailable';
};

function deviceIdIsValid(value: unknown): value is string {
  // Device IDs are opaque, origin-scoped strings.
  return typeof value === 'string' && value.length > 0 && [...value].length <= 128 &&
    !/[\u0000\uD800-\uDFFF]/u.test(value);
}

export function parsePreferences(value: unknown): Preferences {
  if (!value || typeof value !== 'object') throw new Error('Invalid preferences');
  const fields = value as Record<string, unknown>;
  const { cameraDeviceId, warningAudio, warningVisibility } = fields;
  if (Object.keys(fields).length !== 3 || !(cameraDeviceId === null || deviceIdIsValid(cameraDeviceId)) ||
      typeof warningAudio !== 'boolean' || (warningVisibility !== 'default' && warningVisibility !== 'enhanced')) {
    throw new Error('Invalid preferences');
  }
  return { cameraDeviceId, warningAudio, warningVisibility };
}

function samePreferences(first: Preferences, second: Preferences) {
  return first.cameraDeviceId === second.cameraDeviceId && first.warningAudio === second.warningAudio &&
    first.warningVisibility === second.warningVisibility;
}

async function inspectCameras(signal: AbortSignal, probe = false, selected?: Camera): Promise<CameraCheck> {
  const media = navigator.mediaDevices;
  if (!media?.enumerateDevices || !media.getUserMedia) return { state: 'unavailable' };
  try {
    let permissionGranted = probe;
    let failedDevice: string | undefined;
    if (probe) {
      try {
        const stream = await media.getUserMedia({
          audio: false,
          video: selected ? { deviceId: { exact: selected.deviceId } } : { facingMode: { ideal: 'user' } },
        });
        for (const track of stream.getTracks()) track.stop();
      } catch (error) {
        // A saved input can vanish between enumeration and opening it. Relist alternatives.
        if (!selected || !(error instanceof DOMException) ||
            !['NotFoundError', 'OverconstrainedError', 'NotReadableError'].includes(error.name)) throw error;
        failedDevice = selected.deviceId;
      }
    } else {
      const permission = await navigator.permissions?.query({ name: 'camera' }).catch(() => null);
      if (permission?.state === 'denied') return { state: 'blocked' };
      permissionGranted = permission?.state === 'granted';
    }
    signal.throwIfAborted();
    const devices = (await media.enumerateDevices()).filter((device) => device.kind === 'videoinput');
    // MediaDevices has no built-in flag. Keep unlabeled and unrecognized inputs out of the picker.
    const cameras = devices.filter((device) => device.deviceId !== failedDevice && deviceIdIsValid(device.deviceId) &&
      /\b(integrated|built[- ]in|internal)\b/i.test(device.label) &&
      !/\b(external|virtual|rear|infrared|ir)\b/i.test(device.label));
    if (cameras.length) return { state: 'listed', cameras };
    if (permissionGranted || devices.some((device) => device.label)) return { state: 'missing' };
    return { state: 'unchecked' };
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return { state: 'blocked' };
      if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') return { state: 'missing' };
    }
    return { state: 'unavailable' };
  }
}

function WarningExample({ visibility }: { visibility: Preferences['warningVisibility'] }) {
  return <div className="warning-example" data-visibility={visibility}>
    <span className="warning-example-cue" aria-hidden="true">!</span>
    <div><strong>Example warning</strong><p>Eyes closed for 2 seconds</p></div>
  </div>;
}

function PreferencesRead({ request, resume = 0, children }: {
  request: RequestPreferences;
  resume?: number;
  children: (preferences: Preferences | undefined) => React.ReactNode;
}) {
  const [load, setLoad] = useState<{ preferences: Preferences } | 'loading' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const content = useRef<HTMLDivElement>(null);
  const read = useEffectEvent((signal: AbortSignal) => typeof load === 'object' ? null : request(signal));

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void read(signal)?.then(
      (preferences) => { if (!signal.aborted) setLoad({ preferences }); },
      () => { if (!signal.aborted) setLoad('failed'); },
    );
    return () => controller.abort();
  }, [attempt, resume]);

  return <div ref={content} tabIndex={-1}>
    {load === 'loading' ? <>
      <p role="status">Loading monitoring preferences…</p>
      <div className="pen-profile-skeletons" aria-hidden="true">
        <span className="pen-profile-skeleton-field" />
        <span className="pen-profile-skeleton-line" />
      </div>
    </>
      : load === 'failed' ? <div className="pen-alert-row">
        <Banner warning>Couldn’t load monitoring preferences.</Banner>
        <button className="pen-secondary-action" type="button" onClick={() => {
          content.current?.focus();
          setLoad('loading');
          setAttempt((previous) => previous + 1);
        }}>Retry</button>
      </div>
      : null}
    {children(typeof load === 'object' ? load.preferences : undefined)}
  </div>;
}

type PreferencesEditor = {
  request: RequestPreferences;
  draft?: Preferences;
  changeDraft: (draft?: Preferences) => void;
};

export function MonitoringSettings({ resume, recording, ...editor }: PreferencesEditor & {
  resume: number;
  recording: { accountId: string; request: RequestRecordingConsent };
}) {
  const recordingEditor = useRecordingSettings(recording, resume);
  return <PreferencesRead request={editor.request} resume={resume}>
    {(preferences) => <PreferencesForm initial={preferences} recording={recordingEditor} {...editor} />}
  </PreferencesRead>;
}

function useCameraCheck() {
  const [check, setCheck] = useState<CameraCheck>({ state: 'checking' });
  const [rechecking, setRechecking] = useState(false);
  const pending = useRef<AbortController | null>(null);

  function refresh(probe: boolean, selected?: Camera) {
    if (pending.current && !pending.current.signal.aborted) return false;
    const controller = new AbortController();
    pending.current = controller;
    void inspectCameras(controller.signal, probe, selected).then((result) => {
      if (controller.signal.aborted) return;
      pending.current = null;
      setCheck(result);
      if (probe) setRechecking(false);
    });
    return true;
  }

  useEffect(() => {
    const media = navigator.mediaDevices;
    const list = () => refresh(false);
    list();
    media?.addEventListener('devicechange', list);
    return () => {
      media?.removeEventListener('devicechange', list);
      pending.current?.abort();
    };
  }, []);

  function recheck(selected?: Camera) {
    if (refresh(true, selected)) setRechecking(true);
  }

  return { check, recheck, rechecking };
}

function cameraStatus(check: CameraCheck, savedMissing: boolean, draftMissing: boolean) {
  switch (check.state) {
    case 'checking': return 'Checking camera access…';
    case 'unchecked': return 'Check camera access while stationary. RAFIQ requests camera video only.';
    case 'blocked': return 'Camera permission is blocked. Allow camera access in Chrome site permissions and Windows camera settings, then recheck.';
    case 'missing': return savedMissing
      ? 'Saved camera is unavailable. Enable your built-in camera, then recheck. You can also use automatic selection.'
      : 'No supported built-in camera was found. Enable your built-in camera, then recheck.';
    case 'unavailable': return 'Camera access is unavailable. Close other apps using the built-in camera and recheck in Chrome.';
    case 'listed':
      if (draftMissing) return 'Selected camera is unavailable. Choose an available built-in camera or recheck.';
      if (savedMissing) return 'Saved camera is unavailable. Choose an available built-in camera or recheck.';
      return 'Built-in camera found. Complete camera readiness when starting a session.';
  }
}

function PreferencesForm({ initial, request, draft: pendingDraft, changeDraft, recording }: PreferencesEditor & {
  initial: Preferences | undefined;
  recording: ReturnType<typeof useRecordingSettings>;
}) {
  const [acknowledged, setAcknowledged] = useState<Preferences>();
  const confirmed = acknowledged ?? initial;
  const draft = confirmed ? pendingDraft ?? confirmed : undefined;
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [fieldError, setFieldError] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const cameraInput = useRef<HTMLSelectElement>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const { check, recheck, rechecking } = useCameraCheck();
  const cameras = check.state === 'listed' ? check.cameras : [];
  const selected = cameras.find((camera) => camera.deviceId === draft?.cameraDeviceId);
  const savedMissing = Boolean(confirmed?.cameraDeviceId &&
    !cameras.some((camera) => camera.deviceId === confirmed.cameraDeviceId));
  const draftMissing = Boolean(draft?.cameraDeviceId && !selected && draft.cameraDeviceId !== confirmed?.cameraDeviceId);
  const dirty = Boolean(confirmed && draft && !samePreferences(confirmed, draft));
  const saving = saveState === 'saving' || recording.saveState === 'saving';
  const recordingReady = recording.dirty && !recording.review && recording.load === 'ready';
  const preferencesReady = dirty && !rechecking;
  const canSave = !saving && (preferencesReady || recordingReady);

  useEffect(() => () => pending.current?.abort(), []);

  function change(patch: Partial<Preferences>) {
    if (pending.current || !draft || !confirmed) return;
    const next = { ...draft, ...patch };
    changeDraft(samePreferences(confirmed, next) ? undefined : next);
    setSaveState('idle');
    setFieldError(false);
  }

  function save(event?: FormEvent<HTMLFormElement>, confirmOptIn = false) {
    event?.preventDefault();
    if (!canSave || pending.current) return;
    if (preferencesReady && draftMissing && !recordingReady) {
      setFieldError(true);
      cameraInput.current?.focus();
      return;
    }

    if (recordingReady && recording.optIn && !recording.allowed && !confirmOptIn) {
      confirmation.current?.showModal();
      return;
    }
    if (preferencesReady && draft) {
      if (draftMissing) setFieldError(true);
      else void savePreferences(draft);
    }
    if (recordingReady) void recording.save();
  }

  async function savePreferences(preferences: Preferences) {
    const controller = new AbortController();
    pending.current = controller;
    setSaveState('saving');
    try {
      const result = await request(controller.signal, preferences);
      if (!samePreferences(result, preferences)) throw new Error('Unconfirmed preferences');
      if (controller.signal.aborted) return;
      setAcknowledged(result);
      changeDraft();
      setFieldError(false);
      setSaveState('saved');
    } catch {
      if (!controller.signal.aborted) setSaveState('failed');
    } finally {
      pending.current = null;
    }
  }

  const cameraTone = rechecking || check.state === 'checking' || check.state === 'unchecked' ? undefined
    : check.state === 'listed' && !savedMissing && !draftMissing ? 'ok' : 'warn';

  return <form className="monitoring-form" onSubmit={save}>
    <p className="monitoring-intro">Set up your monitoring preferences while stationary.</p>
    {draft && confirmed && <>
    <section className="monitoring-section" aria-labelledby="camera-settings">
      <h2 id="camera-settings">Camera</h2>
      <div className="pen-surface-card">
        <div className="pen-camera-card-head">
          <VideoIcon />
          <label htmlFor="monitoring-camera">Built-in camera</label>
        </div>
        <select id="monitoring-camera" ref={cameraInput} value={draft.cameraDeviceId ?? ''} disabled={saving}
          aria-describedby="camera-help camera-state" aria-invalid={fieldError && draftMissing || undefined}
          onChange={(event) => change({ cameraDeviceId: event.target.value || null })}>
          <option value="">Automatic selection</option>
          {draft.cameraDeviceId !== null && !selected &&
            <option value={draft.cameraDeviceId}>
              {draft.cameraDeviceId === confirmed.cameraDeviceId ? 'Saved camera' : 'Selected camera'}
            </option>}
          {cameras.map((camera) => <option key={camera.deviceId} value={camera.deviceId}>{camera.label}</option>)}
        </select>
        <p id="camera-help">This choice applies to later sessions. Camera preview and readiness are in Start session.</p>
        <p id="camera-state" className="pen-status-inline" data-tone={cameraTone} role="status">
          {rechecking ? 'Checking camera access…' : cameraStatus(check, savedMissing, draftMissing)}
        </p>
        <div className="profile-actions">
          <button className="pen-secondary-action" type="button"
            aria-disabled={check.state === 'checking' || rechecking || saving}
            onClick={() => { if (!saving) void recheck(selected); }}>
            {rechecking && <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>}
            Recheck
          </button>
        </div>
      </div>
    </section>
    <section className="monitoring-section" aria-labelledby="warning-settings">
      <h2 id="warning-settings">Warnings</h2>
      <label className="pen-d20-switch-row">
        <span>Warning audio</span>
        <span className="pen-d20-switch-wrap">
          <input className="pen-d20-switch-input" type="checkbox" role="switch" checked={draft.warningAudio} disabled={saving}
            onChange={(event) => change({ warningAudio: event.target.checked })} />
          <span className="pen-d20-switch-track" aria-hidden="true"><span className="pen-d20-switch-thumb" /></span>
        </span>
        <span className="pen-d20-switch-state" aria-hidden="true">{draft.warningAudio ? 'On' : 'Off'}</span>
      </label>
      <fieldset className="monitoring-visibility" disabled={saving} aria-describedby="visibility-help">
        <legend>Warning visibility</legend>
        <div className="pen-segmented-radio">
          <label className="pen-segmented-option">
            <input type="radio" name="warning-visibility" checked={draft.warningVisibility === 'default'}
              onChange={() => change({ warningVisibility: 'default' })} />
            {draft.warningVisibility === 'default' && <CheckIcon />}
            <span>Default</span>
          </label>
          <label className="pen-segmented-option">
            <input type="radio" name="warning-visibility" checked={draft.warningVisibility === 'enhanced'}
              onChange={() => change({ warningVisibility: 'enhanced' })} />
            {draft.warningVisibility === 'enhanced' && <CheckIcon />}
            <span>Enhanced visibility</span>
          </label>
        </div>
      </fieldset>
      <p id="visibility-help">Enhanced visibility makes warning text and its symbol larger.</p>
      <WarningExample visibility={draft.warningVisibility} />
    </section>
    </>}
    <RecordingControls editor={recording} saving={saving} focusSave={() => saveButton.current?.focus()} />
    <dialog className="pen-dialog" ref={confirmation} aria-labelledby="confirm-recording-heading"
      onClose={() => saveButton.current?.focus()}>
      <h2 id="confirm-recording-heading">Allow video-only incident clips?</h2>
      <p>RAFIQ can save clips for your selected categories in later sessions. You can withdraw consent at any time.</p>
      <div className="pen-dialog-actions">
        <button className="pen-secondary-action" type="button" onClick={() => confirmation.current?.close()}>Cancel</button>
        <ShimmerButton className="pen-primary-action" type="button" onClick={() => {
          confirmation.current?.close();
          save(undefined, true);
        }}>Confirm recording</ShimmerButton>
      </div>
    </dialog>
    <div className="monitoring-section">
      <div className="profile-actions">
        <ShimmerButton className="pen-primary-action profile-save" type="submit" ref={saveButton}
          aria-disabled={!canSave} aria-describedby="save-preferences-help">
          {saving && <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>}
          Save
        </ShimmerButton>
        <span className="pen-status-inline profile-status" data-tone={saveState === 'saved' ? 'ok' : undefined} role="status">
          {saving ? 'Saving…' : saveState === 'saved'
            ? <><span className="pen-saved-check" aria-hidden="true"><CircleCheckIcon /></span>
              {recording.dirty ? 'Monitoring preferences saved.' : 'Saved. Changes apply to later sessions.'}</>
            : (dirty || recording.dirty) && 'Unsaved changes'}
        </span>
      </div>
      <p id="save-preferences-help">Saved changes apply to later sessions.</p>
      <p className="pen-status-inline" data-tone={recording.saveState === 'saved' ? 'ok' : undefined} role="status">
        {recording.saveState === 'saved' && <><span className="pen-saved-check" aria-hidden="true"><CircleCheckIcon /></span>Incident recording settings saved.</>}
      </p>
      {recording.saveState === 'failed' && <div className="pen-alert-row">
        <Banner warning>Couldn’t save incident recording settings. Your changes are still here.</Banner>
      </div>}
      {saveState === 'failed' && <div className="pen-alert-row">
        <Banner warning>Couldn’t save monitoring preferences. Your changes are still here.</Banner>
        <button className="pen-secondary-action" type="button" onClick={() => {
          saveButton.current?.focus();
          void save();
        }}>Retry</button>
      </div>}
    </div>
  </form>;
}

export function ReadinessPreferences({ request }: { request: RequestPreferences }) {
  return <section aria-labelledby="readiness-preferences">
    <h2 id="readiness-preferences">Saved monitoring preferences</h2>
    <PreferencesRead request={request}>{(preferences) => preferences && <ReadinessPreferenceSummary preferences={preferences} />}</PreferencesRead>
    <Link href={privatePath('monitoring')} prefetch={false}>Change monitoring preferences</Link>
  </section>;
}

function ReadinessPreferenceSummary({ preferences }: { preferences: Preferences }) {
  const { check } = useCameraCheck();
  const camera = check.state === 'listed' && check.cameras.find((item) => item.deviceId === preferences.cameraDeviceId);
  return <>
    <p>{preferences.cameraDeviceId === null ? 'Built-in camera selected automatically'
      : camera ? camera.label
      : check.state === 'listed' || check.state === 'missing' ? 'Saved camera is unavailable on this device'
      : 'Saved built-in camera preference'}</p>
    <p>Warning audio {preferences.warningAudio ? 'on' : 'off'} · {preferences.warningVisibility === 'enhanced' ? 'Enhanced visibility' : 'Default visibility'}</p>
    <WarningExample visibility={preferences.warningVisibility} />
  </>;
}
