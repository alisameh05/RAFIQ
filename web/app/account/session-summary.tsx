'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  analyticsLabel, dispositionLabel, parseAnalyticsStatus, parseReachingDisposition,
  type AnalyticsStatus, type ReachingDisposition,
} from './evaluation';
import { historyBackHref, historyDetailHref } from './session-history';
import { DeleteSessionAction } from './delete-session-action';
import { InterruptedRecovery } from './session-recovery';
import {
  canRetryRead, GateProblem, parseSession, parseSyncState, type GateRequest, type SessionRecord, type SyncState,
} from './session-contract';
import { clipNeedsTransfer, discardUnsentClips, queuedClips, type QueuedClip } from './clip-private-store';
import { syncQueuedClips } from './clip-sync';
import { createIndexedDbPrivateStore, privateStoreCallbacks } from './private-store';
import { pendingRecordingWithdrawal, subscribeToRecordingWithdrawal } from './recording-consent';

function displayTime(value: string | null) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Not recorded' : date.toLocaleString();
}

function clipUploadSummary(clips: QueuedClip[], clipChoice: string | null) {
  if (clips.length === 0) {
    return clipChoice === 'saved'
      ? 'No clips match the recording settings or no clip was created.'
      : 'Recording off for this session';
  }
  const counts = {
    published: clips.filter((clip) => clip.state === 'published').length,
    queued: clips.filter(clipNeedsTransfer).length,
    unavailable: clips.filter((clip) => clip.state === 'unavailable').length,
    truncated: clips.filter((clip) => clip.truncated && clip.state !== 'unavailable').length,
  };
  const parts: string[] = [];
  if (counts.published) parts.push(`${counts.published} available`);
  if (counts.queued) parts.push(`${counts.queued} queued or retryable`);
  if (counts.unavailable) parts.push(`${counts.unavailable} unavailable`);
  if (counts.truncated) parts.push(`${counts.truncated} truncated`);
  return parts.join(' · ') || 'No clips match the recording settings or no clip was created.';
}

