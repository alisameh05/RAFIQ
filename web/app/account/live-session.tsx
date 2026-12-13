'use client';

import Link from 'next/link';
import { SafetyMotionGuard } from '../pen/safety';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { CameraPreview, type CameraReadiness } from './camera-readiness';
import { EmergencyDispatch, attemptLabel, attemptTime, attemptTimeoutMs, confirmationTimeoutMs, type DispatchStatus } from './emergency-dispatch';
import { createEmergencyFixture, hasSupervisorAuthorization, type FixtureEmergency } from './emergency-fixture';
import {
  DATASET_BEHAVIOR_LABELS, makeDatasetRecord, makeDetection, makeIncident, makeObservationInterval,
  makeWarning, makeWarningAcknowledgment, type DatasetAlertState, type DatasetBehaviorLabel,
  type DatasetHeadPose, type IntervalStatus, type LocalItem,
} from './local-records';
import {
  createIndexedDbPrivateStore, privateStoreCallbacks,
  type KeyHandle, type PrivateStore, type QueueCounts,
} from './private-store';
import { GateRequest, parseSession, sessionDeviceId, sessionHref, type FinalizationPayload, type SessionRecord } from './session-contract';
import { deriveCues, syntheticScenarioCues, VisionFrameScheduler, type BehaviorCode, type FrameCues, type SyntheticScenario } from './vision-frame';
import { deriveLiveHudState } from './live-telemetry';
import { behaviorLabel, summarizeDriverState } from './vision-cues';
import { createWarningPolicy, LIVE_OBSERVATION_TIMING, type PolicyEvent, type PolicySnapshot } from './warning-policy';
import { observeCamera } from './vision-client';
import { takeVisionHandoff, type VisionHandoff } from './vision-handoff';
import bundlePin from './vision-bundle-pin.json';
import { discardUnsentClips, enqueueEncryptedClip } from './clip-private-store';
import { syncQueuedClips } from './clip-sync';
import { pendingRecordingWithdrawal, subscribeToRecordingWithdrawal } from './recording-consent';
import {
  admittedClipPreferences, IncidentClipCapture, type ClipDescriptor, type ClipPreferences,
} from './incident-clips';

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
  { name: 'ordinaryBlink', label: 'Synthetic ordinary blink' },
  { name: 'isolatedYawn', label: 'Synthetic isolated yawn' },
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

