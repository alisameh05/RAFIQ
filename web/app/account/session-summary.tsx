'use client';

import Link from 'next/link';
import { useEffect, useState, type RefObject } from 'react';
import { privatePath } from '../account-entry/return';
import {
  analyticsLabel, dispositionLabel, parseAnalyticsStatus, parseReachingDisposition,
  type AnalyticsStatus, type ReachingDisposition,
} from './evaluation';
import { InterruptedRecovery } from './session-recovery';
import {
  GateRequest, parseSession, parseSyncState, type SessionRecord, type SyncState,
} from './session-contract';

function displayTime(value: string | null) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Not recorded' : date.toLocaleString();
}

function stored(key: string) {
  if (typeof window === 'undefined') return null;
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

const unavailableAnalytics: AnalyticsStatus = {
  state: 'unavailable', reason: 'Analytics could not be checked.', result: null,
};
const unknownDisposition: ReachingDisposition = {
  state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1',
  summary: 'Reaching is Pending until approved evidence passes every gate.',
  gates: [],
};

export function SessionSummary({ sessionId, accountId, fixture, request, headingRef }: {
  sessionId: string;
  accountId: string;
  fixture: boolean;
  request: GateRequest;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const [record, setRecord] = useState<SessionRecord | null>(null);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsStatus>(unavailableAnalytics);
  const [disposition, setDisposition] = useState<ReachingDisposition>(unknownDisposition);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [interrupted, setInterrupted] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    request('/sessions/' + sessionId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      const parsed = parseSession(result);
      const marker = stored('rafiq-session-interrupted-' + sessionId);
      const isInterrupted = parsed.state !== 'ended' && marker !== null;
      setInterrupted(isInterrupted);
      if (marker !== null && !isInterrupted) {
        try { sessionStorage.removeItem('rafiq-session-interrupted-' + sessionId); } catch { /* nothing to clear */ }
      }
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
    if (load !== 'ready' || interrupted) return;
    const controller = new AbortController();
    void Promise.allSettled([
      request('/sessions/' + sessionId + '/sync', controller.signal),
      request('/sessions/' + sessionId + '/analytics', controller.signal),
      request('/qualification/reaching', controller.signal),
    ]).then(([syncResult, analyticsResult, dispositionResult]) => {
      if (controller.signal.aborted) return;
      if (syncResult.status === 'fulfilled') {
        try { setSync(parseSyncState(syncResult.value)); } catch { setSync(null); }
      }
      if (analyticsResult.status === 'fulfilled') {
        try { setAnalytics(parseAnalyticsStatus(analyticsResult.value)); } catch {
          setAnalytics({ state: 'unavailable', reason: 'The analytics response failed validation.', result: null });
        }
      }
      if (dispositionResult.status === 'fulfilled') {
        try { setDisposition(parseReachingDisposition(dispositionResult.value)); } catch { /* keep Pending */ }
      }
    });
    return () => controller.abort();
    // All reads are scoped to the same authorized session and explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, sessionId, attempt, interrupted]);

  // D05 status polling: 2 s, doubling to a 15 s cap with jitter, only while processing
  // is still possible and the view is visible. Terminal and denied views stop polling.
  useEffect(() => {
    if (load !== 'ready' || interrupted || !record) return;
    if (record.analyticsState !== 'pending' && analytics.state !== 'pending') return;
    let active = true;
    let timer = 0;
    let delay = 2000;
    const poll = async () => {
      if (!active || document.hidden) return;
      const controller = new AbortController();
      try {
        const result = await request('/sessions/' + sessionId + '/analytics', controller.signal);
        if (!active) return;
        try {
          const next = parseAnalyticsStatus(result);
          setAnalytics(next);
          if (next.state !== 'pending') return;
        } catch { /* keep the last validated status */ }
      } catch { /* keep polling until a terminal state or a retry */ }
      if (!active) return;
      delay = Math.min(15000, delay * 2);
      timer = window.setTimeout(() => void poll(), Math.round(delay * (0.85 + Math.random() * 0.3)));
    };
    const onVisible = () => {
      if (document.hidden || !active) return;
      window.clearTimeout(timer);
      void poll();
    };
    timer = window.setTimeout(() => void poll(), 2000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // Polling is scoped to one admitted session and stops on terminal or denied state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, record?.analyticsState, sessionId, attempt, interrupted]);

  const elapsed = record?.endedAt && record.startedAt
    ? Math.max(0, Date.parse(record.endedAt) - Date.parse(record.startedAt)) : 0;
  const clipChoice = stored('rafiq-session-recording-' + sessionId);
  const durable = sync?.durableItemIds.length ?? 0;

  if (load === 'ready' && record && interrupted) {
    if (!fixture) return <>
      <h1 ref={headingRef} tabIndex={-1}>Session recovery</h1>
      <p role="status">Private recovery is unavailable in this environment. The camera is off.</p>
      <Link href={privatePath('sessions')}>Return to Sessions</Link>
    </>;
    return <InterruptedRecovery record={record} accountId={accountId} request={request}
      headingRef={headingRef}
      onRecovered={() => { setInterrupted(false); setAttempt((value) => value + 1); }} />;
  }

  return <div className="session-summary">
    <h1 ref={headingRef} tabIndex={-1}>Session ended</h1>
    {load === 'loading' && <p role="status">Loading session summary…</p>}
    {load === 'failed' && <div className="profile-actions">
      <p role="alert">This session summary is unavailable.</p>
      <button className="entry-action entry-secondary" type="button"
        onClick={() => { setLoad('loading'); setAttempt((value) => value + 1); }}>Retry</button>
    </div>}
    {load === 'ready' && record && <>
      <p className="entry-notice">Synthetic session record. Local fixtures and queued records are not validated analytics or detection evidence.</p>
      {record.finalizationKind === 'interrupted' && <p role="status" data-state="pending">
        This session was finalized as interrupted at its last durable observation. The camera was off during recovery.
      </p>}
      <dl className="summary-grid">
        <dt>Started</dt><dd>{displayTime(record.startedAt)}</dd>
        <dt>Ended</dt><dd>{displayTime(record.endedAt)}</dd>
        <dt>Time zone</dt><dd>{Intl.DateTimeFormat().resolvedOptions().timeZone}</dd>
        <dt>Elapsed</dt><dd>{Math.round(elapsed / 1000)} seconds</dd>
        <dt>Last durable observation</dt><dd>{record.lastDurableObservationMs === null
          ? 'Not available' : `${Math.round(record.lastDurableObservationMs / 1000)} seconds into the session`}</dd>
      </dl>
      <section aria-labelledby="session-records-heading">
        <h2 id="session-records-heading">Session records</h2>
        <ul className="readiness-list">
          <li data-ready={durable > 0}>
            <strong>Session records</strong>
            <span data-state={durable > 0 ? 'ready' : 'pending'}>{durable > 0
              ? `${durable} required record${durable === 1 ? '' : 's'} committed with durable receipts.`
              : sync === null ? 'Record status could not be confirmed.' : 'No durable receipts are available yet.'}</span>
          </li>
          <li data-ready={analytics.state === 'ready'}>
            <strong>Analytics</strong>
            <span data-state={analytics.state}>{analyticsLabel(analytics.state)}. {analytics.reason ?? ''}</span>
          </li>
          <li data-ready={true}><strong>Camera</strong><span>Stopped before finalization.</span></li>
          <li data-ready={false}>
            <strong>Clip uploads (optional)</strong>
            <span data-state={clipChoice === 'saved' ? 'pending' : 'unavailable'}>{clipChoice === 'saved'
              ? 'Saved clip choice is not applied in this synthetic slice.'
              : 'Recording off for this session'}</span>
          </li>
        </ul>
        {analytics.state === 'ready' && analytics.result && <div className="analytics-result">
          <p>Provenance: {analytics.result.provenance.inputRevision} ·
            {analytics.result.provenance.methodVersion} ·
            {analytics.result.provenance.analysisVersion}. Independent rerun verified with
            absolute error {analytics.result.provenance.validation.maxAbsoluteError}.</p>
          <table>
            <caption>Validated metrics</caption>
            <thead><tr><th scope="col">Metric</th><th scope="col">Value</th><th scope="col">Unit</th></tr></thead>
            <tbody>{analytics.result.metrics.map((metric) => <tr key={metric.code}>
              <td>{metric.code}</td><td>{metric.value}</td><td>{metric.unit}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
      <section aria-labelledby="reaching-heading">
        <h2 id="reaching-heading">Reaching disposition</h2>
        <p data-state={disposition.state}>{dispositionLabel(disposition.state)} — {disposition.summary}</p>
        <p>Criteria {disposition.criteriaVersion}. Fixture records cannot satisfy approval or held-out evidence gates.</p>
        <ul className="readiness-list">
          {disposition.gates.map((gate) => <li key={gate.id} data-ready={gate.status === 'passed'}>
            <strong>{gate.label}</strong>
            <span>{dispositionLabel(gate.status)}{gate.evidenceRef ? ` · ${gate.evidenceRef}` : ''}</span>
          </li>)}
        </ul>
      </section>
    </>}
    <div className="session-actions">
      <Link href={privatePath('sessions')} prefetch={false}>Back to Sessions</Link>
    </div>
  </div>;
}
