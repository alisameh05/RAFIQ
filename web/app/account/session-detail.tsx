'use client';

import { IncidentContactAttempts, RecordedContactAttempts } from './incident-contact-attempts';

import { IncidentClip } from './incident-clip';
import { DeleteSessionAction } from './delete-session-action';
import { clipUuid, readClipOrigin } from './clip-playback-contract';

import Link from 'next/link';
import { privatePath } from '../account-entry/return';
import {
  useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject,
} from 'react';
import { historyBackHref, sessionStateLabel } from './session-history';
import {
  canRetryRead, GateProblem, parseSession, retryAfterTime, sessionHref, type GateDownload, type GateRequest, type SessionRecord,
} from './session-contract';
import { parseAnalyticsStatus, type AnalyticsStatus } from './evaluation';
import { SessionBehaviorAnalysis } from './session-behavior-analysis';
import {
  emergencyLabel, readRecordedEmergencies, type RecordedEmergency,
} from './session-emergency-review';
import { parseReplaySource, replaySourcePath, whatIfSourceHref } from './what-if-contract';
import reviewStyles from './session-behavior-analysis.module.css';
import { SessionMetricCards } from './session-metrics';
import {
  createIndexedDbPrivateStore, PrivateEvidenceReadError, privateStoreCallbacks,
  type SessionEvidenceRead,
} from './private-store';
import type {
  Detection, Incident, LocalItem, Measurement, ObservationInterval, Warning, WarningAcknowledgment,
} from './local-records';

type TimelineRange = { start: number; end: number };
type TimelineEvent =
  | { kind: 'incident'; item: Incident }
  | { kind: 'warning'; item: Warning }
  | { kind: 'emergency'; item: RecordedEmergency };
type AnalyticsFailure = 'retryable' | 'unavailable' | null;
const eventKinds = ['incident', 'warning', 'emergency'] as const;
const eventMarks = { incident: 'I', warning: 'W', emergency: 'E' };
const eventNames = { incident: 'Incident', warning: 'Warning', emergency: 'Emergency Mode' };

const behaviorLabels: Record<string, string> = {
  drowsiness: 'Drowsiness',
  distraction: 'Distraction',
  phoneUse: 'Phone use',
  eating: 'Eating',
  drinking: 'Drinking',
};

const metricTitles = [
  'Monitored time', 'Incidents', 'Time with detected behavior', 'Observation coverage', 'Warnings',
];

const unavailableEvidence: SessionEvidenceRead = {
  items: [], state: 'unavailable', unavailableRecords: 0, reason: 'no-local-records',
};

