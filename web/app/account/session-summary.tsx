'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { AnimatedDisclosure, Banner, DataTable, PenIcon } from '../pen';
import { clipOutcome, type OutcomeRow } from './clip-outcome';
import { useOnline } from './use-online';
import {
  analyticsLabel, dispositionLabel, parseAnalyticsStatus, parseReachingDisposition,
  type AnalyticsStatus, type ReachingDisposition,
} from './evaluation';
import { historyBackHref, historyDetailHref } from './session-history';
import { DeleteSessionAction } from './delete-session-action';
import { clockTime, OutcomeHeader, OutcomePanel, OutcomeStatus, sessionIdentity } from './session-outcome';
import { InterruptedRecovery } from './session-recovery';
import {
  canRetryRead, GateProblem, parseSession, parseSyncState, type GateRequest, type SessionRecord, type SyncState,
} from './session-contract';
import { clipNeedsTransfer, discardUnsentClips, queuedClips, type QueuedClip } from './clip-private-store';
import { syncQueuedClips } from './clip-sync';
import { createIndexedDbPrivateStore, privateStoreCallbacks } from './private-store';
import { pendingRecordingWithdrawal, subscribeToRecordingWithdrawal } from './recording-consent';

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

/** Refusals that another request with the same session records cannot change. */
const refusedAnalytics: Record<string, string> = {
  analytics_input_too_large: 'This session has too many records to analyze.',
  analytics_input_unavailable: 'The session records needed for analytics are incomplete.',
};

const rejectedReceipts = new Set(['invalid', 'conflict', 'permanentlyIneligible']);

function recordsRow(record: SessionRecord, sync: SyncState | null, online: boolean): OutcomeRow {
  const durable = new Set(sync?.durableItemIds).size;
  const committed = durable > 0
    ? `${durable} required record${durable === 1 ? '' : 's'} committed with durable receipts.` : '';
  if (record.state === 'ended') {
    const kept = new Set(sync?.durableItemIds);
    const rejected = new Set(sync?.receipts.filter((receipt) => rejectedReceipts.has(receipt.status) && !kept.has(receipt.itemId))
      .map((receipt) => receipt.itemId)).size;
    if (rejected > 0) return {
      icon: 'circle-alert', tone: 'attention', title: 'Some records unavailable',
      reason: [`${rejected} record${rejected === 1 ? ' was' : 's were'} not accepted by the service.`, committed].filter(Boolean).join(' '),
    };
    return { icon: 'circle-check', tone: 'ready', title: 'Session records synced', reason: committed };
  }
  if (!online) return {
    icon: 'wifi-off', title: 'Waiting for connection', reason: 'Saved records will sync when the connection returns.',
  };
  return record.state === 'active'
    ? { icon: 'clock-3', title: 'Waiting for the session to end', reason: committed }
    : { icon: 'refresh-cw', title: 'Syncing session records', reason: committed, busy: true };
}