function stored(key: string) {
  if (typeof window === 'undefined') return null;
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

const DEFAULT_CLIP_CONTEXT: ClipPreferences = { preSeconds: 3, postSeconds: 3 };

function storedClipContext(sessionId: string): ClipPreferences {
  if (typeof window === 'undefined') return DEFAULT_CLIP_CONTEXT;
  try {
    const value = JSON.parse(sessionStorage.getItem('rafiq-session-record-context-' + sessionId) ?? '');
    return admittedClipPreferences(value.preSeconds, value.postSeconds);
  } catch {
    return DEFAULT_CLIP_CONTEXT;
  }
}

function storedClipCategories(sessionId: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const value = JSON.parse(sessionStorage.getItem('rafiq-session-record-categories-' + sessionId) ?? '[]');
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

const emergencyStatus: Record<FixtureEmergency['state'], string> = {
  waiting: 'Waiting for sustained qualifying drowsiness.',
  countdown: 'Contact alert countdown started. Cancel contact alert is available.',
  canceled: 'Contact alert canceled.',
  cleared: 'Contact alert stopped. Continuous observation is unavailable.',
  recovered: 'Contact alert stopped. Drowsiness was no longer observed.',
  observationLost: 'Contact alert stopped. Observation was lost.',
  paused: 'Contact alert stopped. Monitoring was paused.',
  completed: 'Cancellation window elapsed. No contact alert was sent.',
  revoked: 'Contact alerts withheld. Supervisor access revoked.',
  ended: 'Contact alert stopped. The session ended.',
};

export function LiveSession({ sessionId, accountId, boundDeviceId, fixture = false, liveRuntime = false, supervised = false,
  syntheticDispatch = false, request, headingRef, onEndingChange, onEnded }: {
  sessionId: string;
  accountId: string;
  boundDeviceId?: string;
  fixture?: boolean;
  liveRuntime?: boolean;
  supervised?: boolean;
  syntheticDispatch?: boolean;
  request: GateRequest;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onEndingChange?: (ending: boolean) => void;
  onEnded: (sessionId: string) => void;
}) {
  const effectiveFixture = fixture && !liveRuntime;
  const monitoringSupported = effectiveFixture || liveRuntime;
  const [record, setRecord] = useState<SessionRecord | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [camera, setCamera] = useState<CameraReadiness>({ state: 'unchecked', message: 'Camera is off.' });
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [handoff, setHandoff] = useState<VisionHandoff | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [ending, setEnding] = useState(false);
  const [endingBlocked, setEndingBlocked] = useState(false);
  const [cameraClosedForEnd, setCameraClosedForEnd] = useState(false);
  const [error, setError] = useState('');
  const [snapshot, setSnapshot] = useState<PolicySnapshot>(() => createWarningPolicy().snapshot());
  const [latestCues, setLatestCues] = useState<FrameCues | null>(null);
  const [audioEnabled, setAudioEnabled] = useState(() => stored('rafiq-session-audio-' + sessionId) === 'true');
  const [announcement, setAnnouncement] = useState('');
  const [emergency, setEmergency] = useState<FixtureEmergency>({ state: 'waiting', deadlineMs: null });
  const [countdownSeconds, setCountdownSeconds] = useState(0);
  const [dispatchStatus, setDispatchStatus] = useState<DispatchStatus>({ attempts: [] });
  const [passive, setPassive] = useState(false);
  const [scenarioName, setScenarioName] = useState<SyntheticScenario>('quiet');
  const [keyState, setKeyState] = useState<'checking' | 'ready' | 'failed'>('checking');
  const [keyId, setKeyId] = useState('');
  const [counts, setCounts] = useState<QueueCounts>({
    pending: 0, retryable: 0, committed: 0, duplicate: 0, blocked: 0,
  });
  const [syncMessage, setSyncMessage] = useState('Private records are prepared locally.');
  const start = useRef(0);
  const monotonicOrigin = useRef(0);
  const inFlight = useRef(false);
  const stopCamera = useRef<(() => void) | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const countdownHeading = useRef<HTMLHeadingElement>(null);
  const emergencyOutcome = useRef<HTMLParagraphElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const dialogCancelButton = useRef<HTMLButtonElement>(null);
  const focusAfterDialog = useRef<'countdown' | 'outcome' | null>(null);
  const lastEmergencyState = useRef<FixtureEmergency['state']>('waiting');
  const endButton = useRef<HTMLButtonElement>(null);
  const stayButton = useRef<HTMLButtonElement>(null);
  const confirmEndButton = useRef<HTMLButtonElement>(null);
  const policy = useRef(createWarningPolicy(undefined, effectiveFixture ? undefined : LIVE_OBSERVATION_TIMING));
  const scheduler = useRef(new VisionFrameScheduler(async (frame) => deriveCues(frame.cues)));
  const generation = useRef(0);
  const hasLiveCameraLoss = useRef(false);
  const audioEnabledRef = useRef(audioEnabled);
  audioEnabledRef.current = audioEnabled;
  const emergencyFixture = useRef(createEmergencyFixture());
  const dispatch = useRef<EmergencyDispatch | null>(null);
  const simulatedMotion = useRef(false);
  const frameId = useRef(0);
  const scenario = useRef<SyntheticScenario>('quiet');
  const processing = useRef(false);
  const deviceId = useRef('');
  const recordRef = useRef<SessionRecord | null>(null);
  const store = useRef<PrivateStore | null>(null);
  const key = useRef<KeyHandle | null>(null);
  const intervalCursor = useRef({ atMs: 0, status: 'usable' as IntervalStatus });
  const liveInterval = useRef<{ atMs: number; status: IntervalStatus; behaviors: BehaviorCode[] }>({
    atMs: 0, status: 'observationLoss', behaviors: [],
  });
  const lastDatasetSample = useRef<{
    atMs: number;
    behavior: DatasetBehaviorLabel;
    alert: DatasetAlertState;
    headPose: DatasetHeadPose | null;
  } | null>(null);
  const lastLiveFrame = useRef<number | null>(null);
  const endingRef = useRef(false);
  const endIntent = useRef<{ endedAt: string; elapsedMs: number; payload?: FinalizationPayload } | null>(null);
  const endRequest = useRef<AbortController | null>(null);
  const endConfirmed = useRef(false);
  const clearEndingOnUnmount = useEffectEvent(() => {
    if (!endConfirmed.current) onEndingChange?.(false);
  });
  const localWriteFailed = useRef(false);
  const pendingWrites = useRef<Set<Promise<boolean>>>(new Set());
  const clipBuffer = useRef<IncidentClipCapture | null>(null);
  const clipCapture = useRef<IncidentClipCapture | null>(null);
  const clipUploadScope = useRef<AbortController | null>(null);
  const clipUploadInFlight = useRef(false);
  const syncInFlight = useRef<Promise<boolean> | null>(null);
  const clipIncidents = useRef(new Map<string, { behaviors: Set<string>; startMs?: number }>());
  const [recordingWithdrawn, setRecordingWithdrawn] = useState(() => pendingRecordingWithdrawal(accountId));
  const consentRevision = useRef('');
  const audio = useRef<AudioContext | null>(null);
  const playingTone = useRef<OscillatorNode | null>(null);

  consentRevision.current = stored('rafiq-session-consent-' + sessionId) ?? '';
  const clipChoice = stored('rafiq-session-recording-' + sessionId);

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
    monotonicOrigin.current = performance.now() - Math.max(0, Date.now() - start.current);
    const timer = window.setInterval(() => setElapsed(Math.max(0, Date.now() - start.current)), 1000);
    return () => window.clearInterval(timer);
  }, [load, record]);

  useEffect(() => {
    if (effectiveFixture || load !== 'ready' || record?.state !== 'active' || record.versions.model !== bundlePin.sha256) return;
    const next = takeVisionHandoff(accountId, sessionId);
    if (!next) return;
    const reveal = window.setTimeout(() => setHandoff(next), 0);
    const close = () => {
      next.client.close();
      for (const track of next.stream.getTracks()) track.stop();
    };
    window.addEventListener('rafiq:camera-cleanup', close);
    return () => {
      window.clearTimeout(reveal);
      window.removeEventListener('rafiq:camera-cleanup', close);
      close();
    };
  }, [accountId, effectiveFixture, load, record, sessionId]);

  useEffect(() => {
    if (load !== 'ready' || !record) return;
    deviceId.current = boundDeviceId || sessionDeviceId(sessionId);
    if (boundDeviceId) {
      try { sessionStorage.setItem('rafiq-session-device-' + sessionId, boundDeviceId); } catch { /* storage may be unavailable */ }
    }
  }, [boundDeviceId, load, record, sessionId]);

  useEffect(() => {
    if (!monitoringSupported || load !== 'ready' || !record) return;
    let active = true;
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
  }, [accountId, boundDeviceId, load, monitoringSupported, record, sessionId]);

  const clipCompleted = useEffectEvent(async (descriptor: ClipDescriptor, blob: Blob, signal: AbortSignal) => {
    const incident = clipIncidents.current.get(descriptor.incidentId);
    clipIncidents.current.delete(descriptor.incidentId);
    if (!key.current) return;
    await enqueueEncryptedClip(key.current, accountId, sessionId,
      { ...descriptor, incidentStartMs: incident?.startMs }, [...(incident?.behaviors ?? [])], blob, signal)
      .then(() => uploadQueuedClips())
      .catch(() => { /* Required records and local warnings remain independent. */ });
  });

  useEffect(() => {
    if (!video || clipChoice !== 'saved' || load !== 'ready'
      || record?.state !== 'active' || camera.state !== 'ready' || snapshot.paused
      || cameraClosedForEnd || recordingWithdrawn || keyState !== 'ready') {
      clipBuffer.current?.discard();
      clipBuffer.current = null;
      clipCapture.current = null;
      return;
    }
    const captureScope = new AbortController();
    const incidents = clipIncidents.current;
    const buffer = new IncidentClipCapture(video, (descriptor, blob) => clipCompleted(descriptor, blob, captureScope.signal));
    if (!buffer.startBuffering(storedClipContext(sessionId))) return;
    clipBuffer.current = buffer;
    return () => {
      captureScope.abort();
      buffer.discard();
      incidents.clear();
      if (clipBuffer.current === buffer) clipBuffer.current = null;
      if (clipCapture.current === buffer) clipCapture.current = null;
    };
  }, [camera.state, cameraClosedForEnd, clipChoice, keyState, load, record, recordingWithdrawn,
    sessionId, snapshot.paused, video]);

  useEffect(() => {
    if (load !== 'ready' || ending || keyState !== 'ready') return;
    const controller = new AbortController();
    clipUploadScope.current = controller;
    uploadQueuedClips();
    const timer = window.setInterval(() => { void syncNow(); uploadQueuedClips(); }, 2000);
    const online = () => { void syncNow(); uploadQueuedClips(); };
    window.addEventListener('online', online);
    return () => {
      controller.abort();
      clipUploadScope.current = null;
      window.clearInterval(timer);
      window.removeEventListener('online', online);
    };
    // The loop reads refs and is fenced by key custody, load and end state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ending, keyState, load]);

  useEffect(() => {
    if (load !== 'ready') return;
    // Leave a recovery marker only when the tab is interrupted before a verified end.
    const marker = 'rafiq-session-interrupted-' + sessionId;
    const mark = () => {
      if (endConfirmed.current) return;
      try {
        sessionStorage.setItem(marker, JSON.stringify({
          at: new Date().toISOString(),
          lastDurableObservationMs: Math.max(0, Math.round(performance.now())),
        }));
      } catch {
        // Restricted storage cannot record the marker; recovery stays unavailable.
      }
    };
    window.addEventListener('pagehide', mark);
    return () => window.removeEventListener('pagehide', mark);
  }, [load, sessionId]);

  useEffect(() => () => {
    generation.current += 1;
    scheduler.current.discardGeneration(generation.current);
    clipBuffer.current?.discard();
    clipBuffer.current = null;
    clipCapture.current = null;
    stopCamera.current?.();
    endRequest.current?.abort();
    clearEndingOnUnmount();
    void audio.current?.close().catch(() => undefined);
  }, []);

  const requestContact = useEffectEvent<GateRequest>((path, signal, method, body) => request(path, signal, method, body));

  useEffect(() => {
    if (!syntheticDispatch || !monitoringSupported || !supervised) return;
    const live = new EmergencyDispatch(
      sessionId, (path, signal, method, body) => requestContact(path, signal, method, body),
      setDispatchStatus, (deadlineMs) => emergencyFixture.current.extendCancellationWindow(deadlineMs),
      confirmationTimeoutMs(liveRuntime), attemptTimeoutMs(liveRuntime),
    );
    dispatch.current = live;
    const offline = () => {
      live.stop('disconnected');
      emergencyFixture.current.clear();
    };
    const online = () => live.reconnect();
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      dispatch.current = null;
      live.close();
    };
  }, [liveRuntime, monitoringSupported, sessionId, supervised, syntheticDispatch]);

  function stopTone() {
    if (!playingTone.current) return;
    const tone = playingTone.current;
    playingTone.current = null;
    try { tone.stop(); } catch { /* The audio node may already be unavailable. */ }
  }

  function showEmergency(current: FixtureEmergency, now: number) {
    if (current.state !== lastEmergencyState.current) {
      const reason = current.state;
      if (reason === 'canceled' || reason === 'recovered' || reason === 'paused'
        || reason === 'observationLost' || reason === 'ended' || reason === 'revoked') {
        dispatch.current?.stop(reason);
      } else if (reason === 'cleared' || (reason === 'waiting'
        && (lastEmergencyState.current === 'countdown' || lastEmergencyState.current === 'completed'))) {
        dispatch.current?.stop('observationLost');
      }
      if (lastEmergencyState.current === 'countdown') {
        if (dialogCancelButton.current && document.activeElement === dialogCancelButton.current) {
          focusAfterDialog.current = 'outcome';
          dialog.current?.close();
        } else if (document.activeElement === cancelButton.current) {
          emergencyOutcome.current?.focus();
        }
      }
    }
    lastEmergencyState.current = current.state;
    setEmergency(current);
    setCountdownSeconds(current.deadlineMs === null ? 0 : Math.max(0, Math.ceil((current.deadlineMs - now) / 1000)));
  }

  function audibleWarning(level: number) {
    if (!audioEnabledRef.current || typeof AudioContext === 'undefined') return;
    const context = audio.current ??= new AudioContext();
    void context.resume().catch(() => undefined);
    stopTone();
    const tone = context.createOscillator();
    const gain = context.createGain();
    const now = context.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(0.08, now + 0.02);
    gain.gain.linearRampToValueAtTime(0, now + 0.17);
    tone.frequency.value = level === 2 ? 880 : 660;
    tone.connect(gain).connect(context.destination);
    tone.onended = () => {
      tone.disconnect();
      gain.disconnect();
      if (playingTone.current === tone) playingTone.current = null;
    };
    playingTone.current = tone;
    tone.start(now);
    tone.stop(now + 0.18);
  }

  function trackWrite(write: Promise<unknown>): Promise<boolean> {
    const tracked = write.then(() => true, () => false).finally(() => {
      pendingWrites.current.delete(tracked);
    });
    pendingWrites.current.add(tracked);
    return tracked;
  }

  function enqueue(item: LocalItem) {
    const instance = store.current;
    if (!instance || !key.current) return;
    const write = instance.enqueue(accountId, sessionId, key.current, item).catch((error) => {
      localWriteFailed.current = true;
      setSyncMessage('Local record storage failed.');
      throw error;
    });
    void trackWrite(write).then((ok) => {
      if (ok) void refreshCounts().catch(() => undefined);
    });
  }

  function enqueueInterval(current: PolicySnapshot, nowMs: number, force = false) {
    const instance = store.current;
    const session = recordRef.current;
    if ((!force && endingRef.current) || !instance || !key.current || !session) return;
    if (!effectiveFixture) {
      const previous = liveInterval.current;
      const atMs = Math.round(nowMs);
      const status: IntervalStatus = current.pauseReason === 'deliberate' ? 'deliberatePause'
        : current.paused || !current.viewUsable ? 'observationLoss' : 'usable';
      const behaviors = status === 'usable' ? current.classes.filter((entry) => entry.available).map((entry) => entry.behavior) : [];
      const changed = status !== previous.status || behaviors.join(',') !== previous.behaviors.join(',');
      if (atMs >= previous.atMs && (changed || force || atMs - previous.atMs >= 1_000)) {
        if (atMs > previous.atMs) {
          const reason = previous.status === 'observationLoss' ? 'No fresh observation'
            : previous.status === 'deliberatePause' ? 'Deliberate pause' : null;
          enqueue(makeObservationInterval({ sessionId, versions: session.versions }, previous.atMs,
            atMs, previous.status, previous.behaviors, reason));
        }
        liveInterval.current = { atMs, status, behaviors };
      }
      return;
    }
    const cursor = intervalCursor.current;
    if (Math.round(nowMs) <= Math.round(cursor.atMs) || (!force && nowMs - cursor.atMs < 1000)) return;
    const status: IntervalStatus = current.paused
      ? current.pauseReason === 'observationLoss' ? 'observationLoss' : 'deliberatePause'
      : 'usable';
    // Whole-feed loss has an empty observable set; other states list the classes still available.
    const behaviors = status === 'usable' ? current.classes.filter((entry) => entry.positive).map((entry) => entry.behavior) : [];
    const reason = status === 'observationLoss' ? 'Whole-feed loss'
      : status === 'deliberatePause' ? 'Deliberate pause' : null;
    enqueue(makeObservationInterval(
      { sessionId, versions: session.versions },
      Math.round(cursor.atMs), Math.round(nowMs), status, behaviors, reason,
    ));
    cursor.atMs = nowMs;
    cursor.status = status;
  }

  function enqueueDatasetObservation(current: PolicySnapshot, cues: FrameCues | null, nowMs: number) {
    const instance = store.current;
    const session = recordRef.current;
    if (endingRef.current || !instance || !key.current || !session) return;
    if (current.paused || !current.viewUsable || !cues?.feedUsable) return;
    const sessionElapsedMs = Math.max(0, Date.now() - start.current);
    const atMs = Math.max(0, Math.min(sessionElapsedMs, Math.round(nowMs)));
    const warningClasses = current.classes.filter((entry) => entry.level > 0);
    const alert: DatasetAlertState = warningClasses.length > 0 ? 'ON' : 'OFF';
    let behavior: DatasetBehaviorLabel;
    if (warningClasses.length > 0) {
      behavior = behaviorLabel(warningClasses[0].behavior);
    } else if (cues.telemetry && (DATASET_BEHAVIOR_LABELS as readonly string[]).includes(cues.telemetry.driverState)) {
      behavior = cues.telemetry.driverState as DatasetBehaviorLabel;
    } else {
      const summarized = summarizeDriverState(true, cues.positive).driverState;
      behavior = summarized === 'Observation Lost' ? 'Normal' : summarized;
    }
    const activePositive = current.classes.filter((entry) => entry.positive);
    const rawConfidence = warningClasses.length > 0
      ? Math.max(...warningClasses.map((entry) => cues.confidenceByBehavior?.[entry.behavior] ?? cues.confidence))
      : activePositive.length > 0
        ? Math.max(...activePositive.map((entry) => cues.confidenceByBehavior?.[entry.behavior] ?? cues.confidence))
        : cues.confidence;
    const confidence = Math.max(0, Math.min(1, Number.isFinite(rawConfidence) ? rawConfidence : 0));
    const rawEar = cues.telemetry?.ear ?? null;
    const ear = rawEar !== null && Number.isFinite(rawEar) ? Math.max(0, Math.min(2, rawEar)) : null;
    const headPose = cues.telemetry?.headPose ?? null;
    const previous = lastDatasetSample.current;
    if (!previous || behavior !== previous.behavior || alert !== previous.alert
      || headPose !== previous.headPose || atMs - previous.atMs >= 1_000) {
      lastDatasetSample.current = { atMs, behavior, alert, headPose };
      enqueue(makeDatasetRecord(
        { sessionId, versions: session.versions },
        { atMs, behavior, ear, headPose, confidence, alert },
      ));
    }
  }

  function prepareClipCapture(incidentId: string, behaviors: string[], incidentStartMs?: number) {
    if (clipChoice !== 'saved' || recordingWithdrawn || !key.current) return;
    const prior = clipIncidents.current.get(incidentId);
    if (prior) {
      for (const behavior of behaviors) prior.behaviors.add(behavior);
      return;
    }
    const categories = storedClipCategories(sessionId);
    if (!behaviors.some((behavior) => categories.includes(behavior))) return;
    clipIncidents.current.set(incidentId, {
      behaviors: new Set(behaviors),
      startMs: incidentStartMs === undefined ? undefined : Math.round(incidentStartMs),
    });
    const buffer = clipBuffer.current;
    if (!clipCapture.current && buffer?.capture(incidentId, consentRevision.current)) {
      clipCapture.current = buffer;
      return;
    }
    const signal = clipUploadScope.current?.signal;
    if (signal && !signal.aborted) {
      void enqueueEncryptedClip(key.current, accountId, sessionId, {
        clipId: crypto.randomUUID(), incidentId, consentRevision: consentRevision.current,
        capturedAt: new Date().toISOString(), durationMs: 1, byteLength: 0, truncated: false,
      }, behaviors, new Blob(), signal).catch(() => undefined);
    }
  }

  function uploadQueuedClips() {
    const handle = key.current;
    const signal = clipUploadScope.current?.signal;
    if (!signal || signal.aborted || !handle || recordingWithdrawn || clipUploadInFlight.current) return;
    clipUploadInFlight.current = true;
    void syncQueuedClips({
      accountId, sessionId, deviceId: handle.deviceId, request, signal, unlock: async () => handle,
    }).catch(() => { /* The encrypted item remains queued for retry. */ })
      .finally(() => { clipUploadInFlight.current = false; });
  }

  function applyEvents(events: PolicyEvent[], force = false) {
    if (events.length === 0) return;
    const warning = events.reduce((level, event) => Math.max(level, event.level ?? 0), 0);
    if (warning > 0 && !force) {
      try { audibleWarning(warning); } catch { /* The visual warning remains available. */ }
    }
    for (const event of events) {
      if (event.type === 'loss') {
        if (supervised) showEmergency(emergencyFixture.current.clear('observationLost'), event.atMs);
        stopTone();
        generation.current += 1;
        scheduler.current.discardGeneration(generation.current);
        setAnnouncement('Observation lost. The warning was cleared and monitoring is paused.');
      } else if (event.type === 'viewRestored') {
        setAnnouncement('View restored. Monitoring remains paused until you resume.');
      } else if (event.type === 'warning') {
        setAnnouncement('Warning: ' + event.behaviors.map((code) => behaviorLabels[code]).join(' and ') + '.');
        if (event.incidentId) prepareClipCapture(event.incidentId, event.behaviors, event.incidentStartMs);
      } else if (event.type === 'escalation') {
        setAnnouncement('Stronger warning: ' + event.behaviors.map((code) => behaviorLabels[code]).join(' and ') + '.');
        if (event.incidentId) {
          if (navigator.onLine) {
            const query = new URLSearchParams({ behaviors: event.behaviors.join(',') });
            void request('/sessions/' + sessionId + '/incidents/' + event.incidentId + '?' + query,
              new AbortController().signal, 'PUT').catch(() => { /* Clip sync carries its own registration. */ });
          }
          prepareClipCapture(event.incidentId, event.behaviors, event.incidentStartMs);
        }
      } else if (event.type === 'repeat') {
        setAnnouncement('Warning repeated after cooldown.');
      } else if (event.type === 'incidentClosed' && event.incidentId) {
        const captured = clipIncidents.current.get(event.incidentId);
        if (captured) {
          for (const behavior of event.behaviors) captured.behaviors.add(behavior);
          if (event.incidentStartMs !== undefined) captured.startMs = Math.round(event.incidentStartMs);
        }
        if (!force) {
          setAnnouncement('Incident closed after sustained recovery.');
          const capture = clipCapture.current;
          clipCapture.current = null;
          capture?.beginPostContext();
        }
      } else if (event.type === 'pause' && event.reason !== 'observationLoss') {
        if (supervised) showEmergency(emergencyFixture.current.clear('paused'), event.atMs);
        stopTone();
        setAnnouncement('Monitoring paused.');
      } else if (event.type === 'resume') {
        setAnnouncement('Monitoring resumed with fresh observation.');
      } else if (event.type === 'acknowledged') {
        setAnnouncement('Warning acknowledged.');
      }
    }
    const current = policy.current.snapshot();
    if (!effectiveFixture && !force) enqueueInterval(current, Math.max(...events.map((event) => event.atMs)));
    setSnapshot(current);
    enqueueEvents(events, force);
  }

  function evaluateSupervisedEmergency(
    cues: Parameters<typeof policy.current.ingest>[0]['cues'],
    capturedAtMs: number,
    current: ReturnType<typeof policy.current.snapshot>,
  ) {
    if (!supervised || current.paused) return;
    const now = performance.now();
    const { availability, positive } = cues;
    const next = availability.drowsiness
      ? emergencyFixture.current.observe(capturedAtMs, positive.drowsiness === true, now)
      : emergencyFixture.current.clear();
    if (next.state === 'countdown' && lastEmergencyState.current !== 'countdown' && current.activeIncident) {
      dispatch.current?.start(current.activeIncident.id);
    }
    showEmergency(next, now);
    if (availability.drowsiness && positive.drowsiness === true && current.viewUsable) {
      // EmergencyDispatch measures sample freshness and challenge sequencing on performance.now().
      dispatch.current?.observe(Math.min(now, monotonicOrigin.current + capturedAtMs), next.state === 'completed');
    }
  }

  useEffect(() => {
    if (!effectiveFixture || load !== 'ready' || cameraClosedForEnd) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (!active || processing.current) return;
      processing.current = true;
      const frame = {
        frameId: ++frameId.current,
        capturedAtMs: clock(),
        generation: generation.current,
        cues: syntheticScenarioCues(scenario.current),
      };
      scheduler.current.submit(frame);
      void scheduler.current.settle().then(() => {
        if (!active || endIntent.current) return;
        const results = scheduler.current.takeResults();
        const events = results.flatMap((result) => policy.current.ingest(result));
        applyEvents(events);
        const current = policy.current.snapshot();
        if (events.length === 0) setSnapshot(current);
        const latest = results.at(-1);
        if (latest) {
          setLatestCues(latest.cues);
          enqueueDatasetObservation(current, latest.cues, latest.capturedAtMs);
          evaluateSupervisedEmergency(latest.cues, latest.capturedAtMs, current);
        }
        enqueueInterval(current, clock());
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
  }, [effectiveFixture, load, cameraClosedForEnd, supervised]);

  // Session time: milliseconds since the server-recorded start, for live and synthetic frames alike.
  // Observation intervals, events and elapsedMs share this clock so they tile one timeline.
  function clock() {
    return Math.max(0, performance.now() - monotonicOrigin.current);
  }

  function markMissingFrames(now: number) {
    const last = lastLiveFrame.current;
    const current = policy.current.snapshot();
    if (last !== null && now - last > LIVE_OBSERVATION_TIMING.maxContinuousGapMs && !current.paused) {
      enqueueInterval({ ...current, viewUsable: false }, last);
    }
  }

  const readClock = useEffectEvent(clock);
  const observe = useEffectEvent((frame: { capturedAtMs: number; generation: number }, cues: Parameters<typeof policy.current.ingest>[0]['cues']) => {
    if (endIntent.current) return;
    markMissingFrames(frame.capturedAtMs);
    lastLiveFrame.current = frame.capturedAtMs;
    setLatestCues(cues);
    const events = cues.feedUsable ? policy.current.restoreObservation(frame.capturedAtMs) : [];
    events.push(...policy.current.ingest({ ...frame, frameId: ++frameId.current, cues }));
    applyEvents(events);
    const current = policy.current.snapshot();
    if (events.length === 0) {
      enqueueInterval(current, frame.capturedAtMs);
      setSnapshot(current);
    }
    enqueueDatasetObservation(current, cues, frame.capturedAtMs);
    evaluateSupervisedEmergency(cues, frame.capturedAtMs, current);
  });
  const loseObservation = useEffectEvent(() => {
    if (endIntent.current) return;
    hasLiveCameraLoss.current = true;
    setLatestCues(null);
    const now = clock();
    markMissingFrames(now);
    applyEvents(policy.current.forceObservationLoss(now));
  });
  const recordInterval = useEffectEvent(() => {
    const current = policy.current.snapshot();
    if (current.paused) enqueueInterval(current, clock());
  });

  useEffect(() => {
    if (effectiveFixture || !handoff || !video || load !== 'ready' || cameraClosedForEnd) return;
    const stop = observeCamera(video, handoff.client, {
      clock: () => readClock(), generation: () => generation.current,
      onObservation: (frame, cues) => observe(frame, cues), onLoss: () => loseObservation(),
    });
    const interval = window.setInterval(() => recordInterval(), 1_000);
    return () => {
      stop();
      window.clearInterval(interval);
    };
  }, [cameraClosedForEnd, effectiveFixture, handoff, load, video]);

  useEffect(() => {
    if (load !== 'ready' || ending || endingRef.current) return;
    if (camera.state === 'ready') {
      if (effectiveFixture) applyEvents(policy.current.restoreObservation(clock()));
      return;
    }
    if (camera.state === 'unchecked' || camera.state === 'requesting') return;
    if (camera.state === 'checking' && !effectiveFixture && !hasLiveCameraLoss.current) return;
    hasLiveCameraLoss.current = true;
    setLatestCues(null);
    applyEvents(policy.current.forceObservationLoss(clock()));
    // Real camera loss is fenced by load and end state; the policy lives in a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera.state, ending, effectiveFixture, load]);

  useEffect(() => {
    if (!effectiveFixture) return;
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ scenario?: SyntheticScenario }>).detail;
      if (detail?.scenario) {
        scenario.current = detail.scenario;
        setScenarioName(detail.scenario);
      }
    };
    window.addEventListener('rafiq-fixture-cue', listener);
    return () => window.removeEventListener('rafiq-fixture-cue', listener);
  }, [effectiveFixture]);

  const revokeOnInterruption = useEffectEvent(() => {
    showEmergency(emergencyFixture.current.revoke(), performance.now());
  });

  useEffect(() => {
    if (!supervised) return;
    const motion = (event: Event) => {
      const moving = (event as CustomEvent<unknown>).detail;
      if (typeof moving !== 'boolean') return;
      simulatedMotion.current = moving;
      if (moving) {
        dialog.current?.close();
        headingRef.current?.focus();
      }
      setPassive(moving);
    };
    const onHidden = () => { if (document.hidden) revokeOnInterruption(); };
    const onPageHide = () => revokeOnInterruption();
    window.addEventListener('rafiq-fixture-motion', motion);
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('rafiq-fixture-motion', motion);
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [supervised, headingRef]);

  function changeScenario(name: SyntheticScenario) {
    scenario.current = name;
    setScenarioName(name);
  }

  function retry() {
    if (simulatedMotion.current) return;
    setLoad('loading');
    setAttempt((value) => value + 1);
  }

  async function refreshCounts() {
    if (!store.current) return;
    const next = await store.current.counts(accountId, sessionId);
    if (!ending) setCounts(next);
  }

  async function syncNow(quiet = true, force = false) {
    if (syncInFlight.current) {
      if (!force) return syncInFlight.current;
      await syncInFlight.current;
    }
    if (!store.current || keyState !== 'ready' || (!force && endingRef.current)) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (!quiet) setSyncMessage('Offline. Required records stay encrypted on this device.');
      return false;
    }
    const run = (async () => {
      try {
        const currentStore = store.current;
        if (!currentStore) return false;
        const result = await currentStore.flush(accountId, sessionId, deviceId.current, endingRef.current);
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
    })();
    syncInFlight.current = run;
    try {
      return await run;
    } finally {
      if (syncInFlight.current === run) syncInFlight.current = null;
    }
  }

  function enqueueEvents(events: PolicyEvent[], force = false) {
    const instance = store.current;
    const session = recordRef.current;
    if ((!force && endingRef.current) || !instance || !key.current || !session) return;
    const base = { sessionId, versions: session.versions };
    for (const event of events) {
      const atMs = Math.max(0, Math.round(event.atMs));
      if (event.type === 'detection' && event.detection) {
        const detection = event.detection;
        enqueue(makeDetection(base, detection.behavior, detection.startMs, detection.endMs,
          detection.confidence, [], detection.id));
      } else if ((event.type === 'warning' || event.type === 'escalation' || event.type === 'repeat')
        && event.incidentId && event.level && event.detectionIds?.length) {
        enqueue(makeWarning(base, event.incidentId, event.detectionIds, event.level, atMs, event.warningId));
      } else if (event.type === 'incidentClosed' && event.incidentId
        && event.incidentStartMs !== undefined && event.detectionIds?.length) {
        enqueue(makeIncident(base, Math.round(event.incidentStartMs),
          Math.max(Math.round(event.incidentStartMs) + 1, atMs), event.detectionIds, event.incidentId));
      } else if (event.type === 'acknowledged' && event.warningId) {
        enqueue(makeWarningAcknowledgment(base, event.warningId, atMs));
      }
    }
  }

  function openEndDialog() {
    if (simulatedMotion.current) return;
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
      if (!pendingRecordingWithdrawal(accountId)) return;
      setRecordingWithdrawn(true);
      clipUploadScope.current?.abort();
      clipBuffer.current?.discard();
      clipBuffer.current = null;
      clipCapture.current = null;
      void discardUnsentClips(accountId).catch(() => undefined);
    };
    return subscribeToRecordingWithdrawal(accountId, withdraw);
  }, [accountId]);

  function pauseMonitoring() {
    if (endIntent.current || (simulatedMotion.current && !emergencyFixture.current.isAuthorized())) return;
    generation.current += 1;
    scheduler.current.discardGeneration(generation.current);
    applyEvents(policy.current.pause('deliberate', clock()));
  }

  function resumeMonitoring() {
    if (simulatedMotion.current || endIntent.current) return;
    generation.current += 1;
    scheduler.current.discardGeneration(generation.current);
    applyEvents(policy.current.resume(clock()));
  }

  function acknowledge() {
    if (endIntent.current || (simulatedMotion.current && !emergencyFixture.current.isAuthorized())) return;
    const incident = snapshot.activeIncident;
    if (incident) applyEvents(policy.current.acknowledge(incident.id, clock()));
  }

  async function end() {
    if (!monitoringSupported || simulatedMotion.current || endingBlocked || inFlight.current || endingRef.current) return;
    inFlight.current = true;
    endingRef.current = true;
    onEndingChange?.(true);
    dialog.current?.close();
    setEnding(true);
    setError('');
    const controller = endRequest.current = new AbortController();
    try {
      if (!endIntent.current) {
        // The last interval closes at this instant, so the reported elapsed time matches it exactly.
        const endedAtMs = Math.round(clock());
        endIntent.current = { endedAt: new Date(start.current + endedAtMs).toISOString(), elapsedMs: endedAtMs };
        if (supervised) showEmergency(emergencyFixture.current.clear('ended'), endedAtMs);
        generation.current += 1;
        scheduler.current.discardGeneration(generation.current);
        // Preserve the first segment if End closes an incident before its post window.
        await clipBuffer.current?.finishAtEnd();
        setCameraClosedForEnd(true);
        clipBuffer.current?.discard();
        clipBuffer.current = null;
        clipCapture.current = null;
        stopCamera.current?.();
        handoff?.client.close();
        stopTone();
        enqueueInterval(policy.current.snapshot(), endedAtMs, true);
        applyEvents(policy.current.finalize(endedAtMs), true);
      }
      const intent = endIntent.current;
      if (!intent.payload) {
        const writes = await Promise.allSettled([...pendingWrites.current]);
        if (localWriteFailed.current || writes.some((outcome) => outcome.status !== 'fulfilled' || outcome.value !== true)) {
          throw new Error('Local record storage failed');
        }
        if (!await syncNow(false, true)) throw new Error('Required records remain queued');
        const outcomes = await store.current?.counts(accountId, sessionId);
        if (outcomes?.blocked) {
          setEndingBlocked(true);
          throw new Error('required_records_blocked');
        }
        const committed = await store.current?.committedIds(accountId, sessionId) ?? [];
        if (!committed.length) throw new Error('Required records are absent');
        intent.payload = { kind: 'normal', endedAt: intent.endedAt, elapsedMs: intent.elapsedMs, requiredItemIds: committed };
      }
      const result = parseSession(await request('/sessions/' + sessionId + '/finalization', controller.signal, 'PUT', intent.payload));
      if (result.sessionId !== sessionId || result.state !== 'ended' || result.finalizationKind === 'interrupted'
        || !result.endedAt || Date.parse(result.endedAt) !== Date.parse(intent.endedAt)) {
        throw new Error('Finalization reply was not confirmed');
      }
      endConfirmed.current = true;
      try { sessionStorage.removeItem('rafiq-session-interrupted-' + sessionId); } catch { /* nothing to clear */ }
      if (!controller.signal.aborted) onEnded(sessionId);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error && cause.message === 'required_records_blocked'
          ? 'End is blocked because required records could not be committed. The camera is off.'
          : 'The session could not be ended. The camera is off. Try again.');
        endingRef.current = false;
        onEndingChange?.(false);
        setEnding(false);
        endButton.current?.focus();
      }
    } finally {
      endRequest.current = null;
      inFlight.current = false;
    }
  }

  const preferred = stored('rafiq-session-camera-' + sessionId);
  const visibility = stored('rafiq-session-visibility-' + sessionId) === 'enhanced' ? 'enhanced' : 'default';
  const hud = deriveLiveHudState({ snapshot, cues: latestCues, fixture: effectiveFixture, audioEnabled });
  function toggleAudioAlerts() {
    if (simulatedMotion.current || endIntent.current) return;
    const next = !audioEnabled;
    audioEnabledRef.current = next;
    setAudioEnabled(next);
    try { sessionStorage.setItem('rafiq-session-audio-' + sessionId, String(next)); } catch { /* storage may be unavailable */ }
    if (!next) stopTone();
  }
  const warningClasses = snapshot.classes.filter((entry) => entry.level > 0);
  const unavailableClasses = snapshot.classes.filter((entry) => !entry.available)
    .map((entry) => behaviorLabels[entry.behavior]);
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
  const warningCue = warningLevel === 2 ? 'STRONG WARNING' : warningLevel === 1 ? 'WARNING' : '';
  const delegated = hasSupervisorAuthorization(emergency.state);
  const canInteract = !passive || delegated;
  const countdownActive = emergency.state === 'countdown';

  useLayoutEffect(() => {
    const endDialog = dialog.current;
    if (!countdownActive || !endDialog?.open) return;
    // The countdown heading has mounted. Move focus before the queued native close event.
    focusAfterDialog.current = 'countdown';
    endDialog.close();
    countdownHeading.current?.focus();
  }, [countdownActive]);

  function cancelContactAlert() {
    if (endIntent.current || !emergencyFixture.current.isAuthorized()) return;
    const now = performance.now();
    showEmergency(emergencyFixture.current.cancel(now), now);
    if (dialog.current?.open) {
      focusAfterDialog.current = 'outcome';
      dialog.current.close();
    } else {
      emergencyOutcome.current?.focus();
    }
  }

  function changeDelegation() {
    if (simulatedMotion.current || endIntent.current) return;
    const control = emergencyFixture.current;
    showEmergency(control.isAuthorized() ? control.revoke() : control.authorize(), performance.now());
  }

  return <SafetyMotionGuard className="session-workspace" data-passive={passive || undefined}>
    <h1 ref={headingRef} tabIndex={-1}>Monitoring session</h1>
    {load === 'loading' && <p role="status">Loading session…</p>}
    {load === 'failed' && <div className="profile-actions">
      <p role="alert">This session is unavailable.</p>
      {!passive && <button className="entry-action entry-secondary" type="button" onClick={retry}>Retry</button>}
    </div>}
    {load === 'ready' && record && <>
      {!passive && <p className="session-timer" role="status">Session time {elapsedLabel(elapsed)}</p>}
      {effectiveFixture && !passive && <p className="entry-notice">Synthetic cue fixture only. Camera frames are not analyzed by a model in this build.</p>}
      {passive && <p className="entry-notice">Passive supervised presentation. {delegated
        ? 'Only the designated supervisor may use the available controls.'
        : 'Interactive controls are withheld until stationary.'}</p>}
      {supervised && <section className="session-emergency" aria-labelledby="session-emergency-heading">
        <h2 id="session-emergency-heading">Emergency Mode</h2>
        <p className="visually-hidden" role="alert">{countdownActive ? emergencyStatus.countdown : ''}</p>
        <p ref={emergencyOutcome} role="status" tabIndex={-1}>{countdownActive ? ''
          : syntheticDispatch && emergency.state === 'completed' ? 'Cancellation window elapsed.'
            : emergencyStatus[emergency.state]}</p>
        {syntheticDispatch && <div aria-live="polite">
          {dispatchStatus.message && <p>{dispatchStatus.message}</p>}
          {dispatchStatus.attempts.length > 0 && <ul>{dispatchStatus.attempts.map((entry) => (
            <li key={entry.attemptId}><span>{attemptLabel(entry)}</span>{' · '}
              <time dateTime={entry.updatedAt}>{attemptTime(entry.updatedAt)}</time></li>
          ))}</ul>}
        </div>}
        {countdownActive && <>
          <h3 ref={countdownHeading} tabIndex={-1}>Contact alert countdown</h3>
          <p role="timer" aria-live="off">{countdownSeconds} {countdownSeconds === 1 ? 'second' : 'seconds'} left to cancel</p>
          <button ref={cancelButton} className="entry-action" type="button" onClick={cancelContactAlert}>Cancel contact alert</button>
        </>}
        {!passive && emergency.state !== 'ended' && <>
          <p role="status">{delegated ? 'Supervisor authorized for this session.' : 'Supervisor access revoked.'}</p>
          <button className="entry-action entry-secondary" type="button" disabled={Boolean(endIntent.current)}
            onClick={changeDelegation}>{delegated ? 'Revoke supervisor access' : 'Authorize supervisor'}</button>
        </>}
      </section>}
      <section className="live-status" data-warning-level={warningLevel} data-visibility={visibility}>
        {warningCue && <p className="warning-cue"><span aria-hidden="true">⚠ </span>{warningCue}</p>}
        <p>{statusText}</p>
        {warningLevel > 0 && <ul className="readiness-list">
          {warningClasses.map((entry) => <li key={entry.behavior} data-ready={entry.level === 2}>
            <strong>{behaviorLabels[entry.behavior]}</strong>
            <span>{cueLabels[entry.behavior]} for {(entry.dwellMs / 1000).toFixed(1)} s · level {entry.level}</span>
          </li>)}
        </ul>}
        <p className="visually-hidden" role="status">{announcement}</p>
      </section>
      {canInteract && <div className="session-actions">
        <button className="entry-action entry-secondary" type="button" onClick={pauseMonitoring}
          disabled={cameraClosedForEnd || snapshot.paused}>Pause monitoring</button>
        {!passive && <button className="entry-action entry-secondary" type="button" onClick={resumeMonitoring}
          disabled={cameraClosedForEnd || !snapshot.paused || !snapshot.viewUsable}>Resume monitoring</button>}
        <button className="entry-action entry-secondary" type="button" onClick={acknowledge}
          disabled={cameraClosedForEnd || !snapshot.activeIncident}>Acknowledge warning</button>
        {!passive && <button className="entry-action entry-secondary" type="button" aria-pressed={audioEnabled}
          disabled={cameraClosedForEnd} onClick={toggleAudioAlerts}>
          {audioEnabled ? 'Mute audio alerts' : 'Enable audio alerts'}
        </button>}
        {!passive && <button ref={endButton} className="entry-action" type="button" disabled={!monitoringSupported || endingBlocked} onClick={openEndDialog}>End session</button>}
      </div>}
      {!passive && <section className="live-telemetry" aria-labelledby="live-telemetry-heading" data-driver-state={hud.driverState}>
        <h2 id="live-telemetry-heading">Live driver telemetry</h2>
        <dl className="live-telemetry-grid">
          <div><dt>Driver state</dt><dd>{hud.driverState}</dd></div>
          <div><dt>Eye Aspect Ratio (EAR)</dt><dd>{hud.earDisplay}</dd></div>
          <div><dt>Blink rate</dt><dd>{hud.blinkRateDisplay}</dd></div>
          <div><dt>Head Pose</dt><dd>{hud.headPoseDisplay}</dd></div>
          <div><dt>Confidence</dt><dd>{hud.confidenceDisplay}</dd></div>
          <div><dt>Object detector</dt><dd>{hud.detectorDisplay}</dd></div>
        </dl>
      </section>}
      <div hidden={passive}>{cameraClosedForEnd
        ? <p role="status">{ending ? 'Camera is off. Ending session…' : 'Camera is off.'}</p>
        : effectiveFixture || handoff ? <CameraPreview preferredDeviceId={preferred || null} onChange={setCamera}
          fixture={effectiveFixture} initialStream={handoff?.stream} registerVideo={setVideo}
          registerStop={(stop) => { stopCamera.current = stop; }} />
          : <p>Camera is off. <Link href={sessionHref('summary', sessionId)}>Open session recovery</Link></p>}</div>
      {!passive && <section className="session-state" aria-labelledby="session-state-heading">
        <h2 id="session-state-heading">Live state</h2>
        <dl>
          <dt>Observation</dt><dd>{snapshot.paused
            ? snapshot.pauseReason === 'observationLoss' ? 'Unusable feed; monitoring paused' : 'Deliberate pause'
            : effectiveFixture ? 'Synthetic cue injection at 10 Hz' : snapshot.viewUsable ? 'On-device camera analysis' : 'Waiting for observation'}</dd>
          <dt>Observable classes</dt><dd>{unavailableClasses.length === 0
            ? 'All five classes available'
            : `Unavailable: ${unavailableClasses.join(', ')}`}</dd>
          <dt>Camera</dt><dd>{cameraClosedForEnd ? 'Off' : camera.message}</dd>
          <dt>Warning audio</dt><dd>{hud.audioDisplay}</dd>
          <dt>Warning visibility</dt><dd>{visibility === 'enhanced'
            ? 'Enhanced (larger border and text); non-color cue and text always shown'
            : 'Default; non-color cue and text always shown'}</dd>
          <dt>Incident</dt><dd>{snapshot.activeIncident
            ? `${snapshot.activeIncident.behaviors.map((code) => behaviorLabels[code]).join(' + ')} · ${snapshot.activeIncident.id}`
            : 'None'}</dd>
          <dt>Recording</dt>
          <dd>{clipChoice === 'saved' && !recordingWithdrawn && monitoringSupported
            ? 'Recording armed by the saved choice. Eligible incidents keep video-only context on this device.'
            : 'Recording off for this session'}</dd>
          <dt>Private key</dt><dd>{!monitoringSupported ? 'Private record setup is unavailable in this environment.' : keyState === 'ready'
            ? `Ready (${keyId.slice(0, 8)}…), memory-only; IndexedDB holds ciphertext and wrap.`
            : keyState === 'failed' ? 'Unavailable for this driver. Reauthentication is required.'
              : 'Checking driver-bound key custody…'}</dd>
          <dt>Records</dt><dd>{counts.committed + counts.duplicate} committed, {counts.pending} pending,
            {counts.retryable} retryable, {counts.blocked} blocked</dd>
        </dl>
      </section>}
      {effectiveFixture && !supervised && <section className="session-emergency" aria-labelledby="session-emergency-heading">
        <h2 id="session-emergency-heading">Emergency mode</h2>
        <p data-state={snapshot.emergencyQualified ? 'pending' : 'unavailable'}>
          Fixture drowsiness qualification: {snapshot.emergencyQualified
            ? 'armed with no delivery. Observation loss, pause or end clears it immediately.'
            : 'cleared or not met.'}
        </p>
        <p>This fixture simulates local controls only. It never sends a contact alert.</p>
      </section>}
      {!passive && <section className="session-records" aria-labelledby="session-records-heading">
        <h2 id="session-records-heading">Session records</h2>
        <p role="status" data-state={keyState}>{syncMessage}</p>
        {effectiveFixture && <p>Encrypted local fixture records are for engineering tests.</p>}
        <div className="session-actions">
          <button className="entry-action entry-secondary" type="button"
            disabled={keyState !== 'ready' || ending} onClick={() => void syncNow(false)}>Sync records now</button>
        </div>
      </section>}
      {effectiveFixture && !passive && <section className="synthetic-cues" aria-labelledby="synthetic-cues-heading">
        <h2 id="synthetic-cues-heading">Synthetic cue injection</h2>
        <p>Current fixture: {scenarioName}. These buttons inject labelled cues; they are not model results.</p>
        <div className="session-actions">
          {fixtureScenarios.map((item) => <button key={item.name} className="entry-action entry-secondary" type="button"
            aria-pressed={scenarioName === item.name} onClick={() => changeScenario(item.name)}>{item.label}</button>)}
        </div>
      </section>}
      {error && <p role="alert">{error}</p>}
      <dialog ref={dialog} className="profile-dialog" onKeyDown={trapDialogFocus}
        onClose={() => {
          const destination = focusAfterDialog.current;
          focusAfterDialog.current = null;
          if (destination === 'outcome') emergencyOutcome.current?.focus();
          else if (destination !== 'countdown' && !simulatedMotion.current) endButton.current?.focus();
        }}>
        <h2>End this session?</h2>
        <p>The session is parked. Ending stops the camera and closes the record window.</p>
        <div className="session-actions">
          <button ref={stayButton} className="entry-action" type="button"
            onClick={() => dialog.current?.close()}>Stay in session</button>
          {countdownActive && <button ref={dialogCancelButton} className="entry-action entry-secondary" type="button"
            onClick={cancelContactAlert}>Cancel contact alert</button>}
          <button ref={confirmEndButton} className="entry-action entry-secondary" type="button"
            onClick={() => void end()}>End session</button>
        </div>
      </dialog>
    </>}
  </SafetyMotionGuard>;
}
