'use client';

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { CameraPreview, type CameraReadiness } from './camera-readiness';
import { makeDetection, makeObservationInterval, type IntervalStatus } from './local-records';
import {
  createIndexedDbPrivateStore, privateStoreCallbacks,
  type KeyHandle, type PrivateStore, type QueueCounts,
} from './private-store';
import { GateRequest, parseSession, sessionDeviceId, type SessionRecord } from './session-contract';
import { deriveCues, syntheticScenarioCues, VisionFrameScheduler, type SyntheticScenario } from './vision-frame';
import { createWarningPolicy, type PolicyEvent, type PolicySnapshot } from './warning-policy';
import { enqueueEncryptedClip, queuedClips, updateQueuedClip, decryptQueuedClip, clearClipStore } from './clip-private-store';
import { IncidentClipCapture } from './incident-clips';

const behaviorLabels = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use',
  eating: 'Eating', drinking: 'Drinking',
};

const cueLabels = {
  drowsiness: 'sustained eye closure', distraction: 'off-task gaze',
  phoneUse: 'phone context with handling', eating: 'hand-to-mouth with food',
  drinking: 'hand-to-mouth with a drink container',
};

const fixtureScenarios: Array<{ name: SyntheticScenario; label: string }> = [
  { name: 'quiet', label: 'Quiet view' },
  { name: 'drowsiness', label: 'Synthetic drowsiness' },
  { name: 'distraction', label: 'Synthetic distraction' },
  { name: 'phoneUse', label: 'Synthetic phone use' },
  { name: 'eating', label: 'Synthetic eating' },
  { name: 'drinking', label: 'Synthetic drinking' },
  { name: 'obstruction', label: 'Synthetic obstruction' },
  { name: 'loss', label: 'Synthetic feed loss' },
];