function stored(key: string) {
  if (typeof window === 'undefined') return null;
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

const unknownDisposition: ReachingDisposition = {
  state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1',
  summary: 'Reaching is Pending until approved evidence passes every gate.',
  gates: [],
};

type StatusScope = 'session' | 'records' | 'analytics';
type ReadFailure = { retryable: boolean };
type SummaryData = {
  record: SessionRecord | null;
  sync: SyncState | null;
  analytics: AnalyticsStatus | null;
  disposition: ReachingDisposition | null;
  failures: Partial<Record<StatusScope, ReadFailure>>;
  interrupted: boolean;
};

const initialState: SummaryData = {
  record: null, sync: null, analytics: null, disposition: null, failures: {}, interrupted: false,
};
const initialDelay = 2_000;
const maximumDelay = 15_000;
const timerLimit = 2_147_483_647;

export function SessionSummary({ sessionId, accountId, boundDeviceId, request, active, fixture, liveRuntime = false, headingRef }: {
  sessionId: string;
  accountId: string;
  boundDeviceId?: string;
  request: GateRequest;
  active: boolean;
  fixture: boolean;
  liveRuntime?: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const [data, setData] = useState<SummaryData>(initialState);
  const [deleted, setDeleted] = useState(false);
  const [clips, setClips] = useState<QueuedClip[]>([]);
  const [clipReadFailed, setClipReadFailed] = useState(false);
  const [recoveryRevision, setRecoveryRevision] = useState(0);
  const [checking, setChecking] = useState<StatusScope | null>(null);
  const [retryBlocked, setRetryBlocked] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const snapshot = useRef(data);
  const clock = useRef({ delay: initialDelay, dueAt: 0, retryAt: 0 });
  const check = useRef<((scope: StatusScope) => void) | null>(null);
  const focusAfterUpdate = useRef<StatusScope | null>(null);
  const recordsHeading = useRef<HTMLHeadingElement>(null);
  const analyticsHeading = useRef<HTMLHeadingElement>(null);
  const read = useEffectEvent((path: string, signal: AbortSignal) => request(path, signal));

  const transfer = useEffectEvent(request);
  const ended = data.record?.state === 'ended';

  useEffect(() => {
    if (!active || deleted) return;
    let current = true;
    let inFlight = false;
    const controller = new AbortController();
    const store = createIndexedDbPrivateStore(privateStoreCallbacks(transfer, sessionId, controller.signal));
    const readClips = async () => {
      const clips = await queuedClips(accountId, sessionId);
      if (current) {
        setClips(clips);
        setClipReadFailed(false);
      }
      return clips;
    };
    const refresh = async () => {
      if (inFlight || !current) return;
      inFlight = true;
      try {
        const clips = await readClips();
        if (ended && (fixture || liveRuntime) && boundDeviceId && clips.some(clipNeedsTransfer)) {
          await syncQueuedClips({
            accountId, sessionId, deviceId: boundDeviceId, request: transfer, signal: controller.signal,
            unlock: (registration) => registration ? store.restoreKey(accountId, registration, false)
              : store.ensureKey(accountId, boundDeviceId),
          });
          if (current) await readClips();
        }
      } catch {
        if (current && !controller.signal.aborted) setClipReadFailed(true);
      } finally {
        inFlight = false;
      }
    };
    const unsubscribe = subscribeToRecordingWithdrawal(accountId, () => {
      if (!pendingRecordingWithdrawal(accountId)) return;
      controller.abort();
      void discardUnsentClips(accountId).then(readClips).catch(() => undefined);
    });
    if (pendingRecordingWithdrawal(accountId)) {
      void discardUnsentClips(accountId).catch(() => undefined);
    }
    const wake = () => { void refresh(); };
    wake();
    const timer = window.setInterval(wake, 2_000);
    window.addEventListener('online', wake);
    return () => {
      current = false;
      controller.abort();
      unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener('online', wake);
    };
  }, [accountId, active, boundDeviceId, deleted, ended, fixture, liveRuntime, sessionId]);

  useEffect(() => {
    if (!active || deleted) return;
    let timer: number | undefined;
    let current: AbortController | null = null;
    let manual: StatusScope | null = null;
    const timing = clock.current;
    const sessionPath = '/sessions/' + sessionId;

    function abort() {
      window.clearTimeout(timer);
      current?.abort();
      current = null;
      manual = null;
    }

    function arm() {
      window.clearTimeout(timer);
      if (document.hidden || current) return;
      const now = Date.now();
      const waiting = timing.retryAt > now;
      setRetryBlocked(waiting);
      const wakeAt = waiting && timing.dueAt === Infinity
        ? timing.retryAt : Math.max(timing.dueAt, timing.retryAt);
      if (wakeAt === Infinity) return;
      timer = window.setTimeout(() => {
        if (document.hidden) return;
        if (timing.retryAt > Date.now() || timing.dueAt > Date.now()) arm();
        else void refresh();
      }, Math.min(timerLimit, Math.max(0, wakeAt - now)));
    }

    async function refresh(scope?: StatusScope) {
      if (document.hidden || timing.retryAt > Date.now()) return;
      if (scope) {
        if (manual) return;
        abort();
        manual = scope;
        setChecking(scope);
        setAnnouncement('');
        timing.delay = initialDelay;
      } else if (current) {
        return;
      }
      const controller = new AbortController();
      current = controller;
      const { signal } = controller;
      const previous = snapshot.current;
      const next: SummaryData = { ...previous, failures: { ...previous.failures } };

      async function status<T>(statusScope: StatusScope, path: string, parse: (result: unknown) => T) {
        try {
          const value = parse(await read(path, signal));
          delete next.failures[statusScope];
          return value;
        } catch (error) {
          if (!signal.aborted) {
            if (error instanceof GateProblem) timing.retryAt = Math.max(timing.retryAt, error.retryAt);
            next.failures[statusScope] = { retryable: canRetryRead(error) };
          }
          return null;
        }
      }

      const record = await status('session', sessionPath, (result) => {
        const parsed = parseSession(result);
        if (parsed.sessionId !== sessionId) throw new GateProblem('invalid_session', undefined, 422);
        return parsed;
      });
      if (signal.aborted) return;
      if (record) {
        next.record = record;
        const marker = stored('rafiq-session-interrupted-' + sessionId);
        next.interrupted = record.state !== 'ended' && marker !== null;
        if (marker !== null && !next.interrupted) {
          try { sessionStorage.removeItem('rafiq-session-interrupted-' + sessionId); } catch { /* optional storage */ }
        }
        if (!next.interrupted) {
          const [sync, analytics, disposition] = await Promise.all([
            status('records', sessionPath + '/sync', (result) => {
              const parsed = parseSyncState(result);
              if (parsed.sessionId !== sessionId) throw new GateProblem('invalid_sync', undefined, 422);
              return parsed;
            }),
            status('analytics', sessionPath + '/analytics', (result) => {
              const parsed = parseAnalyticsStatus(result);
              if (parsed.result && parsed.result.sessionId !== sessionId) {
                throw new GateProblem('invalid_analytics', undefined, 422);
              }
              return parsed;
            }),
            previous.disposition ?? read('/qualification/reaching', signal).then(parseReachingDisposition).catch(() => null),
          ]);
          if (signal.aborted) return;
          next.sync = sync ?? previous.sync;
          next.analytics = analytics ?? previous.analytics;
          next.disposition = disposition ?? previous.disposition;
        }
      }

      const pending = !next.interrupted && next.record !== null
        && (next.record.state === 'syncing' || next.record.state === 'active' ||
          ((next.analytics?.state ?? next.record.analyticsState) === 'pending'
            && next.failures.analytics?.retryable !== false))
        && next.failures.session?.retryable !== false;
      const delay = timing.delay === initialDelay ? initialDelay
        : Math.min(maximumDelay, Math.round(timing.delay * (0.85 + Math.random() * 0.3)));
      timing.dueAt = pending ? Date.now() + delay : Infinity;
      timing.delay = Math.min(maximumDelay, timing.delay * 2);
      current = null;
      manual = null;
      setChecking(null);
      const focusedRetry = (document.activeElement as HTMLElement | null)?.dataset.summaryRetry as StatusScope | undefined;
      if (focusedRetry && !next.failures[focusedRetry]?.retryable) focusAfterUpdate.current = focusedRetry;
      if (next.record?.state === 'ended' && next.analytics?.state === 'ready'
        && (previous.record?.state !== 'ended' || previous.analytics?.state !== 'ready')) {
        setAnnouncement('Analytics ready.');
      } else if (scope) {
        setAnnouncement(next.failures[scope] ? 'Couldn’t check the status.' : 'Status checked.');
      }
      snapshot.current = next;
      setData(next);
      arm();
    }

    const onVisibility = () => {
      if (document.hidden) pause();
    };
    function pause() {
      abort();
      setChecking(null);
    }
    check.current = (scope) => void refresh(scope);
    window.addEventListener('pagehide', pause);
    document.addEventListener('visibilitychange', onVisibility);
    arm();
    return () => {
      abort();
      check.current = null;
      window.removeEventListener('pagehide', pause);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, accountId, deleted, sessionId, recoveryRevision]);

  useLayoutEffect(() => {
    const focused = focusAfterUpdate.current;
    if (focused) {
      focusAfterUpdate.current = null;
      (focused === 'records' ? recordsHeading : focused === 'analytics' ? analyticsHeading : headingRef)
        .current?.focus({ preventScroll: true });
    }
  }, [data, headingRef]);

  const { record, sync, analytics, interrupted, failures } = data;
  const disposition = data.disposition ?? unknownDisposition;
  const result = record?.state === 'ended' && analytics?.state === 'ready' ? analytics.result : null;
  const clipChoice = stored('rafiq-session-recording-' + sessionId);
  const clipSummary = clipReadFailed ? 'Clip status is unavailable on this device.'
    : clipUploadSummary(clips, clipChoice);
  const durable = sync?.durableItemIds.length ?? 0;
  const back = <Link href={historyBackHref()} prefetch={false}>Back to Sessions</Link>;
  const deleteAction = record && <DeleteSessionAction accountId={accountId} record={record} request={request}
    onDeleted={() => setDeleted(true)} />;
  const retry = (scope: StatusScope) => failures[scope]?.retryable && <button
    className="entry-action entry-secondary" type="button" data-summary-retry={scope}
    aria-disabled={checking !== null || retryBlocked} onClick={() => check.current?.(scope)}>
    {checking === scope ? 'Checking…' : 'Check again'}
  </button>;

  const elapsed = record?.finalizationKind === 'interrupted' ? record.lastDurableObservationMs
    : record?.endedAt && record.startedAt
      ? Math.max(0, Date.parse(record.endedAt) - Date.parse(record.startedAt)) : null;

  if (deleted) return <p role="status">Session deleted</p>;
  if (record && interrupted) {
    if (!fixture && !liveRuntime) return <>
      <h1 ref={headingRef} tabIndex={-1}>Session recovery</h1>
      <p role="status">Private recovery is unavailable in this environment. The camera is off.</p>
      <div className="session-actions">{back}{deleteAction}</div>
    </>;
    return <><InterruptedRecovery record={record} accountId={accountId} request={request}
      headingRef={headingRef} boundDeviceId={boundDeviceId}
      onRecovered={() => {
        clock.current = { delay: initialDelay, dueAt: 0, retryAt: clock.current.retryAt };
        snapshot.current = { ...snapshot.current, interrupted: false };
        setRecoveryRevision((revision) => revision + 1);
      }} />
      <div className="session-actions">{back}{deleteAction}</div></>;
  }

  return <div className="session-summary">
    <h1 ref={headingRef} tabIndex={-1}>{record?.finalizationKind === 'interrupted'
      ? 'Session interrupted' : record?.state === 'ended' ? 'Session ended' : 'Session status'}</h1>
    <p role="status" className="entry-status">{announcement}</p>
    {!record && !failures.session && <p role="status">Loading session summary…</p>}
    {failures.session && <div className="profile-actions">
      <p role="alert">Couldn’t load session status.</p>
      {retry('session')}
    </div>}
    {record && <>
      {fixture && <p className="entry-notice">Synthetic session record. Local fixtures and queued records are not validated analytics or detection evidence.</p>}
      {record.state === 'ended' && <p><strong>Camera off.</strong> Stopped before finalization.</p>}
      <dl className="summary-grid">
        <dt>Started</dt><dd>{displayTime(record.startedAt)}</dd>
        <dt>Ended</dt><dd>{displayTime(record.endedAt)}</dd>
        <dt>Time zone</dt><dd>{Intl.DateTimeFormat().resolvedOptions().timeZone}</dd>
        <dt>Elapsed</dt><dd>{elapsed === null || !Number.isFinite(elapsed)
          ? 'Not available' : `${Math.round(elapsed / 1000)} seconds`}</dd>
        <dt>Last durable observation</dt><dd>{record.lastDurableObservationMs === null
          ? 'Not available' : `${Math.round(record.lastDurableObservationMs / 1000)} seconds into the session`}</dd>
      </dl>
      {record.finalizationKind === 'interrupted' && <details>
        <summary>How this session ended</summary>
        <p>{record.lastDurableObservationMs === null ? 'This session was finalized as interrupted.'
          : 'This session was finalized as interrupted at its last durable observation.'}</p>
      </details>}
      <section aria-label="Session status">
        <ul className="readiness-list">
          <li data-ready={record.state === 'ended'}>
            <h2 ref={recordsHeading} tabIndex={-1}>Session records</h2>
            <span data-state={record.state === 'ended' ? 'ready' : 'pending'}>
              {record.state === 'ended' ? 'Session records synced.' : 'Syncing session records.'}
              {durable > 0 ? ` ${durable} required record${durable === 1 ? '' : 's'} committed with durable receipts.` : ''}
            </span>
            {failures.records && <><span>Couldn’t check record receipts.</span>{retry('records')}</>}
          </li>
          <li data-ready={result !== null}>
            <h2 ref={analyticsHeading} tabIndex={-1}>Analytics</h2>
            <span data-state={record.state === 'ended' ? analytics?.state : 'pending'}>
              {record.state !== 'ended' ? 'Waiting for session records.'
                : analytics ? `${analyticsLabel(analytics.state)}. ${analytics.reason ?? ''}`
                  : failures.analytics ? 'Analytics status unavailable.' : 'Checking analytics status…'}
            </span>
            {failures.analytics && <><span>Couldn’t check analytics status.</span>{retry('analytics')}</>}
          </li>
          <li>
            <h2>Clip uploads (optional)</h2>
            <span data-state={clipReadFailed ? 'unavailable'
              : clips.some((clip) => clip.state === 'published') ? 'ready'
              : clips.some((clip) => clip.state === 'unavailable') ? 'unavailable'
                : clips.some(clipNeedsTransfer) ? 'pending' : 'unavailable'}>
              {clipSummary}
            </span>
          </li>
        </ul>
      </section>
    </>}
    <div className="session-actions">
      {result && <a href={historyDetailHref(sessionId)}>Open session details</a>}
      {back}
      {deleteAction}
    </div>
    {result && <section id="session-details" className="analytics-result" tabIndex={-1}>
      <h2>Session details</h2>
      <p>Provenance: {result.provenance.inputRevision} ·
        {result.provenance.methodVersion} ·
        {result.provenance.analysisVersion}. Independent rerun verified with
        absolute error {result.provenance.validation.maxAbsoluteError}.</p>
      <table>
        <caption>Validated metrics</caption>
        <thead><tr><th scope="col">Metric</th><th scope="col">Value</th><th scope="col">Unit</th></tr></thead>
        <tbody>{result.metrics.map((metric) => <tr key={metric.code}>
          <td>{metric.code}</td><td>{metric.value}</td><td>{metric.unit}</td>
        </tr>)}</tbody>
      </table>
    </section>}
    {record && <>
      <section aria-labelledby="reaching-heading">
        <h2 id="reaching-heading">Reaching disposition</h2>
        <p data-state={disposition.state}>{dispositionLabel(disposition.state)} — {disposition.summary}</p>
        {fixture && <p>Criteria {disposition.criteriaVersion}. Fixture records cannot satisfy approval or held-out evidence gates.</p>}
        <ul className="readiness-list">
          {disposition.gates.map((gate) => <li key={gate.id} data-ready={gate.status === 'passed'}>
            <strong>{gate.label}</strong>
            <span>{dispositionLabel(gate.status)}{gate.evidenceRef ? ` · ${gate.evidenceRef}` : ''}</span>
          </li>)}
        </ul>
      </section>
    </>}
  </div>;
}
