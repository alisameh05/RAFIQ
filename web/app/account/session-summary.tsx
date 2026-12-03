'use client';

import Link from 'next/link';
import { useEffect, useState, type RefObject } from 'react';
import { privatePath } from '../account-entry/return';
import {
  analyticsLabel, dispositionLabel, parseAnalyticsStatus, parseReachingDisposition,
  type AnalyticsStatus, type ReachingDisposition,
} from './evaluation';
import {
  GateRequest, parseSession, parseSyncState, type SessionRecord, type SyncState,
} from './session-contract';
import { queuedClips, type QueuedClip } from './clip-private-store';

function displayTime(value: string | null) {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Not recorded' : date.toLocaleString();
}

const unavailableAnalytics: AnalyticsStatus = {
  state: 'unavailable', reason: 'Analytics could not be checked.', result: null,
};
function clipUploadSummary(clips: QueuedClip[], clipChoice: string | null) {
  if (clips.length === 0) {
    return clipChoice === 'saved'
      ? 'No clips match the recording settings or no clip was created.'
      : 'Recording off for this session';
  }
  const counts = {
    published: clips.filter((clip) => clip.state === 'published').length,
    queued: clips.filter((clip) => clip.state === 'queued' || clip.state === 'uploading' || clip.state === 'retryable').length,
    unavailable: clips.filter((clip) => clip.state === 'unavailable').length,
    truncated: clips.filter((clip) => clip.state === 'truncated').length,
  };
  const parts: string[] = [];
  if (counts.published) parts.push(`${counts.published} available`);
  if (counts.queued) parts.push(`${counts.queued} queued or retryable`);
  if (counts.unavailable) parts.push(`${counts.unavailable} unavailable`);
  if (counts.truncated) parts.push(`${counts.truncated} truncated`);
  return parts.join(' · ');
}

const unknownDisposition: ReachingDisposition = {
  state: 'pending', enabled: false, criteriaVersion: 'reaching-criteria-1',
  summary: 'Reaching is Pending until approved evidence passes every gate.',
  gates: [],
};

export function SessionSummary({ sessionId, accountId, request, headingRef }: {
  sessionId: string;
  accountId: string;
  request: GateRequest;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const [record, setRecord] = useState<SessionRecord | null>(null);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsStatus>(unavailableAnalytics);
  const [disposition, setDisposition] = useState<ReachingDisposition>(unknownDisposition);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [clips, setClips] = useState<QueuedClip[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    request('/sessions/' + sessionId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setRecord(parseSession(result));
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
    let active = true;
    void queuedClips(accountId, sessionId).then((value) => {
      if (active) setClips(value);
    }, () => { if (active) setClips([]); });
    return () => { active = false; };
  }, [accountId, load, record, sessionId]);

  useEffect(() => {
    if (load !== 'ready') return;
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
  }, [load, sessionId, attempt]);

  const elapsed = record?.endedAt && record.startedAt
    ? Math.max(0, Date.parse(record.endedAt) - Date.parse(record.startedAt)) : 0;
  const clipChoice = typeof window === 'undefined' ? null
    : sessionStorage.getItem('rafiq-session-recording-' + sessionId);
  const durable = sync?.durableItemIds.length ?? 0;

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
      <dl className="summary-grid">
        <dt>Started</dt><dd>{displayTime(record.startedAt)}</dd>
        <dt>Ended</dt><dd>{displayTime(record.endedAt)}</dd>
        <dt>Time zone</dt><dd>{Intl.DateTimeFormat().resolvedOptions().timeZone}</dd>
        <dt>Elapsed</dt><dd>{Math.round(elapsed / 1000)} seconds</dd>
      </dl>
      <section aria-labelledby="session-records-heading">
        <h2 id="session-records-heading">Session records</h2>
        <ul className="readiness-list">
          <li data-ready={durable > 0}>
            <strong>Session records</strong>
            <span data-state={durable > 0 ? 'ready' : 'pending'}>{durable > 0
              ? `${durable} required record${durable === 1 ? '' : 's'} committed with durable receipts.`
              : 'No durable receipts are available for this session.'}</span>
          </li>
          <li data-ready={false}>
            <strong>Analytics</strong>
            <span data-state={analytics.state}>{analyticsLabel(analytics.state)}. {analytics.reason ?? ''}</span>
          </li>
          <li data-ready={true}><strong>Camera</strong><span>Stopped before finalization.</span></li>
          <li data-ready={clips.some((clip) => clip.state === 'published')}><strong>Clip uploads</strong>
            <span>{clipUploadSummary(clips, clipChoice)}</span></li>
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