function elapsedLabel(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

export function LiveSession({ sessionId, accountId, boundDeviceId, fixture = false, request, headingRef, onEnded }: {
  sessionId: string;
  accountId: string;
  boundDeviceId?: string;
  fixture?: boolean;
  request: GateRequest;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onEnded: (sessionId: string) => void;
}) {
  const [record, setRecord] = useState<SessionRecord | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [camera, setCamera] = useState<CameraReadiness>({ state: 'unchecked', message: 'Camera is off.' });
  const [elapsed, setElapsed] = useState(0);
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<PolicySnapshot>(() => createWarningPolicy().snapshot());
  const [announcement, setAnnouncement] = useState('');
  const [scenarioName, setScenarioName] = useState<SyntheticScenario>('quiet');
  const [keyState, setKeyState] = useState<'checking' | 'ready' | 'failed'>('checking');
  const [keyId, setKeyId] = useState('');
  const [counts, setCounts] = useState<QueueCounts>({
    pending: 0, retryable: 0, committed: 0, duplicate: 0, blocked: 0,
  });
  const [syncMessage, setSyncMessage] = useState('Private records are prepared locally.');
  const start = useRef(0);
  const inFlight = useRef(false);
  const stopCamera = useRef<(() => void) | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const endButton = useRef<HTMLButtonElement>(null);
  const stayButton = useRef<HTMLButtonElement>(null);
  const confirmEndButton = useRef<HTMLButtonElement>(null);
  const policy = useRef(createWarningPolicy());
  const scheduler = useRef(new VisionFrameScheduler(async (frame) => deriveCues(frame.cues)));
  const generation = useRef(0);
  const frameId = useRef(0);
  const scenario = useRef<SyntheticScenario>('quiet');
  const processing = useRef(false);
  const deviceId = useRef('');
  const recordRef = useRef<SessionRecord | null>(null);
  const store = useRef<PrivateStore | null>(null);
  const key = useRef<KeyHandle | null>(null);
  const intervalCursor = useRef({ atMs: 0, status: 'usable' as IntervalStatus });
  const endingRef = useRef(false);
  const pendingWrites = useRef<Set<Promise<boolean>>>(new Set());
  const clipCapture = useRef<IncidentClipCapture | null>(null);
  const clipUploadInFlight = useRef(false);
  const clipStream = useRef<MediaStream | null>(null);
  const consentRevision = useRef('');

  useEffect(() => {
    const controller = new AbortController();
    request('/sessions/' + sessionId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      const parsed = parseSession(result);
      recordRef.current = parsed;
      setRecord(parsed);
      setLoad('ready');
    }, () => {
      if (!controller.signal.aborted) setLoad('failed');
    });
    return () => controller.abort();
    // The request is fenced by the gate's Clerk session and this explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, attempt]);

  useEffect(() => {
    if (load !== 'ready' || !record) return;
    start.current = Date.parse(record.startedAt);
    const timer = window.setInterval(() => setElapsed(Math.max(0, Date.now() - start.current)), 1000);
    return () => window.clearInterval(timer);
  }, [load, record]);

  useEffect(() => {
    if (load !== 'ready' || !record) return;
    let active = true;
    const device = boundDeviceId || sessionDeviceId(sessionId);
    deviceId.current = device;
    if (boundDeviceId) {
      try { sessionStorage.setItem('rafiq-session-device-' + sessionId, boundDeviceId); } catch { /* storage may be unavailable */ }
    }
    const instance = createIndexedDbPrivateStore(privateStoreCallbacks(request, sessionId));
    store.current = instance;
    void instance.ensureKey(accountId, deviceId.current).then((handle) => {
      if (!active) return;
      key.current = handle;
      setKeyId(handle.keyId);
      setKeyState('ready');
    }).catch(() => {
      if (active) setKeyState('failed');
    });
    return () => {
      active = false;
      store.current = null;
      key.current = null;
    };
    // The private store is bound to the gate's current authorized driver and session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, boundDeviceId, load, record, sessionId]);

  useEffect(() => {
    if (load !== 'ready' || ending || keyState !== 'ready') return;
    uploadQueuedClips();
    const timer = window.setInterval(() => { void syncNow(); uploadQueuedClips(); }, 2000);
    const online = () => { void syncNow(); };
    window.addEventListener('online', online);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', online);
    };
    // The loop reads refs and is fenced by key custody, load and end state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ending, keyState, load]);

  useEffect(() => () => {
    generation.current += 1;
    scheduler.current.discardGeneration(generation.current);
    stopCamera.current?.();
  }, []);

  function trackWrite(write: Promise<unknown>): Promise<boolean> {
    const tracked = write.then(() => true, () => false).finally(() => {
      pendingWrites.current.delete(tracked);
    });
    pendingWrites.current.add(tracked);
    return tracked;
  }

  function enqueueInterval(snapshot: PolicySnapshot, nowMs: number) {
    const instance = store.current;
    const current = recordRef.current;
    if (endingRef.current || !instance || !key.current || !current) return;
    const cursor = intervalCursor.current;
    if (cursor.atMs === 0) {
      cursor.atMs = Math.max(0, nowMs - 100);
      return;
    }
    if (nowMs - cursor.atMs < 1000) return;
    const status: IntervalStatus = snapshot.paused
      ? snapshot.pauseReason === 'observationLoss' ? 'observationLoss' : 'deliberatePause'
      : 'usable';
    const behaviors = status === 'usable'
      ? snapshot.classes.filter((entry) => entry.positive).map((entry) => entry.behavior) : [];
    const reason = status === 'observationLoss' ? 'Synthetic whole-feed loss'
      : status === 'deliberatePause' ? 'Synthetic deliberate pause' : null;
    void trackWrite(instance.enqueue(accountId, sessionId, key.current, makeObservationInterval(
      { sessionId, versions: current.versions },
      Math.round(cursor.atMs), Math.round(nowMs), status, behaviors, reason,
    )).then(() => refreshCounts())).then((ok) => {
      if (!ok) setSyncMessage('Local record storage failed.');
    });
    cursor.atMs = nowMs;
    cursor.status = status;
  }

  function prepareClipCapture(incidentId: string, behaviors: string[] = []) {
    if (clipChoice !== 'saved' || !key.current || !clipStream.current) return;
    let selected: string[] = [];
    let context = { preSeconds: 3, postSeconds: 3 };
    try {
      selected = JSON.parse(sessionStorage.getItem('rafiq-session-record-categories-' + sessionId) ?? '[]');
      context = JSON.parse(sessionStorage.getItem('rafiq-session-record-context-' + sessionId) ??
        '{"preSeconds":3,"postSeconds":3}') as { preSeconds: number; postSeconds: number };
    } catch { return; }
    if (!behaviors.some((behavior) => selected.includes(behavior))) return;
    const capture = new IncidentClipCapture(clipStream.current, consentRevision.current, incidentId);
    if (capture.start(context)) clipCapture.current = capture;
  }

  function uploadQueuedClips() {
    if (!store.current || !key.current || clipUploadInFlight.current) return;
    clipUploadInFlight.current = true;
    const activeKey = key.current.key;
    void (async () => {
      for (const clip of await queuedClips(accountId, sessionId)) {
        if (clip.state === 'published' || clip.state === 'unavailable' || clip.state === 'uploading') continue;
        await updateQueuedClip({ ...clip, state: clip.truncated ? 'truncated' : 'uploading' });
        const blob = await decryptQueuedClip(activeKey, clip);
        await request('/sessions/' + sessionId + '/incidents/' + clip.incidentId,
          new AbortController().signal, 'PUT', undefined);
        const registered = await request('/clips/' + clip.clipId, new AbortController().signal, 'PUT', {
          incidentId: clip.incidentId,
          consentRevision: clip.consentRevision,
          capturedAt: clip.capturedAt,
          durationMs: clip.durationMs,
          byteLength: clip.byteLength,
          truncated: clip.truncated,
        });
        if (registered.state === 'unavailable') {
          await updateQueuedClip({ ...clip, state: 'unavailable', unavailableReason:
            typeof registered.unavailableReason === 'string' ? registered.unavailableReason : 'quota' });
          continue;
        }
        const result = await request('/clips/' + clip.clipId + '/content', new AbortController().signal, 'PUT', blob);
        await updateQueuedClip({ ...clip, state: result.state === 'available'
          ? clip.truncated ? 'truncated' : 'published'
          : 'unavailable', unavailableReason: typeof result.unavailableReason === 'string'
            ? result.unavailableReason : 'transferRejected' });
      }
    })().catch(async () => {
      for (const clip of await queuedClips(accountId, sessionId)) {
        if (clip.state !== 'published' && clip.state !== 'truncated' && clip.state !== 'unavailable') {
          await updateQueuedClip({ ...clip, state: 'retryable', unavailableReason: 'transferInterrupted' });
        }
      }
    }).finally(() => { clipUploadInFlight.current = false; });
  }

  function applyEvents(events: PolicyEvent[]) {
    if (events.length === 0) return;
    for (const event of events) {
      if (event.type === 'loss') {
        generation.current += 1;
        scheduler.current.discardGeneration(generation.current);
        setAnnouncement('Observation lost. The warning was cleared and monitoring is paused.');
      } else if (event.type === 'viewRestored') {
        setAnnouncement('View restored. Monitoring remains paused until you resume.');
      } else if (event.type === 'warning') {
        setAnnouncement('Warning: ' + event.behaviors.map((code) => behaviorLabels[code]).join(' and ') + '.');
      } else if (event.type === 'escalation') {
        setAnnouncement('Stronger warning: ' + event.behaviors.map((code) => behaviorLabels[code]).join(' and ') + '.');
        if (event.incidentId) {
          const incidentUrl = '/sessions/' + sessionId + '/incidents/' + event.incidentId
            + '?behaviors=' + encodeURIComponent(event.behaviors.join(','));
          void request(incidentUrl, new AbortController().signal, 'PUT', undefined);
          prepareClipCapture(event.incidentId, event.behaviors);
        }
      } else if (event.type === 'repeat') {
        setAnnouncement('Warning repeated after cooldown.');
      } else if (event.type === 'recovery') {
        setAnnouncement('Incident closed after sustained recovery.');
        const capture = clipCapture.current;
        capture?.beginPostContext();
        clipCapture.current = null;
        if (capture) void capture.stop().then(async (descriptor) => {
          if (!descriptor || !key.current) return;
          const blob = await capture.blob();
          if (!blob) return;
          await enqueueEncryptedClip(key.current.key, accountId, deviceId.current, sessionId,
            descriptor.incidentId, descriptor.consentRevision, blob, descriptor);
          uploadQueuedClips();
        });
      } else if (event.type === 'pause') {
        setAnnouncement('Monitoring paused.');
      } else if (event.type === 'resume') {
        setAnnouncement('Monitoring resumed with fresh observation.');
      } else if (event.type === 'acknowledged') {
        setAnnouncement('Warning acknowledged.');
      }
    }
    setSnapshot(policy.current.snapshot());
    enqueueEvents(events);
  }

  useEffect(() => {
    if (load !== 'ready' || ending) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (!active || processing.current) return;
      processing.current = true;
      const frame = {
        frameId: ++frameId.current,
        capturedAtMs: performance.now(),
        generation: generation.current,
        cues: syntheticScenarioCues(scenario.current),
      };
      scheduler.current.submit(frame);
      void scheduler.current.settle().then(() => {
        if (!active) return;
        const events = scheduler.current.takeResults().flatMap((result) => policy.current.ingest(result));
        applyEvents(events);
        const current = policy.current.snapshot();
        if (events.length === 0) setSnapshot(current);
        enqueueInterval(current, performance.now());
      }).finally(() => {
        processing.current = false;
      });
    }, 100);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
    // The fixture loop reads refs and local functions; it is fenced by load and end state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, ending]);

  useEffect(() => {
    if (load !== 'ready' || ending || endingRef.current) return;
    if (camera.state === 'ready') {
      applyEvents(policy.current.restoreObservation(performance.now()));
      return;
    }
    if (camera.state === 'unchecked' || camera.state === 'requesting') return;
    applyEvents(policy.current.forceObservationLoss(performance.now()));
    // Real camera loss is fenced by load and end state; the policy lives in a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera.state, ending, load]);

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ scenario?: SyntheticScenario }>).detail;
      if (detail?.scenario) {
        scenario.current = detail.scenario;
        setScenarioName(detail.scenario);
      }
    };
    window.addEventListener('rafiq-fixture-cue', listener);
    return () => window.removeEventListener('rafiq-fixture-cue', listener);
  }, []);

  function changeScenario(name: SyntheticScenario) {
    scenario.current = name;
    setScenarioName(name);
  }

  function retry() {
    setLoad('loading');
    setAttempt((value) => value + 1);
  }

  async function refreshCounts() {
    if (!store.current) return;
    const next = await store.current.counts(accountId, sessionId);
    if (!ending) setCounts(next);
  }

  async function syncNow(quiet = true) {
    if (!store.current || keyState !== 'ready' || ending) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (!quiet) setSyncMessage('Offline. Required records stay encrypted on this device.');
      return false;
    }
    try {
      const result = await store.current.flush(accountId, sessionId, deviceId.current);
      await refreshCounts();
      const total = counts.committed + counts.duplicate + result.committed;
      setSyncMessage(result.remaining === 0
        ? `${total} required record${total === 1 ? '' : 's'} committed with durable receipts.`
        : `${result.remaining} required record${result.remaining === 1 ? '' : 's'} waiting for sync.`);
      return result.remaining === 0;
    } catch {
      if (!quiet) setSyncMessage('Sync failed. The encrypted records remain queued for retry.');
      return false;
    }
  }

  function enqueueEvents(events: PolicyEvent[]) {
    const instance = store.current;
    const current = recordRef.current;
    if (endingRef.current || !instance || !key.current || !current) return;
    for (const event of events) {
      if (!['warning', 'escalation', 'repeat'].includes(event.type)) continue;
      const behavior = event.behaviors[0];
      if (!behavior) continue;
      void trackWrite(instance.enqueue(accountId, sessionId, key.current, makeDetection(
        { sessionId, versions: current.versions }, behavior,
        Math.max(0, Math.round(event.atMs) - 1000), Math.round(event.atMs) + 100,
        event.level === 2 ? 1 : 0.5,
      )).then(() => refreshCounts())).then((ok) => {
        if (!ok) setSyncMessage('Local record storage failed.');
      });
    }
  }

  function openEndDialog() {
    dialog.current?.showModal();
    stayButton.current?.focus();
  }

  function trapDialogFocus(event: ReactKeyboardEvent<HTMLDialogElement>) {
    if (event.key !== 'Tab' || !stayButton.current || !confirmEndButton.current) return;
    if (event.shiftKey && document.activeElement === stayButton.current) {
      event.preventDefault();
      confirmEndButton.current.focus();
    } else if (!event.shiftKey && document.activeElement === confirmEndButton.current) {
      event.preventDefault();
      stayButton.current.focus();
    }
  }

  useEffect(() => {
    const withdraw = () => {
      void clipCapture.current?.stop();
      clipCapture.current = null;
      void clearClipStore(accountId);
    };
    window.addEventListener('rafiq:recording-withdrawal', withdraw);
    return () => window.removeEventListener('rafiq:recording-withdrawal', withdraw);
  }, [accountId]);

  function pauseMonitoring() {
    applyEvents(policy.current.pause('deliberate', performance.now()));
  }

  function resumeMonitoring() {
    generation.current += 1;
    scheduler.current.discardGeneration(generation.current);
    applyEvents(policy.current.resume(performance.now()));
  }

  function acknowledge() {
    const incident = snapshot.activeIncident;
    if (incident) applyEvents(policy.current.acknowledge(incident.id, performance.now()));
  }

  async function end() {
    if (inFlight.current || endingRef.current) return;
    inFlight.current = true;
    endingRef.current = true;
    setEnding(true);
    setError('');
    generation.current += 1;
    scheduler.current.discardGeneration(generation.current);
    stopCamera.current?.();
    const controller = new AbortController();
    try {
      const writes = await Promise.allSettled([...pendingWrites.current]);
      if (writes.some((outcome) => outcome.status !== 'fulfilled' || outcome.value !== true)) {
        throw new Error('Local record storage failed');
      }
      const drained = await syncNow(false);
      if (!drained) throw new Error('Required records remain queued');
      const committed = store.current
        ? await store.current.committedIds(accountId, sessionId) : [];
      if (committed.length === 0) {
        setError('Required records are still queued. Connect and sync before ending the session.');
        endingRef.current = false;
        setEnding(false);
        endButton.current?.focus();
        return;
      }
      await request('/sessions/' + sessionId + '/finalization', controller.signal, 'PUT', {
        kind: 'normal', endedAt: new Date().toISOString(), elapsedMs: Math.max(0, Date.now() - start.current),
        requiredItemIds: committed,
      });
      if (!controller.signal.aborted) onEnded(sessionId);
    } catch {
      if (!controller.signal.aborted) {
        setError('The session could not be ended. The camera is off. Try again.');
        endingRef.current = false;
        setEnding(false);
        endButton.current?.focus();
      }
    } finally {
      inFlight.current = false;
    }
  }

  consentRevision.current = typeof window === 'undefined' ? ''
    : sessionStorage.getItem('rafiq-session-consent-' + sessionId) ?? '';
  const clipChoice = typeof window === 'undefined' ? null
    : sessionStorage.getItem('rafiq-session-recording-' + sessionId);
  const preferred = typeof window === 'undefined' ? null
    : sessionStorage.getItem('rafiq-session-camera-' + sessionId);
  const warningClasses = snapshot.classes.filter((entry) => entry.level > 0);
  const unavailableClasses = snapshot.classes.filter((entry) => !entry.available).map((entry) => behaviorLabels[entry.behavior]);
  const warningText = warningClasses.map((entry) =>
    `${behaviorLabels[entry.behavior]} (${cueLabels[entry.behavior]} for ${(entry.dwellMs / 1000).toFixed(1)} s)`).join('; ');
  const statusText = snapshot.paused
    ? snapshot.pauseReason === 'observationLoss'
      ? 'Observation-loss pause. No stale warning is shown; monitoring stays paused until you resume.'
      : 'Deliberate pause. Monitoring is stopped; End remains available.'
    : warningClasses.length > 0
      ? `Warning: ${warningText}.`
      : unavailableClasses.length > 0
        ? `Quiet in observable classes. Unavailable: ${unavailableClasses.join(', ')}.`
        : 'Quiet. No qualifying behavior in observable classes.';
  const warningLevel = warningClasses.some((entry) => entry.level === 2) ? 2 : warningClasses.length ? 1 : 0;

  return <div className="session-workspace">
    <h1 ref={headingRef} tabIndex={-1}>Monitoring session</h1>
    {load === 'loading' && <p role="status">Loading session…</p>}
    {load === 'failed' && <div className="profile-actions">
      <p role="alert">This session is unavailable.</p>
      <button className="entry-action entry-secondary" type="button" onClick={retry}>Retry</button>
    </div>}
    {load === 'ready' && record && <>
      <p className="session-timer" role="status">Session time {elapsedLabel(elapsed)}</p>
      <p className="entry-notice">Synthetic cue fixture only. Camera frames are not analyzed by a model in this build.</p>
      {ending ? <p role="status">Stopping camera and ending session…</p>
        : <CameraPreview preferredDeviceId={preferred || null} onChange={(value) => setCamera(value)}
          registerStop={(stop) => { stopCamera.current = stop; }}
          registerStream={(stream) => { clipStream.current = stream; }} />}
      <section className="live-status" data-warning-level={warningLevel} role="status" aria-live="polite">
        <p>{warningLevel > 0 && <span aria-hidden="true">⚠ </span>}{statusText}</p>
        <p className="visually-hidden" aria-live="polite">{announcement}</p>
      </section>
      <section className="session-state" aria-labelledby="session-state-heading">
        <h2 id="session-state-heading">Live state</h2>
        <dl>
          <dt>Observation</dt><dd>{snapshot.paused ? 'Paused' : 'Synthetic cue injection at 10 Hz'}</dd>
          <dt>Camera</dt><dd>{ending ? 'Off' : camera.message}</dd>
          <dt>Incident</dt><dd>{snapshot.activeIncident
            ? `${snapshot.activeIncident.behaviors.map((code) => behaviorLabels[code]).join(' + ')} · ${snapshot.activeIncident.id}`
            : 'None'}</dd>
          <dt>Recording</dt>
          <dd>{clipChoice === 'saved' ? 'Saved clip choice would apply in a qualified build. No buffers are created here.'
            : 'Recording off for this session'}</dd>
          <dt>Private key</dt><dd>{keyState === 'ready'
            ? `Ready (${keyId.slice(0, 8)}…), memory-only; IndexedDB holds ciphertext and wrap.`
            : keyState === 'failed' ? 'Unavailable for this driver. Reauthentication is required.'
              : 'Checking driver-bound key custody…'}</dd>
          <dt>Records</dt><dd>{counts.committed + counts.duplicate} committed, {counts.pending} pending,
            {counts.retryable} retryable, {counts.blocked} blocked</dd>
        </dl>
      </section>
      <section className="session-records" aria-labelledby="session-records-heading">
        <h2 id="session-records-heading">Session records</h2>
        <p role="status" data-state={keyState}>{syncMessage}</p>
        <p>Encrypted local fixture records are not validated measurements, analytics or detection evidence.</p>
        <div className="session-actions">
          <button className="entry-action entry-secondary" type="button"
            disabled={keyState !== 'ready' || ending} onClick={() => void syncNow(false)}>Sync records now</button>
        </div>
      </section>
      {fixture && <section className="synthetic-cues" aria-labelledby="synthetic-cues-heading">
        <h2 id="synthetic-cues-heading">Synthetic cue injection</h2>
        <p>Current fixture: {scenarioName}. These buttons inject labelled cues; they are not model results.</p>
        <div className="session-actions">
          {fixtureScenarios.map((item) => <button key={item.name} className="entry-action entry-secondary" type="button"
            aria-pressed={scenarioName === item.name} onClick={() => changeScenario(item.name)}>{item.label}</button>)}
        </div>
      </section>}
      <div className="session-actions">
        <button className="entry-action entry-secondary" type="button" onClick={pauseMonitoring}
          disabled={snapshot.paused}>Pause monitoring</button>
        <button className="entry-action entry-secondary" type="button" onClick={resumeMonitoring}
          disabled={!snapshot.paused || !snapshot.viewUsable}>Resume monitoring</button>
        <button className="entry-action entry-secondary" type="button" onClick={acknowledge}
          disabled={!snapshot.activeIncident}>Acknowledge warning</button>
        <button ref={endButton} className="entry-action" type="button" onClick={openEndDialog}>End session</button>
      </div>
      {error && <p role="alert">{error}</p>}
      <dialog ref={dialog} className="profile-dialog" onKeyDown={trapDialogFocus}
        onClose={() => endButton.current?.focus()}>
        <h2>End this session?</h2>
        <p>The session is parked. Ending stops the camera and closes the record window.</p>
        <div className="session-actions">
          <button ref={stayButton} className="entry-action" type="button"
            onClick={() => dialog.current?.close()}>Stay in session</button>
          <button ref={confirmEndButton} className="entry-action entry-secondary" type="button"
            onClick={() => void end()}>End session</button>
        </div>
      </dialog>
    </>}
  </div>;
}