function analyticsRow(record: SessionRecord, analytics: AnalyticsStatus | null, failed: boolean, checking: boolean): OutcomeRow {
  if (record.state !== 'ended') return {
    icon: 'clock-3', title: 'Waiting for session records', reason: failed ? 'Couldn’t check analytics status.' : undefined,
  };
  const known = analytics ? [analyticsLabel(analytics.state) + '.', analytics.reason].filter(Boolean).join(' ') : '';
  if (checking) return { icon: 'refresh-cw', title: 'Checking…', reason: 'Requesting the latest status.', busy: true };
  if (failed) return {
    icon: 'circle-alert', tone: 'attention', title: 'Couldn’t check analytics status',
    reason: ['The latest status could not be read.', known && 'Last known: ' + known].filter(Boolean).join(' '),
  };
  if (!analytics) return { icon: 'refresh-cw', title: 'Checking analytics status…', busy: true };
  if (analytics.state === 'pending') return { icon: 'refresh-cw', title: 'Processing analytics', reason: known, busy: true };
  return analytics.state === 'ready'
    ? { icon: 'circle-check', tone: 'ready', title: 'Analytics ready', reason: known }
    : { icon: 'circle-alert', tone: 'attention', title: 'Analytics unavailable', reason: known };
}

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
  const [retryingClips, setRetryingClips] = useState(false);
  const retryClips = useRef<(() => Promise<void>) | null>(null);
  const online = useOnline();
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
  const clipsHeading = useRef<HTMLHeadingElement>(null);
  const read = useEffectEvent((path: string, signal: AbortSignal) => request(path, signal));
  // A retry after a lost response keeps its key, so the server replays the same job.
  const analyticsKey = useRef<{ sessionId: string; key: string } | null>(null);
  const startAnalytics = useEffectEvent((path: string, signal: AbortSignal) => {
    if (analyticsKey.current?.sessionId !== sessionId) analyticsKey.current = { sessionId, key: crypto.randomUUID() };
    return request(path, signal, 'POST', { schemaVersion: 1 }, { idempotencyKey: analyticsKey.current.key });
  });

  const transfer = useEffectEvent(request);
  const ended = data.record?.state === 'ended';

  useEffect(() => {
    if (!active || deleted) return;
    let current = true;
    let inFlight: Promise<void> | null = null;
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
    const transferClips = async () => {
      if (!current) return;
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
      }
    };
    // A manual retry joins the transfer already running instead of reporting early.
    const refresh = () => inFlight ??= transferClips().finally(() => { inFlight = null; });
    const unsubscribe = subscribeToRecordingWithdrawal(accountId, () => {
      if (!pendingRecordingWithdrawal(accountId)) return;
      controller.abort();
      void discardUnsentClips(accountId).then(readClips).catch(() => undefined);
    });
    if (pendingRecordingWithdrawal(accountId)) {
      void discardUnsentClips(accountId).catch(() => undefined);
    }
    const wake = () => { void refresh(); };
    retryClips.current = refresh;
    wake();
    const timer = window.setInterval(wake, 2_000);
    window.addEventListener('online', wake);
    return () => {
      current = false;
      retryClips.current = null;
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

      async function status<R, T>(statusScope: StatusScope, load: () => Promise<R>, parse: (result: R) => T) {
        try {
          const value = parse(await load());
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

      const record = await status('session', () => read(sessionPath, signal), (result) => {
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
          const readAnalytics = async () => {
            const path = sessionPath + '/analytics';
            const current = parseAnalyticsStatus(await read(path, signal));
            // Nothing else requests the calculation for a camera session, and D05 links to D07 only when it is ready.
            if (!liveRuntime || record.state !== 'ended' || current.state !== 'unavailable' || current.job) return current;
            try {
              return parseAnalyticsStatus(await startAnalytics(path, signal));
            } catch (error) {
              if (!(error instanceof GateProblem) || !Object.hasOwn(refusedAnalytics, error.code)) throw error;
              return { ...current, reason: refusedAnalytics[error.code] };
            }
          };
          const [sync, analytics, disposition] = await Promise.all([
            status('records', () => read(sessionPath + '/sync', signal), (result) => {
              const parsed = parseSyncState(result);
              if (parsed.sessionId !== sessionId) throw new GateProblem('invalid_sync', undefined, 422);
              return parsed;
            }),
            status('analytics', readAnalytics, (parsed) => {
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
  }, [active, accountId, deleted, liveRuntime, sessionId, recoveryRevision]);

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
  const clipRow = clipReadFailed
    ? { icon: 'circle-alert', tone: 'attention', title: 'Clip status unavailable',
      reason: 'Clip status is unavailable on this device.' } satisfies OutcomeRow
    : clipOutcome(clips, { choice: clipChoice, online, retrying: retryingClips });
  const clipRetryAt = Math.min(...clips.filter(clipNeedsTransfer).map((clip) => clip.retryAt ?? 0));
  const back = <Link className="outcome-button outcome-back" href={historyBackHref()} prefetch={false}>
    <PenIcon name="arrow-left" />Back to Sessions</Link>;
  const deleteAction = record && <DeleteSessionAction accountId={accountId} record={record} request={request}
    onDeleted={() => setDeleted(true)} />;
  const retry = (scope: StatusScope) => failures[scope]?.retryable && <StatusRetry scope={scope}
    checking={checking === scope} disabled={checking !== null || retryBlocked} checkStatus={check} />;

  async function retryClipUpload() {
    if (retryingClips || !retryClips.current) return;
    setRetryingClips(true);
    setAnnouncement('');
    await retryClips.current();
    setRetryingClips(false);
    setAnnouncement('Clip upload checked.');
    // The button leaves when the transfer settles, so keep the position on its row.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) clipsHeading.current?.focus({ preventScroll: true });
    });
  }

  const elapsed = record?.finalizationKind === 'interrupted' ? record.lastDurableObservationMs
    : record?.endedAt && record.startedAt
      ? Math.max(0, Date.parse(record.endedAt) - Date.parse(record.startedAt)) : null;

  if (deleted) return <p role="status">Session deleted</p>;
  if (record && interrupted) {
    if (!fixture && !liveRuntime) return <div className="session-outcome">
      <OutcomeHeader title="Session recovery" headingRef={headingRef} cameraOff
        identity={sessionIdentity(record.startedAt, record.endedAt)}>
        <p role="status">Private recovery is unavailable in this environment. The camera is off.</p>
      </OutcomeHeader>
      <div className="outcome-actions">{back}{deleteAction}</div>
    </div>;
    return <InterruptedRecovery record={record} accountId={accountId} request={request}
      headingRef={headingRef} boundDeviceId={boundDeviceId} clips={clipRow} online={online}
      actions={<>{back}{deleteAction}</>}
      onRecovered={() => {
        clock.current = { delay: initialDelay, dueAt: 0, retryAt: clock.current.retryAt };
        snapshot.current = { ...snapshot.current, interrupted: false };
        // The recovery rows unmount, so continue from the page heading.
        focusAfterUpdate.current = 'session';
        setRecoveryRevision((revision) => revision + 1);
      }} />;
  }

  const finalizedInterrupted = record?.finalizationKind === 'interrupted';
  const records = record && recordsRow(record, sync, online);
  const analysis = record && analyticsRow(record, analytics, Boolean(failures.analytics), checking === 'analytics');
  const title = record ? finalizedInterrupted ? 'Session interrupted' : record.state === 'ended' ? 'Session ended' : 'Session status'
    : checking === 'session' ? 'Checking…' : failures.session ? 'Couldn’t load session status' : 'Loading session status';
  const working = !record ? failures.session && checking !== 'session' ? '' : 'Loading session status'
    : failures.session ? '' : records?.busy ? 'Syncing session records' : analysis?.busy ? 'Processing analytics' : '';
  const endpoint = record && record.lastDurableObservationMs !== null
    ? Date.parse(record.startedAt) + record.lastDurableObservationMs : null;

  return <div className="session-outcome">
    <OutcomeHeader title={title} headingRef={headingRef} working={working} cameraOff={record?.state === 'ended'}
      identity={record ? sessionIdentity(record.startedAt, record.endedAt) : undefined}>
      {failures.session && <>
        {record ? <p role="alert">Couldn’t load session status.</p>
          : <p role="alert">The session status could not be read.</p>}
        {retry('session')}
      </>}
      {finalizedInterrupted && <AnimatedDisclosure label="How this session ended" triggerClassName="outcome-disclosure"
        chevron={<PenIcon name="chevron-down" />}>
        <div className="outcome-explanation">
          <p>Monitoring stopped when this session was interrupted.{' '}{endpoint !== null && Number.isFinite(endpoint)
            ? `The last saved observation was at ${clockTime(endpoint)}.` : 'Saved records were recovered.'}</p>
        </div>
      </AnimatedDisclosure>}
    </OutcomeHeader>
    <p role="status" className="sr-only">{announcement}</p>
    {record && records && analysis && <OutcomePanel>
      <OutcomeStatus heading="Session records" headingRef={recordsHeading} row={checking === 'records'
        ? { icon: 'refresh-cw', title: 'Checking…', reason: 'Requesting the latest status.', busy: true }
        : failures.records ? { ...records, reason: [records.reason, 'Couldn’t check record receipts.'].filter(Boolean).join(' ') } : records}
        action={retry('records')} />
      <OutcomeStatus heading="Analytics" headingRef={analyticsHeading} row={analysis} action={retry('analytics')} />
      <OutcomeStatus heading="Clip uploads" headingRef={clipsHeading} optional row={clipRow}
        action={!clipReadFailed && record.state === 'ended' && ('canRetry' in clipRow && clipRow.canRetry || retryingClips)
          && boundDeviceId && (fixture || liveRuntime) && <ClipRetry retryAt={clipRetryAt} busy={retryingClips}
            onRetry={() => void retryClipUpload()} />} />
    </OutcomePanel>}
    <div className="outcome-actions">
      {result && <a className="outcome-button" data-tone="primary" href={historyDetailHref(sessionId)}>
        <PenIcon name="arrow-up-right" />Open session details</a>}
      {back}
    </div>
    {record && <div className="outcome-more">
      {fixture && <Banner tone="neutral" role="note">Synthetic session record. Local fixtures and queued records are not validated analytics or detection evidence.</Banner>}
      <dl className="outcome-facts">
        <div><dt>Elapsed</dt><dd>{elapsed === null || !Number.isFinite(elapsed)
          ? 'Not available' : `${Math.round(elapsed / 1000)} seconds`}</dd></div>
        <div><dt>Last durable observation</dt><dd>{record.lastDurableObservationMs === null
          ? 'Not available' : `${Math.round(record.lastDurableObservationMs / 1000)} seconds into the session`}</dd></div>
      </dl>
      {result && <section id="session-details" tabIndex={-1}>
        <h2>Session details</h2>
        <p>Provenance: {result.provenance.inputRevision} ·
          {' '}{result.provenance.methodVersion} ·
          {' '}{result.provenance.analysisVersion}. Independent rerun verified with
          absolute error {result.provenance.validation.maxAbsoluteError}.</p>
        <DataTable caption="Validated metrics" columns={['Metric', 'Value', 'Unit']}>
          {result.metrics.map((metric) => <tr key={metric.code}>
            <td>{metric.code}</td><td>{metric.value}</td><td>{metric.unit}</td>
          </tr>)}
        </DataTable>
      </section>}
      <section aria-labelledby="reaching-heading">
        <h2 id="reaching-heading">Reaching disposition</h2>
        <p>{dispositionLabel(disposition.state)} — {disposition.summary}</p>
        {fixture && <p>Criteria {disposition.criteriaVersion}. Fixture records cannot satisfy approval or held-out evidence gates.</p>}
        {disposition.gates.length > 0 && <ul className="outcome-gates">
          {disposition.gates.map((gate) => <li key={gate.id} data-ready={gate.status === 'passed'}>
            <strong>{gate.label}</strong>
            <span>{dispositionLabel(gate.status)}{gate.evidenceRef ? ` · ${gate.evidenceRef}` : ''}</span>
          </li>)}
        </ul>}
      </section>
      {deleteAction && <div>{deleteAction}</div>}
    </div>}
  </div>;
}

function StatusRetry({ scope, checking, disabled, checkStatus }: {
  scope: StatusScope;
  checking: boolean;
  disabled: boolean;
  checkStatus: RefObject<((scope: StatusScope) => void) | null>;
}) {
  return <button className="outcome-button" type="button" data-summary-retry={scope} aria-disabled={disabled}
    onClick={() => checkStatus.current?.(scope)}>
    <PenIcon name="rotate-ccw" />{checking ? 'Checking…' : 'Check again'}</button>;
}

/** Holds the manual retry until the service window opens. */
function ClipRetry({ retryAt, busy, onRetry }: { retryAt: number; busy: boolean; onRetry: () => void }) {
  const [blocked, setBlocked] = useState(true);
  useEffect(() => {
    const open = window.setTimeout(() => setBlocked(false), Math.min(timerLimit, Math.max(0, retryAt - Date.now())));
    return () => {
      window.clearTimeout(open);
      setBlocked(true);
    };
  }, [retryAt]);
  return <button className="outcome-button" type="button" aria-disabled={busy || blocked}
    onClick={() => { if (!busy && !blocked) onRetry(); }}>
    <PenIcon name="rotate-ccw" />{busy ? 'Retrying…' : 'Retry clip upload'}</button>;
}