function elapsedExact(value: number) {
  const milliseconds = Math.max(0, Math.round(value));
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const seconds = Math.floor((milliseconds % 60_000) / 1000);
  const remainder = milliseconds % 1000;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(remainder).padStart(3, '0')}`;
}

function durationExact(value: number) {
  return `${(Math.max(0, value) / 1000).toFixed(3)} s`;
}

function sessionEnd(record: SessionRecord, items: LocalItem[]) {
  if (record.endedAt) {
    const elapsed = Date.parse(record.endedAt) - Date.parse(record.startedAt);
    if (Number.isFinite(elapsed) && elapsed >= 0) return Math.round(elapsed);
  }
  return items.reduce((maximum, item) => {
    if (item.kind === 'observationInterval' || item.kind === 'detection' || item.kind === 'incident') {
      return Math.max(maximum, item.endMs);
    }
    if (item.kind === 'warning' || item.kind === 'warningAcknowledgment') {
      return Math.max(maximum, item.atMs);
    }
    if (item.kind === 'measurement') {
      return Math.max(maximum, item.samples.at(-1)?.atMs ?? 0);
    }
    return maximum;
  }, record.lastDurableObservationMs ?? 0);
}

function localDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Time unavailable';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric',
    minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  }).format(date);
}

function timelineEvents(items: LocalItem[], emergencies: RecordedEmergency[] = []): TimelineEvent[] {
  const events: TimelineEvent[] = [
    ...items.filter((item): item is Incident => item.kind === 'incident')
      .map((item) => ({ kind: 'incident' as const, item })),
    ...items.filter((item): item is Warning => item.kind === 'warning')
      .map((item) => ({ kind: 'warning' as const, item })),
    ...emergencies.map((item) => ({ kind: 'emergency' as const, item })),
  ];
  return events.sort((left, right) => eventTime(left) - eventTime(right)
    || eventKey(left).localeCompare(eventKey(right)));
}

function placeTimelineMarkers(events: TimelineEvent[], range: TimelineRange | null) {
  const rows = new Map<string, number>();
  let totalRows = 0;
  for (const kind of eventKinds) {
    const ends: number[] = [];
    for (const event of events) {
      if (event.kind !== kind) continue;
      const time = eventTime(event);
      // The narrowest marker lane is about 29 rem, so 8% separates 2 rem targets.
      const gap = range ? (range.end - range.start) * 0.08 : 0;
      let row = ends.findIndex(end => time - end > gap);
      if (row < 0) row = ends.length;
      ends[row] = time;
      rows.set(eventKey(event), totalRows + row);
    }
    totalRows += ends.length;
  }
  return { rows, totalRows };
}

function eventTime(event: TimelineEvent) {
  return event.kind === 'incident' ? event.item.startMs : event.item.atMs;
}

function eventKey(event: TimelineEvent) {
  return event.kind + ':' + event.item.itemId;
}

function requestedEvent() {
  const params = new URL(window.location.href).searchParams;
  for (const kind of eventKinds) {
    const id = params.get(kind);
    if (clipUuid(id)) return { kind, id };
  }
  return null;
}

function updateEventLink(event: TimelineEvent | null) {
  const url = new URL(window.location.href);
  for (const kind of eventKinds) url.searchParams.delete(kind);
  if (event) url.searchParams.set(event.kind, event.item.itemId);
  window.history.replaceState(window.history.state, '', url);
}

function eventLabel(event: TimelineEvent, items: LocalItem[]) {
  if (event.kind === 'incident') return `Incident · ${elapsedExact(event.item.startMs)}`;
  if (event.kind === 'emergency') return `Emergency Mode · ${emergencyLabel(event.item)}`;
  const names = event.item.detectionIds.map((id) =>
    items.find((item): item is Detection => item.kind === 'detection' && item.itemId === id))
    .filter((item): item is Detection => item !== undefined)
    .map((item) => behaviorLabels[item.behavior] ?? item.behavior);
  const behaviorText = names.length ? names.join(' and ') : 'recorded behaviors unavailable';
  const combined = event.item.detectionIds.length > 1 ? 'Combined warning' : 'Warning';
  return `${combined}: ${behaviorText}`;
}

function selectedCenter(selected: TimelineEvent | null) {
  if (!selected) return null;
  return eventTime(selected);
}

function clampRange(start: number, width: number, domain: number): TimelineRange {
  const boundedWidth = Math.min(Math.max(1, width), domain);
  const boundedStart = Math.min(Math.max(0, start), Math.max(0, domain - boundedWidth));
  return { start: Math.round(boundedStart), end: Math.round(boundedStart + boundedWidth) };
}

function intervalStyle(item: { startMs: number; endMs: number }, range: TimelineRange) {
  const width = range.end - range.start;
  const start = Math.max(range.start, item.startMs);
  const end = Math.min(range.end, item.endMs);
  if (end <= start || width <= 0) return undefined;
  return {
    left: `${((start - range.start) / width) * 100}%`,
    width: `${((end - start) / width) * 100}%`,
  };
}

function pointStyle(atMs: number, range: TimelineRange) {
  const width = range.end - range.start;
  if (atMs < range.start || atMs > range.end || width <= 0) return undefined;
  return { left: `${((atMs - range.start) / width) * 100}%` };
}

function spanOrder(left: { startMs: number; itemId: string }, right: { startMs: number; itemId: string }) {
  return left.startMs - right.startMs || left.itemId.localeCompare(right.itemId);
}

function evidenceMessage(evidence: SessionEvidenceRead) {
  if (evidence.reason === 'storage-unavailable') {
    return 'Private session evidence storage is unavailable on this device.';
  }
  if (evidence.reason === 'no-local-records') {
    return 'Historical evidence is unavailable on this device. Required session status remains visible.';
  }
  if (evidence.state === 'partial') {
    return `${evidence.unavailableRecords} local record${evidence.unavailableRecords === 1 ? '' : 's'} could not be read. Other authorized evidence remains available.`;
  }
  if (evidence.state === 'unavailable') {
    return 'Local evidence could not be decrypted. Required session status remains visible.';
  }
  return '';
}

function analyticsMessage(
  analytics: AnalyticsStatus | null, failure: AnalyticsFailure, loading: boolean,
) {
  if (analytics?.reason) return analytics.reason;
  if (!analytics) {
    if (loading) return 'Loading validated analytics…';
    return failure === 'retryable'
      ? 'Validated analytics could not be loaded. Retry the analytics request.'
      : 'Validated analytics are unavailable for this session.';
  }
  return analytics.state === 'pending' ? 'Analytics are still processing.'
    : 'Validated analytics are unavailable.';
}

export function SessionDetail({ sessionId, accountId, authorityId, request, download, active, headingRef, syntheticDispatch, fixtureAnalytics }: {
  sessionId: string;
  accountId: string;
  authorityId: string;
  request: GateRequest;
  download?: GateDownload;
  active: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  syntheticDispatch: boolean;
  fixtureAnalytics: boolean;
}) {
  const [record, setRecord] = useState<SessionRecord | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [analytics, setAnalytics] = useState<AnalyticsStatus | null>(null);
  const [analyticsFailure, setAnalyticsFailure] = useState<AnalyticsFailure>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [evidence, setEvidence] = useState<SessionEvidenceRead>(unavailableEvidence);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState(false);
  const [reviewReady, setReviewReady] = useState(false);
  const [domain, setDomain] = useState(0);
  const [range, setRange] = useState<TimelineRange | null>(null);
  const [selected, setSelected] = useState<TimelineEvent | null>(null);
  const [routeIncident, setRouteIncident] = useState<string | null>(null);
  const [emergencies, setEmergencies] = useState<RecordedEmergency[]>([]);
  const [emergencyRead, setEmergencyRead] = useState<'ready' | 'retry' | 'unavailable' | null>(null);
  const [emergencyRetryCount, setEmergencyRetryCount] = useState(0);
  const [replayEligible, setReplayEligible] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [retryCount, setRetryCount] = useState(0);
  const [csvState, setCsvState] = useState<'idle' | 'downloading' | 'ready' | 'error'>('idle');
  const [csvMessage, setCsvMessage] = useState('');
  const timelineHeading = useRef<HTMLHeadingElement>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const selectedTrigger = useRef<HTMLButtonElement | null>(null);
  const directFocus = useRef<string | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const metricsRegion = useRef<HTMLElement>(null);
  const analyticsRetry = useRef<AbortController | null>(null);
  const csvAbort = useRef<AbortController | null>(null);
  const analyticsKey = useRef<{ sessionId: string; accountId: string; key: string } | null>(null);
  const pollDelay = useRef({ interval: 2000, wait: 2000 });
  const restoreMetricsFocus = useRef(false);
  const [focusedMarker, setFocusedMarker] = useState<string | null>(null);
  const read = useEffectEvent<GateRequest>((path, signal, method, body) =>
    request(path, signal, method, body));
  const readAnalytics = useEffectEvent((session: SessionRecord, signal: AbortSignal, showLoading: boolean) =>
    loadAnalytics(session, signal, undefined, undefined, showLoading));

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const sessionValue = await read('/sessions/' + encodeURIComponent(sessionId), controller.signal);
        if (controller.signal.aborted) return;
        const session = parseSession(sessionValue);
        if (session.sessionId !== sessionId) throw new GateProblem('invalid_session', undefined, 422);
        setRecord(session);
        setFailure(false);
        if (session.state !== 'ended') {
          setReviewReady(false);
          setAnalytics(null);
          setAnalyticsFailure(null);
          setAnalyticsLoading(false);
          setEvidence(unavailableEvidence);
          return;
        }

        void readAnalytics(session, controller.signal, true);

        const store = createIndexedDbPrivateStore(privateStoreCallbacks(read, sessionId, controller.signal));
        let localEvidence: SessionEvidenceRead;
        try {
          localEvidence = await store.readSessionEvidence(accountId, sessionId);
        } catch (error) {
          if (!(error instanceof PrivateEvidenceReadError)) throw error;
          localEvidence = {
            items: [], state: 'unavailable', unavailableRecords: 0, reason: 'storage-unavailable',
          };
        }
        if (controller.signal.aborted) return;
        const end = Math.max(1, sessionEnd(session, localEvidence.items));
        setEvidence(localEvidence);
        setDomain(end);
        const requested = requestedEvent();
        const saved = readClipOrigin(accountId, authorityId);
        const previousRange = saved?.kind === 'incident' && saved.sessionId === sessionId
          && requested?.kind === 'incident' && saved.incidentId === requested.id ? saved.range : null;
        setRange(previousRange ? clampRange(previousRange.start, previousRange.end - previousRange.start, end)
          : { start: 0, end });
        const event = timelineEvents(localEvidence.items).find((item) =>
          item.kind === requested?.kind && item.item.itemId === requested.id);
        setRouteIncident(requested?.kind === 'incident' ? requested.id : null);
        directFocus.current = event && !previousRange ? eventKey(event) : null;
        setSelected(event ?? null);
        setReviewReady(true);
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          setFailure(error instanceof GateProblem ? canRetryRead(error) : true);
          setReviewReady(false);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      restoreMetricsFocus.current = false;
      controller.abort();
      analyticsRetry.current?.abort();
      csvAbort.current?.abort();
    };
  }, [accountId, authorityId, active, retryCount, sessionId]);

  useEffect(() => {
    if (!active || !reviewReady || record?.state !== 'ended') return;
    const controller = new AbortController();
    const { signal } = controller;
    void read(replaySourcePath(sessionId), signal).then((value) => {
      if (!signal.aborted) setReplayEligible(parseReplaySource(value).sessionId === sessionId);
    }).catch(() => {
      if (!signal.aborted) setReplayEligible(false);
    });
    return () => controller.abort();
  }, [active, record, reviewReady, sessionId]);

  useEffect(() => {
    if (!active || !reviewReady || !record || !syntheticDispatch) return;
    const controller = new AbortController();
    void read('/sessions/' + encodeURIComponent(sessionId) + '/emergency/sequences', controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        const recorded = readRecordedEmergencies(value.items, record.startedAt, domain);
        setEmergencies(recorded);
        setEmergencyRead('ready');
        const requested = requestedEvent();
        if (requested?.kind !== 'emergency') return;
        const item = recorded.find((entry) => entry.itemId === requested.id);
        if (item) {
          const event = { kind: 'emergency' as const, item };
          directFocus.current = eventKey(event);
          setSelected(event);
        }
      }).catch((error) => {
        if (!controller.signal.aborted) setEmergencyRead(canRetryRead(error) ? 'retry' : 'unavailable');
      });
    return () => controller.abort();
  }, [active, domain, emergencyRetryCount, record, reviewReady, sessionId, syntheticDispatch]);

  useEffect(() => {
    if (!active || !record || analytics?.state !== 'pending' || !analytics.job) {
      pollDelay.current = { interval: 2000, wait: 2000 };
      return;
    }
    let timer: number | undefined;
    let controller: AbortController | undefined;
    function schedule() {
      window.clearTimeout(timer);
      controller?.abort();
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      timer = window.setTimeout(() => {
        if (!record) return;
        controller = new AbortController();
        void readAnalytics(record, controller.signal, false);
      }, pollDelay.current.wait);
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('online', schedule);
    window.addEventListener('offline', schedule);
    return () => {
      window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('online', schedule);
      window.removeEventListener('offline', schedule);
    };
  }, [active, analytics, record]);

  useLayoutEffect(() => {
    if (!loading) headingRef.current?.focus();
  }, [headingRef, loading, record]);

  useLayoutEffect(() => {
    if (loading || !directFocus.current || !reviewReady) return;
    const target = Array.from(plot.current?.querySelectorAll<HTMLButtonElement>('[data-timeline-marker]') ?? [])
      .find((button) => button.dataset.timelineMarker === directFocus.current);
    directFocus.current = null;
    selectedTrigger.current = target ?? null;
    (target ?? panelHeading.current)?.focus();
  }, [loading, reviewReady, selected]);

  useLayoutEffect(() => {
    if (!restoreMetricsFocus.current) return;
    restoreMetricsFocus.current = false;
    metricsRegion.current?.focus({ preventScroll: true });
  }, [analytics, analyticsFailure]);

  const items = evidence.items;
  const intervals = items.filter((item): item is ObservationInterval => item.kind === 'observationInterval')
    .sort(spanOrder);
  const detections = items.filter((item): item is Detection => item.kind === 'detection').sort(spanOrder);
  const incidents = items.filter((item): item is Incident => item.kind === 'incident');
  const warnings = items.filter((item): item is Warning => item.kind === 'warning');
  const acknowledgments = items.filter((item): item is WarningAcknowledgment =>
    item.kind === 'warningAcknowledgment');
  const events = timelineEvents(items, emergencies);
  const visibleEvents = events.filter((event) => range
    && eventTime(event) >= range.start && eventTime(event) <= range.end);
  const visibleEventIds = new Set(visibleEvents.map(eventKey));
  const rovingMarkerId = focusedMarker && visibleEventIds.has(focusedMarker)
    ? focusedMarker
    : selected && visibleEventIds.has(eventKey(selected)) ? eventKey(selected)
      : visibleEvents[0] ? eventKey(visibleEvents[0]) : null;
  const selectedIncident = selected?.kind === 'incident' ? selected.item : null;
  const selectedWarning = selected?.kind === 'warning' ? selected.item : null;
  const selectedEmergency = selected?.kind === 'emergency' ? selected.item : null;
  const relatedIncident = selectedWarning
    ? incidents.find((item) => item.itemId === selectedWarning.incidentId) ?? null : null;
  const hasUsableObservations = intervals.some((interval) => interval.status === 'usable');
  const noDetectionsDuringUsableObservation = evidence.state === 'available'
    && hasUsableObservations && detections.length === 0;
  const noUsableObservations = evidence.state === 'available'
    && intervals.length > 0 && !hasUsableObservations;

  function updateRange(next: TimelineRange, message: string) {
    const bounded = clampRange(next.start, next.end - next.start, domain);
    setRange(bounded);
    setAnnouncement(`${message} ${elapsedExact(bounded.start)} to ${elapsedExact(bounded.end)}.`);
  }

  function zoom(factor: number) {
    if (!range) return;
    const currentWidth = range.end - range.start;
    const nextWidth = Math.min(domain, Math.max(1, currentWidth * factor));
    const chosen = selectedCenter(selected);
    const center = chosen !== null && chosen >= range.start && chosen <= range.end
      ? chosen : range.start + currentWidth / 2;
    updateRange(clampRange(center - nextWidth / 2, nextWidth, domain), 'Visible range');
  }

  function pan(direction: -1 | 1) {
    if (!range) return;
    const width = range.end - range.start;
    updateRange({ start: range.start + direction * width * 0.5, end: range.end + direction * width * 0.5 },
      'Visible range');
  }

  function resetZoom() {
    if (domain <= 0) return;
    updateRange({ start: 0, end: domain }, 'Full-session range restored');
  }

  function returnToSelected() {
    if (!selected || !range) return;
    const width = range.end - range.start;
    const center = selectedCenter(selected) ?? 0;
    updateRange(clampRange(center - width / 2, width, domain), 'Selected event in view');
    timelineHeading.current?.focus();
  }

  function moveMarker(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(event.key)) return;
    const markers = Array.from(plot.current?.querySelectorAll<HTMLButtonElement>('[data-timeline-marker]') ?? []);
    if (!markers.length) return;
    event.preventDefault();
    const index = markers.indexOf(document.activeElement as HTMLButtonElement);
    const direction = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
    markers[(index + direction + markers.length) % markers.length]?.focus();
  }

  function selectEvent(event: TimelineEvent, trigger: HTMLButtonElement) {
    selectedTrigger.current = trigger;
    setRouteIncident(null);
    setSelected(event);
    updateEventLink(event);
    setAnnouncement(`${eventNames[event.kind]} selected at ${elapsedExact(eventTime(event))}.`);
  }

  function showSelectedDetails() {
    panelHeading.current?.focus();
  }

  function closeDetails() {
    const trigger = selectedTrigger.current;
    const marker = Array.from(plot.current?.querySelectorAll<HTMLButtonElement>('[data-timeline-marker]') ?? [])
      .find((button) => selected && button.dataset.timelineMarker === eventKey(selected));
    selectedTrigger.current = null;
    setRouteIncident(null);
    updateEventLink(null);
    setSelected(null);
    (trigger?.isConnected ? trigger : marker ?? timelineHeading.current)?.focus();
  }

  function retry() {
    setFailure(false);
    setLoading(true);
    setRetryCount((count) => count + 1);
  }

  function nextAnalyticsPoll(retryAt = 0) {
    const interval = pollDelay.current.interval;
    const jittered = Math.min(15_000, interval + Math.random() * 250);
    pollDelay.current = { interval: Math.min(15_000, interval * 2), wait: Math.max(jittered, retryAt - Date.now()) };
  }

  async function loadAnalytics(
    session: SessionRecord, signal: AbortSignal, retryButton?: HTMLButtonElement, key?: string, showLoading = true,
  ) {
    if (showLoading) setAnalyticsLoading(true);
    try {
      const path = '/sessions/' + encodeURIComponent(session.sessionId) + '/analytics';
      let retryAfter = 0;
      const analyticsValue = await request(path, signal, key ? 'POST' : 'GET', key ? { schemaVersion: 1 } : undefined, {
        idempotencyKey: key, onRetryAfter: (header) => { retryAfter = retryAfterTime(header); },
      });
      if (signal.aborted) return;
      const status = parseAnalyticsStatus(analyticsValue);
      if (status.job && status.statusPath !== '/api/v1' + path) throw new GateProblem('invalid_analytics', undefined, 422);
      if (status.state === 'pending' && status.job) nextAnalyticsPoll(retryAfter);
      const review = status.state === 'ready' ? status.result : status.previousResult;
      if (review && (review.sessionId !== session.sessionId
        || review.versions.catalog !== session.versions.catalog
        || review.versions.model !== session.versions.model
        || review.versions.policy !== session.versions.policy)) {
        throw new GateProblem('invalid_analytics', undefined, 422);
      }
      restoreMetricsFocus.current = retryButton === document.activeElement;
      setAnalytics(status);
      setAnalyticsFailure(null);
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return;
      const failure = error instanceof GateProblem && !canRetryRead(error) ? 'unavailable' : 'retryable';
      if (!showLoading && failure === 'retryable') {
        nextAnalyticsPoll(error instanceof GateProblem ? error.retryAt : 0);
        setAnalytics((current) => current?.state === 'pending' && current.job ? { ...current } : current);
        return;
      }
      restoreMetricsFocus.current = failure === 'unavailable' && retryButton === document.activeElement;
      if (!key || failure === 'unavailable') setAnalytics(null);
      setAnalyticsFailure(failure);
    } finally {
      if (!signal.aborted) setAnalyticsLoading(false);
    }
  }

  function retryAnalytics(button: HTMLButtonElement) {
    if (!record || analyticsLoading) return;
    analyticsRetry.current?.abort();
    const controller = new AbortController();
    analyticsRetry.current = controller;
    void loadAnalytics(record, controller.signal, button);
  }

  function startAnalytics(button: HTMLButtonElement) {
    if (!record || analyticsLoading) return;
    if (analyticsKey.current?.sessionId !== record.sessionId || analyticsKey.current.accountId !== accountId) {
      analyticsKey.current = { sessionId: record.sessionId, accountId, key: crypto.randomUUID() };
    }
    analyticsRetry.current?.abort();
    const controller = new AbortController();
    analyticsRetry.current = controller;
    void loadAnalytics(record, controller.signal, button, analyticsKey.current.key);
  }

  async function downloadCsv() {
    if (!download || !record || csvState === 'downloading') return;
    csvAbort.current?.abort();
    const controller = new AbortController();
    csvAbort.current = controller;
    setCsvState('downloading');
    setCsvMessage('Downloading session CSV…');
    try {
      const blob = await download('/sessions/' + encodeURIComponent(sessionId) + '/export', controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `rafiq-session-${sessionId}.csv`;
        anchor.rel = 'noopener';
        anchor.click();
      } finally {
        URL.revokeObjectURL(url);
      }
      setCsvState('ready');
      setCsvMessage('Session CSV downloaded.');
    } catch (caught) {
      if (controller.signal.aborted || (caught instanceof DOMException && caught.name === 'AbortError')) return;
      setCsvState('error');
      setCsvMessage(caught instanceof GateProblem && !canRetryRead(caught)
        ? 'Session CSV export is unavailable.'
        : 'Could not download session CSV. Try again.');
    }
  }

  if (deleted) return <p role="status">Session deleted</p>;
  if (loading) return <p role="status">Loading session detail…</p>;
  if (failure || !record) return <>
    <p role="alert">This session detail is unavailable.</p>
    {failure && <button className="entry-action entry-secondary" type="button" onClick={retry}>Retry</button>}
    <Link href={historyBackHref()} prefetch={false}>Back to Sessions</Link>
  </>;
  const deleteAction = <DeleteSessionAction accountId={accountId} record={record} request={request}
    onDeleted={() => setDeleted(true)} />;
  if (!reviewReady) return <>
    <p role="status">
      {record.state !== 'ended' || record.analyticsState === 'pending' || analytics?.state === 'pending'
        ? 'Session review is still processing. Your authorized session status remains available.'
        : 'Detailed review is unavailable for this session.'}
    </p>
    <p><Link href={sessionHref('summary', sessionId)} prefetch={false}>View session status</Link></p>
    <Link href={historyBackHref()} prefetch={false}>Back to Sessions</Link>
    {deleteAction}
  </>;

  const startedAt = localDateTime(record.startedAt);
  const endedAt = record.endedAt ? localDateTime(record.endedAt) : 'End time unavailable';
  const fullDuration = record.endedAt
    ? Date.parse(record.endedAt) - Date.parse(record.startedAt) : null;
  const selectedStart = selected ? eventTime(selected) : null;
  const selectedOutOfRange = selected !== null && range !== null && selectedStart !== null
    && (selectedStart < range.start || selectedStart > range.end);
  const displayedAnalytics = analytics?.state === 'ready' ? analytics.result : analytics?.previousResult;
  const behaviorAnalysis = displayedAnalytics?.behaviorAnalysis ?? null;
  const isFixtureAnalyticsVersion = record.versions.catalog === 'fixture-catalog-1'
    && record.versions.model === 'fixture-model-1' && record.versions.policy === 'fixture-policy-1';
  const isLiveAnalyticsVersion = record.versions.catalog === 'rafiq-phase2-catalog-1'
    && record.versions.policy === 'rafiq-phase2-policy-1';
  const canStartAnalytics = fixtureAnalytics && (isFixtureAnalyticsVersion || isLiveAnalyticsVersion);
  // Results published before confidence distributions existed can be recalculated
  // in place. A fresh request reopens the upgraded job and keeps the old result visible.
  const missingConfidence = behaviorAnalysis !== null && !behaviorAnalysis.confidenceDistributions;
  const canBackfill = canStartAnalytics && analytics?.state === 'ready'
    && analytics.job?.state === 'ready' && (behaviorAnalysis === null || missingConfidence);
  const behaviors = [...new Set(detections.map((detection) => detection.behavior))].sort();
  const markerLayout = placeTimelineMarkers(visibleEvents, range);

  return <div className="session-detail">
    <p>{startedAt} — {endedAt}</p>
    <p>
      {record.finalizationKind === 'interrupted' ? 'Interrupted · ' : ''}
      {displayedAnalytics ? 'Ready' : sessionStateLabel(record)} · Catalog {record.versions.catalog} · Model {record.versions.model} · Policy {record.versions.policy}
    </p>
    {fullDuration !== null && Number.isFinite(fullDuration) && fullDuration >= 0
      && <p>Session duration: {durationExact(fullDuration)}</p>}
    {replayEligible && <p><Link href={whatIfSourceHref(sessionId)} prefetch={false}>What-If</Link></p>}
    {download && <div className="profile-actions">
      <button className="entry-action entry-secondary" type="button"
        onClick={() => void downloadCsv()} disabled={csvState === 'downloading'}>
        {csvState === 'downloading' ? 'Downloading session CSV…' : 'Download session CSV'}
      </button>
      {csvMessage && <span role="status">{csvMessage}</span>}
    </div>}
    {(analyticsLoading || analyticsFailure || !displayedAnalytics || analytics?.previousResult) && <div className="profile-actions">
      <p role="status">
        {displayedAnalytics && (analyticsLoading || analytics?.state === 'pending')
          ? 'Calculating behavior evidence. Showing the previous validated full-session metrics.'
          : analyticsMessage(analytics, analyticsFailure, analyticsLoading)}
      </p>
      {canStartAnalytics
        && (!analytics?.job && analytics?.state === 'unavailable')
        && <button className="entry-action entry-secondary" type="button"
          onClick={(event) => startAnalytics(event.currentTarget)} disabled={analyticsLoading}>
          {analyticsLoading ? 'Starting calculation...'
            : isLiveAnalyticsVersion ? 'Calculate analytics' : 'Calculate fixture analytics'}
        </button>}
      {analyticsFailure === 'retryable' && <button className="entry-action entry-secondary" type="button"
        onClick={(event) => retryAnalytics(event.currentTarget)} aria-disabled={analyticsLoading}>
        {analyticsLoading ? 'Retrying analytics…' : 'Retry analytics'}
      </button>}
    </div>}
    {canBackfill && <button className="entry-action entry-secondary" type="button"
      onClick={(event) => startAnalytics(event.currentTarget)} disabled={analyticsLoading}>
      {missingConfidence ? 'Calculate confidence distributions' : 'Calculate behavior evidence'}
    </button>}

    <section ref={metricsRegion} tabIndex={-1} aria-label="Full-session metrics" className="session-kpis">
      {displayedAnalytics ? <SessionMetricCards analytics={displayedAnalytics} heading="h2" />
        : metricTitles.map((title) => <article key={title}>
          <h2>{title}</h2>
          <strong>{analyticsLoading || analytics?.state === 'pending' ? 'Pending' : 'Unavailable'}</strong>
          <small>{analyticsMessage(analytics, analyticsFailure, analyticsLoading)}</small>
        </article>)}
    </section>

    <section aria-labelledby="timeline-heading">
      <h2 id="timeline-heading" ref={timelineHeading} tabIndex={-1}>Elapsed timeline</h2>
      <p><strong>Elapsed time since session start</strong></p>
      <div className="timeline-controls" aria-label="Timeline range controls">
        <button type="button" onClick={() => zoom(0.5)} disabled={!range || range.end - range.start <= 1}>Zoom in</button>
        <button type="button" onClick={() => zoom(2)} disabled={!range || range.end - range.start >= domain}>Zoom out</button>
        <button type="button" onClick={resetZoom}>Reset zoom</button>
        <button type="button" onClick={() => pan(-1)} disabled={!range || range.start <= 0}>Earlier</button>
        <button type="button" onClick={() => pan(1)} disabled={!range || range.end >= domain}>Later</button>
      </div>
      {range && <p><strong>Visible range</strong> {elapsedExact(range.start)} — {elapsedExact(range.end)}</p>}

      {evidence.state !== 'available' && <p role="status">{evidenceMessage(evidence)}</p>}
      {noDetectionsDuringUsableObservation && !behaviorAnalysis && <p role="status">No detections recorded during usable observation.</p>}
      {noUsableObservations && <p role="status">No usable observations. No usable-feed interval is present in this session’s local evidence.</p>}
      {syntheticDispatch && emergencyRead === 'retry' && <p>Recorded emergency evidence could not be loaded.{' '}
        <button type="button" onClick={() => setEmergencyRetryCount((count) => count + 1)}>Retry emergency evidence</button>
      </p>}
      {syntheticDispatch && emergencyRead === 'unavailable' && <p>Recorded emergency evidence is unavailable.</p>}
      {range && (items.length > 0 || emergencies.length > 0) && <div className="timeline-scroll" role="region" aria-label="Timeline plot">
        <ul className="timeline-legend" aria-label="Timeline marks">
          <li><span className="timeline-swatch timeline-usable" />Usable observation</li>
          <li><span className="timeline-swatch timeline-deliberatePause" />Deliberate pause</li>
          <li><span className="timeline-swatch timeline-observationLoss" />Observation lost</li>
          <li><span className="timeline-swatch timeline-cues-unavailable" />Behavior cues unavailable</li>
          <li><span className="timeline-swatch timeline-marker-incident">I</span>Incident</li>
          <li><span className="timeline-swatch timeline-marker-warning">W</span>Warning</li>
          {emergencies.length > 0 && <li><span className={`timeline-swatch ${reviewStyles.emergency}`}>E</span>Emergency Mode</li>}
        </ul>
        <div className="timeline-grid" ref={plot} onKeyDown={moveMarker}>
          <div className="timeline-row">
            <strong>Observation</strong>
            <div className="timeline-lane" aria-label="Observation intervals">
              {intervals.map((interval) => {
                const style = intervalStyle(interval, range);
                if (!style) return null;
                const label = interval.status === 'usable' ? 'Usable observation'
                  : interval.status === 'deliberatePause' ? 'Deliberate pause' : 'Observation lost';
                return <span key={interval.itemId} className={`timeline-segment timeline-${interval.status}`}
                  style={style} title={`${label} · ${elapsedExact(interval.startMs)}—${elapsedExact(interval.endMs)}`}
                  aria-label={`${label} ${elapsedExact(interval.startMs)} to ${elapsedExact(interval.endMs)}`} />;
              })}
            </div>
          </div>
          {behaviors.map((behavior) => <div className="timeline-row" key={behavior}>
            <strong>{behaviorLabels[behavior] ?? behavior}</strong>
            <div className="timeline-lane" aria-label={`${behaviorLabels[behavior] ?? behavior} detections`}>
              {intervals.filter((interval) => interval.status === 'usable'
                && !interval.observableBehaviors.includes(behavior))
                .map((interval) => {
                  const style = intervalStyle(interval, range);
                  return style ? <span key={`unavailable-${interval.itemId}`}
                    className="timeline-segment timeline-cues-unavailable" style={style}
                    aria-label={`${behaviorLabels[behavior] ?? behavior} cues unavailable from ${elapsedExact(interval.startMs)} to ${elapsedExact(interval.endMs)}`} />
                    : null;
                })}
              {detections.filter((detection) => detection.behavior === behavior).map((detection) => {
                const style = intervalStyle(detection, range);
                return style ? <span key={detection.itemId} className="timeline-segment timeline-detection"
                  style={style} title={`${behaviorLabels[behavior] ?? behavior} detection · ${elapsedExact(detection.startMs)}—${elapsedExact(detection.endMs)}`}
                  aria-label={`${behaviorLabels[behavior] ?? behavior} detection from ${elapsedExact(detection.startMs)} to ${elapsedExact(detection.endMs)}, confidence ${detection.confidence}`} />
                  : null;
              })}
            </div>
          </div>)}
          <div className="timeline-row">
            <strong>Recorded events</strong>
            <div className="timeline-lane timeline-event-lane" aria-label="Recorded event markers"
              style={{ minHeight: `${Math.max(1, markerLayout.totalRows) * 2.75}rem` }}>
              {visibleEvents.map((event) => <button key={eventKey(event)} type="button"
                data-timeline-marker={eventKey(event)}
                tabIndex={rovingMarkerId === eventKey(event) ? 0 : -1}
                aria-pressed={selected !== null && eventKey(selected) === eventKey(event)}
                aria-label={eventLabel(event, items)}
                title={`${elapsedExact(eventTime(event))} · ${eventLabel(event, items)}`}
                className={`timeline-marker timeline-marker-${event.kind}${event.kind === 'emergency' ? ' ' + reviewStyles.emergency : ''}`}
                style={{ ...pointStyle(eventTime(event), range),
                  insetBlockStart: `${0.25 + (markerLayout.rows.get(eventKey(event)) ?? 0) * 2.75}rem` }}
                onFocus={() => setFocusedMarker(eventKey(event))}
                onClick={(click) => selectEvent(event, click.currentTarget)}>{eventMarks[event.kind]}</button>)}
            </div>
          </div>
        </div>
      </div>}
      {items.length === 0 && emergencies.length === 0 && <p>No timeline lanes are available without readable evidence.</p>}

      {items.length > 0 && <details>
        <summary>Exact observation intervals and detection spans</summary>
        <div className="timeline-table-scroll" role="region" aria-label="Exact interval evidence">
          <table>
            <thead><tr><th scope="col">Evidence</th><th scope="col">Start</th><th scope="col">End</th><th scope="col">Duration</th><th scope="col">Recorded cues</th></tr></thead>
            <tbody>
              {intervals.map((item) => <tr key={item.itemId}>
                <th scope="row">{item.status === 'usable' ? 'Usable observation'
                  : item.status === 'deliberatePause' ? 'Deliberate pause' : 'Observation lost'}</th>
                <td>{elapsedExact(item.startMs)}</td><td>{elapsedExact(item.endMs)}</td>
                <td>{durationExact(item.endMs - item.startMs)}</td>
                <td>{item.status === 'usable' ? item.observableBehaviors
                  .map((behavior) => behaviorLabels[behavior] ?? behavior).join(', ') || 'Unavailable' : 'Paused'}</td>
              </tr>)}
              {detections.map((item) => <tr key={item.itemId}>
                <th scope="row">{behaviorLabels[item.behavior] ?? item.behavior} detection</th>
                <td>{elapsedExact(item.startMs)}</td><td>{elapsedExact(item.endMs)}</td>
                <td>{durationExact(item.endMs - item.startMs)}</td>
                <td>Confidence {item.confidence}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </details>}
      {selected && <button type="button" onClick={showSelectedDetails}>Read selected details</button>}
    </section>

    {selectedIncident && <section aria-labelledby="evidence-heading" className="incident-evidence">
      <h2 id="evidence-heading" ref={panelHeading} tabIndex={-1}>Incident details · {elapsedExact(selectedIncident.startMs)}</h2>
      <p><strong>Start:</strong> {elapsedExact(selectedIncident.startMs)} · <strong>End:</strong> {elapsedExact(selectedIncident.endMs)} · <strong>Duration:</strong> {durationExact(selectedIncident.endMs - selectedIncident.startMs)}</p>
      {selectedIncident.detectionIds.map((id) => {
        const detection = detections.find((item) => item.itemId === id);
        if (!detection) return <p key={id}>Detection evidence unavailable for {id}.</p>;
        const measurements = items.filter((item): item is Measurement =>
          item.kind === 'measurement' && detection.measurementRefs.includes(item.itemId));
        return <div key={id}>
          <p>{behaviorLabels[detection.behavior] ?? detection.behavior}: {elapsedExact(detection.startMs)}—{elapsedExact(detection.endMs)}, duration {durationExact(detection.endMs - detection.startMs)}, confidence {detection.confidence}</p>
          <details>
            <summary>Supporting measurements · {behaviorLabels[detection.behavior] ?? detection.behavior}</summary>
            {measurements.map((measurement) => <p key={measurement.itemId}>
                {measurement.seriesVersion}: {measurement.samples.map((sample) =>
                  `${elapsedExact(sample.atMs)} ${sample.code}=${sample.value} ${sample.unit}`).join('; ')}
              </p>)}
            {detection.measurementRefs.length === 0 && <p>No supporting measurement was recorded for this detection.</p>}
            {measurements.length < detection.measurementRefs.length && <p>Some recorded supporting measurements are unavailable.</p>}
          </details>
        </div>;
      })}
      <h3>Recorded overlap</h3>
      {(() => {
        const associated = selectedIncident.detectionIds
          .map((id) => detections.find((item) => item.itemId === id)).filter((item): item is Detection => item !== undefined);
        const overlaps = associated.flatMap((left, index) => associated.slice(index + 1).map((right) => ({
          left, right, duration: Math.min(left.endMs, right.endMs) - Math.max(left.startMs, right.startMs),
        }))).filter(({ duration }) => duration > 0);
        return overlaps.length ? overlaps.map(({ left, right, duration }) => <p key={`${left.itemId}:${right.itemId}`}>
          Overlap: {durationExact(duration)} · {behaviorLabels[left.behavior] ?? left.behavior} and {behaviorLabels[right.behavior] ?? right.behavior}
        </p>) : <p>{associated.length === selectedIncident.detectionIds.length
          ? 'No positive overlap was recorded.' : 'Overlap evidence is incomplete.'}</p>;
      })()}
      {warnings.filter((warning) => warning.incidentId === selectedIncident.itemId).map((warning) =>
        <p key={warning.itemId}>{eventLabel({ kind: 'warning', item: warning }, items)} · severity {warning.level}</p>)}
      {syntheticDispatch && active && <IncidentContactAttempts key={'contact-attempts-' + selectedIncident.itemId}
        sessionId={sessionId} incidentId={selectedIncident.itemId} request={request} />}
      <IncidentClip key={'clip-' + selectedIncident.itemId} accountId={accountId} authorityId={authorityId}
        sessionId={sessionId} incidentId={selectedIncident.itemId} request={request} active={active} range={range} />
      {!syntheticDispatch && <p>Emergency delivery outcomes are not included in this session’s local review data.</p>}
      <div className="profile-actions">
        {selectedOutOfRange && <button type="button" onClick={returnToSelected}>Back to selected time</button>}
        <button type="button" onClick={closeDetails}>Close details</button>
      </div>
    </section>}

    {routeIncident && !selectedIncident && <>
      <p role="status">Incident timeline evidence is unavailable on this device.</p>
      {syntheticDispatch && active && <IncidentContactAttempts key={'contact-attempts-' + routeIncident}
        sessionId={sessionId} incidentId={routeIncident} request={request} />}
      <IncidentClip key={'clip-' + routeIncident} accountId={accountId} authorityId={authorityId}
        sessionId={sessionId} incidentId={routeIncident} request={request} active={active} range={range} />
    </>}

    {selectedWarning && <section aria-labelledby="warning-evidence-heading" className="incident-evidence">
      <h2 id="warning-evidence-heading" ref={panelHeading} tabIndex={-1}>Warning details · {elapsedExact(selectedWarning.atMs)}</h2>
      <p>Issued at {elapsedExact(selectedWarning.atMs)} · severity {selectedWarning.level}</p>
      <p>Constituent behaviors: {eventLabel({ kind: 'warning', item: selectedWarning }, items).replace(/^Combined warning: |^Warning: /, '')}.</p>
      {relatedIncident ? <div>
        <h3>Related incident</h3>
        <p><strong>Start:</strong> {elapsedExact(relatedIncident.startMs)} · <strong>End:</strong> {elapsedExact(relatedIncident.endMs)} · <strong>Duration:</strong> {durationExact(relatedIncident.endMs - relatedIncident.startMs)}</p>
        {relatedIncident.detectionIds.map((id) => {
          const detection = detections.find((item) => item.itemId === id);
          if (!detection) return <p key={id}>Detection evidence unavailable for {id}.</p>;
          return <p key={id}>{behaviorLabels[detection.behavior] ?? detection.behavior}: {elapsedExact(detection.startMs)}—{elapsedExact(detection.endMs)}, duration {durationExact(detection.endMs - detection.startMs)}, confidence {detection.confidence}</p>;
        })}
      </div> : <p>Associated incident evidence is unavailable.</p>}
      {acknowledgments.filter((ack) => ack.warningId === selectedWarning.itemId)
        .map((ack) => <p key={ack.itemId}>Acknowledged at {elapsedExact(ack.atMs)}</p>)}
      <p>Clip status was not provided with local warning evidence.</p>
      {!syntheticDispatch && <p>Emergency delivery outcomes are not included in this session’s local review data.</p>}
      <div className="profile-actions">
        {selectedOutOfRange && <button type="button" onClick={returnToSelected}>Back to selected time</button>}
        <button type="button" onClick={closeDetails}>Close details</button>
      </div>
    </section>}

    {selectedEmergency && <section aria-labelledby="emergency-evidence-heading" className="incident-evidence">
      <h2 id="emergency-evidence-heading" ref={panelHeading} tabIndex={-1}>Emergency Mode details · {elapsedExact(selectedEmergency.atMs)}</h2>
      <ol>
        {selectedEmergency.startedAt
          ? <li>Countdown started at {elapsedExact(selectedEmergency.atMs)} · {localDateTime(selectedEmergency.startedAt)}</li>
          : <li>No countdown start was recorded.</li>}
        {selectedEmergency.stoppedAt && <li>{emergencyLabel(selectedEmergency)} · {localDateTime(selectedEmergency.stoppedAt)}</li>}
      </ol>
      <h3>Contact attempts</h3>
      <RecordedContactAttempts attempts={selectedEmergency.attempts} />
      {selectedEmergency.incidentId && <Link href={sessionHref('detail', sessionId)
        + '&incident=' + encodeURIComponent(selectedEmergency.incidentId)} prefetch={false}
        onClick={(click) => {
          if (click.button !== 0 || click.ctrlKey || click.metaKey || click.altKey || click.shiftKey) return;
          const linked = events.find((event) => event.kind === 'incident' && event.item.itemId === selectedEmergency.incidentId);
          if (!linked) return;
          click.preventDefault();
          setSelected(linked);
          updateEventLink(linked);
          if (range && (eventTime(linked) < range.start || eventTime(linked) > range.end)) {
            const width = range.end - range.start;
            updateRange(clampRange(eventTime(linked) - width / 2, width, domain), 'Related incident in view');
          }
          directFocus.current = eventKey(linked);
        }}>Review related incident</Link>}
      <div className="profile-actions">
        {selectedOutOfRange && <button type="button" onClick={returnToSelected}>Back to selected time</button>}
        <button type="button" onClick={closeDetails}>Close details</button>
      </div>
    </section>}

    <section aria-labelledby="event-list-heading">
      <h2 id="event-list-heading">Visible range events</h2>
      {visibleEvents.length ? <ol>{visibleEvents.map((event) => <li key={eventKey(event)}>
        {event.kind !== 'incident' && <span>{elapsedExact(eventTime(event))} · </span>}
        <button type="button" aria-pressed={selected !== null && eventKey(selected) === eventKey(event)}
          onClick={(click) => selectEvent(event, click.currentTarget)}>{eventLabel(event, items)}</button>
        {selected !== null && eventKey(selected) === eventKey(event)
          && <button type="button" onClick={showSelectedDetails}>Read selected details</button>}
      </li>)}</ol> : <p>No recorded events in the visible range.</p>}
    </section>
    <SessionBehaviorAnalysis analysis={behaviorAnalysis} />

    <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
    <div className="session-actions"><Link href={historyBackHref()} prefetch={false}>Back to Sessions</Link>
      {fixtureAnalytics && <Link href={privatePath('overview')} prefetch={false}>Personal Overview</Link>}{deleteAction}</div>
  </div>;
}
