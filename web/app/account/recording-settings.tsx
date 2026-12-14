'use client';

import Link from 'next/link';
import { discardUnsentClips } from './clip-private-store';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { Banner, CompactArcLoader } from '../pen';
import {
  AlertCircleIcon, ArrowRightIcon, CheckIcon, CircleCheckIcon, CircleOffIcon, MinusIcon, PlusIcon,
} from './pen-settings-icons';
import {
  acknowledgeRecordingWithdrawal, beginRecordingWithdrawal, defaultClipPreferences, pendingRecordingWithdrawal,
  RecordingRevisionConflict, recordingSnapshotForSession, sameClipPreferences, subscribeToRecordingWithdrawal,
  type ClipPreferences, type RecordingConsent, type RequestRecordingConsent,
} from './recording-consent';

type ConsentSource = { accountId: string; request: RequestRecordingConsent };

export function useRecordingSettings({ accountId, request }: ConsentSource, resume = 0) {
  const [current, setCurrent] = useState<RecordingConsent>();
  const [load, setLoad] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [draft, setDraft] = useState<ClipPreferences>();
  const [optIn, setOptIn] = useState(false);
  const [review, setReview] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [withdrawalPending, setWithdrawalPending] = useState(() =>
    typeof window !== 'undefined' && Boolean(pendingRecordingWithdrawal(accountId)));
  const [withdrawing, setWithdrawing] = useState(false);
  const [unconfirmedEnable, setUnconfirmedEnable] = useState(false);
  const active = useRef<AbortController | null>(null);
  const localWithdrawal = useRef(false);
  const behaviorLabels = current?.catalog.behaviors ?? {};
  const values = draft ?? current?.settings ?? defaultClipPreferences;
  const preferences = { ...values, behaviors: values.behaviors.filter((code) => Object.hasOwn(behaviorLabels, code)) };
  const allowed = load === 'ready' && !withdrawalPending && Boolean(recordingSnapshotForSession(accountId, current));
  const enabled = allowed || optIn;
  const dirty = Boolean(current && !withdrawalPending && (optIn || (current.settings.enabled &&
    draft && !sameClipPreferences(draft, current.settings))));

  function replaceOperation() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    return controller;
  }

  async function read(checkDraft = true) {
    const controller = replaceOperation();
    setLoad('loading');
    try {
      const consent = await request(controller.signal);
      if (controller.signal.aborted) return;
      if (checkDraft && dirty &&
          (current?.revision !== consent.revision || current.catalog.version !== consent.catalog.version)) setReview(true);
      setCurrent(consent);
      setLoad('ready');
    } catch {
      if (!controller.signal.aborted) setLoad('failed');
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  const refresh = useEffectEvent(() => {
    if (!active.current) void read();
  });

  const syncWithdrawal = useEffectEvent(() => {
    const pending = Boolean(pendingRecordingWithdrawal(accountId));
    if (localWithdrawal.current) return;
    setWithdrawalPending(pending);
    setOptIn(false);
    setDraft(undefined);
    setReview(false);
    setUnconfirmedEnable(false);
    setSaveState('idle');
    void read(false);
  });

  useEffect(() => {
    const unsubscribe = subscribeToRecordingWithdrawal(accountId, () => syncWithdrawal());
    return () => {
      unsubscribe();
      active.current?.abort();
      active.current = null;
    };
  }, [accountId]);

  useEffect(() => {
    refresh();
  }, [resume]);

  function update(patch: Partial<ClipPreferences>) {
    setDraft({ ...preferences, ...patch });
    setSaveState('idle');
  }

  function chooseOptIn(checked: boolean) {
    setOptIn(checked);
    setSaveState('idle');
  }

  async function save() {
    if (!current || !dirty || !enabled || review || load !== 'ready' || active.current ||
        pendingRecordingWithdrawal(accountId)) return;
    const controller = replaceOperation();
    const settings = { ...preferences, enabled: true };
    setSaveState('saving');
    setUnconfirmedEnable(true);
    try {
      const confirmed = await request(controller.signal, { expectedRevision: current.revision, settings });
      if (controller.signal.aborted || pendingRecordingWithdrawal(accountId)) return;
      if (confirmed.revision === current.revision || !confirmed.settings.enabled ||
          !sameClipPreferences(confirmed.settings, settings)) {
        throw new Error('Recording settings were not acknowledged');
      }
      setCurrent(confirmed);
      setDraft(undefined);
      setOptIn(false);
      setUnconfirmedEnable(false);
      setSaveState('saved');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof RecordingRevisionConflict) {
        setUnconfirmedEnable(false);
        setReview(true);
        setSaveState('idle');
        await read();
      } else {
        setSaveState('failed');
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  async function withdraw(onConfirmed: () => void) {
    if (localWithdrawal.current) return;
    localWithdrawal.current = true;
    const controller = replaceOperation();
    const { signal } = controller;
    const marker = beginRecordingWithdrawal(accountId);
    const discard = discardUnsentClips(accountId).then(() => true, () => false);
    setWithdrawalPending(true);
    setWithdrawing(true);
    setOptIn(false);
    setDraft(undefined);
    setReview(false);
    setUnconfirmedEnable(false);
    setSaveState('idle');

    async function submit(consent: RecordingConsent) {
      const confirmed = await request(signal, {
        expectedRevision: consent.revision, settings: { ...consent.settings, enabled: false },
      });
      if (confirmed.revision === consent.revision || confirmed.settings.enabled) {
        throw new Error('Recording withdrawal was not acknowledged');
      }
      return confirmed;
    }

    let acknowledged = false;
    try {
      const consent = current ?? await request(signal);
      let confirmed: RecordingConsent;
      try {
        confirmed = await submit(consent);
      } catch (error) {
        if (!(error instanceof RecordingRevisionConflict)) throw error;
        confirmed = await submit(await request(signal));
      }
      if (!await discard || signal.aborted || !acknowledgeRecordingWithdrawal(accountId, marker) ||
          pendingRecordingWithdrawal(accountId)) return;
      onConfirmed();
      setCurrent(confirmed);
      setLoad('ready');
      acknowledged = true;
      setWithdrawalPending(false);
    } catch {
      // Keep the local stop until the account acknowledges withdrawal.
    } finally {
      localWithdrawal.current = false;
      if (active.current === controller) {
        active.current = null;
        setWithdrawing(false);
        // A newer tab can complete withdrawal while this request is still in flight.
        if (!signal.aborted && !acknowledged && !pendingRecordingWithdrawal(accountId)) {
          setWithdrawalPending(false);
          void read(false);
        }
      }
    }
  }

  return {
    current, load, allowed, behaviorLabels, preferences, optIn, enabled, dirty, review, saveState,
    withdrawalPending, withdrawing, unconfirmedEnable, retry: read, save, update, chooseOptIn, withdraw,
    acceptReview: () => setReview(false),
  };
}

type RecordingEditor = ReturnType<typeof useRecordingSettings>;

function recordingStatus(editor: RecordingEditor, privacy: boolean) {
  if (editor.withdrawalPending) return 'Recording stopped on this device. Account update pending.';
  if (editor.load === 'loading') return privacy ? 'Checking…' : 'Checking recording consent…';
  if (editor.load === 'failed') return 'Couldn’t check recording status.';
  if (editor.allowed) return privacy ? 'Allowed for selected incidents' : 'Recording allowed';
  return privacy ? 'Off' : 'Recording off';
}

function statusTone(editor: RecordingEditor) {
  if (editor.withdrawalPending || editor.load === 'failed') return 'warn';
  if (editor.load === 'ready' && editor.allowed) return 'ok';
  return undefined;
}

function StatusIcon({ editor }: { editor: RecordingEditor }) {
  if (editor.withdrawalPending || editor.load === 'failed') return <AlertCircleIcon />;
  if (editor.load === 'loading') return <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>;
  if (editor.allowed) return <CircleCheckIcon />;
  return <CircleOffIcon />;
}

function RecordingStatus({ editor, privacy = false }: { editor: RecordingEditor; privacy?: boolean }) {
  const status = useRef<HTMLParagraphElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const showWithdraw = !privacy && (editor.withdrawalPending || editor.current?.settings.enabled || editor.unconfirmedEnable);
  const tone = statusTone(editor);
  const statusLine = <p ref={status} tabIndex={-1} role="status" className="pen-status-inline" data-tone={tone}>
    <StatusIcon editor={editor} />
    {recordingStatus(editor, privacy)}
  </p>;
  if (privacy) {
    return <>
      {statusLine}
      {editor.load === 'failed' && !editor.withdrawalPending &&
        <button className="pen-secondary-action" type="button" onClick={() => {
          status.current?.focus();
          void editor.retry();
        }}>Retry recording status</button>}
    </>;
  }
  return <div className="pen-surface-card">
    {statusLine}
    {editor.load === 'failed' && !editor.withdrawalPending && <div className="profile-actions">
      <button className="pen-secondary-action" type="button" onClick={() => {
        status.current?.focus();
        void editor.retry();
      }}>Retry recording status</button>
    </div>}
    {showWithdraw && <>
      <p id="recording-withdrawal-help">Withdrawal stops capture, discards unsent clips and blocks pending publication. Monitoring and warnings continue.</p>
      <div className="profile-actions">
        <button ref={action} className="pen-secondary-action" type="button" aria-disabled={editor.withdrawing}
          aria-describedby="recording-withdrawal-help" onClick={() => void editor.withdraw(() => {
            if (document.activeElement === action.current) status.current?.focus();
          })}>
          {editor.withdrawing && <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>}
          {editor.withdrawing ? 'Updating account…' : editor.withdrawalPending ? 'Retry withdrawal' : 'Withdraw recording consent'}
        </button>
      </div>
    </>}
  </div>;
}

export function RecordingControls({ editor, saving, focusSave }: {
  editor: RecordingEditor;
  saving: boolean;
  focusSave: () => void;
}) {
  const disabled = saving || !editor.enabled || editor.load !== 'ready' || editor.withdrawalPending;
  const { preferences } = editor;
  function toggle(behavior: string, checked: boolean) {
    editor.update({ behaviors: checked ? [...preferences.behaviors, behavior]
      : preferences.behaviors.filter((selected) => selected !== behavior) });
  }
  return <section className="monitoring-section" aria-labelledby="incident-recording">
    <h2 id="incident-recording">Incident recording</h2>
    <RecordingStatus editor={editor} />
    <p>Monitoring stays available with recording off.</p>
    {editor.load === 'ready' && !editor.allowed && !editor.withdrawalPending &&
      <label className="pen-d20-checkbox">
        <input type="checkbox" checked={editor.optIn} disabled={saving}
          onChange={(event) => editor.chooseOptIn(event.target.checked)} />
        <span className="pen-d20-checkbox-box" aria-hidden="true">{editor.optIn && <CheckIcon />}</span>
        <span>Allow video-only incident clips</span>
      </label>}
    {editor.optIn && !editor.allowed && <p>Opt-in is a draft until you save and confirm it.</p>}
    {!editor.enabled && <p>Choose to allow recording to edit categories and context.</p>}
    <fieldset className="monitoring-visibility" disabled={disabled} aria-describedby="recording-empty-help">
      <legend>Behaviors to record</legend>
      <div className="pen-behavior-grid">
        {Object.entries(editor.behaviorLabels).map(([behavior, label]) => {
          const checked = preferences.behaviors.includes(behavior);
          return <label key={behavior} className="pen-d20-checkbox">
            <input type="checkbox" checked={checked}
              onChange={(event) => toggle(behavior, event.target.checked)} />
            <span className="pen-d20-checkbox-box" aria-hidden="true">{checked && <CheckIcon />}</span>
            <span>{label}</span>
          </label>;
        })}
      </div>
    </fieldset>
    <p id="recording-empty-help">With no categories selected, no incidents match for recording.</p>
    <fieldset className="recording-context" disabled={disabled}>
      <legend>Clip context</legend>
      <DurationField id="recording-before" label="Before incident" value={preferences.preSeconds}
        disabled={disabled} onChange={(preSeconds) => editor.update({ preSeconds })} />
      <DurationField id="recording-after" label="After incident" value={preferences.postSeconds}
        disabled={disabled} onChange={(postSeconds) => editor.update({ postSeconds })} />
    </fieldset>
    <p>Clips are video-only. Each clip is limited to 30 seconds and 20 MB.</p>
    <details className="pen-d20-disclosure">
      <summary>How clips are saved</summary>
      <p>If a clip reaches either limit, RAFIQ keeps the first segment and labels it “Available first segment.”
        The live feed and unused temporary context stay on this device.</p>
    </details>
    <p><Link className="pen-arrow-link" href={privatePath('privacy')} prefetch={false}>Privacy<ArrowRightIcon /></Link></p>
    {editor.review && <div className="pen-surface-card">
      <Banner warning>Recording consent changed. Review the current settings and your draft before saving again.</Banner>
      {editor.load === 'ready' && editor.current && <>
        <p>Current categories: {editor.current.settings.behaviors.flatMap((key) =>
          Object.hasOwn(editor.behaviorLabels, key) ? [editor.behaviorLabels[key]] : []).join(', ') || 'None'}.
          {' '}Current context: {durationLabel(editor.current.settings.preSeconds)} before and {durationLabel(editor.current.settings.postSeconds)} after.</p>
        <div className="profile-actions">
          <button className="pen-secondary-action" type="button" onClick={() => {
            editor.acceptReview();
            focusSave();
          }}>I reviewed the current settings and draft</button>
        </div>
      </>}
    </div>}
  </section>;
}

function durationLabel(seconds: number) {
  return seconds + (seconds === 1 ? ' second' : ' seconds');
}

function DurationField({ id, label, value, disabled, onChange }: {
  id: string;
  label: string;
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return <div className="pen-duration-field">
    <div className="pen-duration-head">
      <label htmlFor={id}>{label}</label>
    </div>
    <div className="pen-duration-stepper">
      <button className="pen-step-button" type="button" aria-label={`Decrease ${label.toLowerCase()} seconds`}
        disabled={disabled || value <= 0} onClick={() => onChange(Math.max(0, value - 1))}>
        <MinusIcon />
      </button>
      <select id={id} value={value} onChange={(event) => onChange(Number(event.target.value))}>
        {[0, 1, 2, 3, 4, 5].map((seconds) =>
          <option key={seconds} value={seconds}>{durationLabel(seconds)}</option>)}
      </select>
      <button className="pen-step-button" type="button" aria-label={`Increase ${label.toLowerCase()} seconds`}
        disabled={disabled || value >= 5} onClick={() => onChange(Math.min(5, value + 1))}>
        <PlusIcon />
      </button>
    </div>
    <div className="pen-duration-track" data-step={value} aria-hidden="true">
      <div className="pen-duration-track-rail">
        <span className="pen-duration-track-fill" />
        <span className="pen-duration-track-thumb" />
      </div>
    </div>
    <div className="pen-duration-scale" aria-hidden="true">
      <span>0 s</span>
      <span>5 s</span>
    </div>
  </div>;
}

export function RecordingPrivacy({ request, accountId, resume }: ConsentSource & { resume: number }) {
  const editor = useRecordingSettings({ request, accountId }, resume);
  return <section className="pen-privacy-consent-row" aria-labelledby="privacy-recording">
    <div className="pen-privacy-consent-head">
      <h2 id="privacy-recording">Incident recording</h2>
      <RecordingStatus editor={editor} privacy />
    </div>
    <p>RAFIQ can save video-only clips for selected incident categories when consent is on. Monitoring runs with recording off.</p>
    <p>Withdrawing consent stops capture, discards unsent clips and blocks pending publication.</p>
    <Link className="pen-arrow-link" href={privatePath('monitoring') + '#incident-recording'} prefetch={false}>
      Manage recording<ArrowRightIcon />
    </Link>
  </section>;
}
