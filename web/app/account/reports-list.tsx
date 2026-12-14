'use client';

import Link from 'next/link';
import { CompactArcLoader } from '../pen';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import type { ReportJobState, ReportPage, ReportSummary } from './report-contract';
import type { GateRequest } from './session-contract';

const STATUS_LABELS: Record<ReportJobState, { label: string; cue: string; state: string }> = {
  queued: { label: 'Queued', cue: '○ ', state: 'pending' },
  processing: { label: 'Processing', cue: '◌ ', state: 'pending' },
  revisionRequired: { label: 'Needs revision', cue: '! ', state: 'pending' },
  blocked: { label: 'Publication blocked', cue: '— ', state: 'unavailable' },
  failed: { label: 'Generation failed', cue: '! ', state: 'unavailable' },
  ready: { label: 'Ready to review', cue: '✓ ', state: 'ready' },
  expired: { label: 'Expired', cue: '— ', state: 'unavailable' },
  withdrawn: { label: 'Withdrawn', cue: '— ', state: 'unavailable' },
};

function formatUtc(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }) + ' UTC';
}

function statusFor(item: ReportSummary) {
  if (item.job.state === 'ready' && !item.reportId) {
    return { label: 'Report unavailable', cue: '— ', state: 'unavailable' };
  }
  return STATUS_LABELS[item.job.state] ?? { label: 'Status unavailable', cue: '— ', state: 'unavailable' };
}

function guidanceFor(item: ReportSummary) {
  const state = item.job.state;
  if (state === 'revisionRequired') return 'Ask your external agent to correct and resubmit the draft.';
  if (state === 'queued' || state === 'processing') return 'Check status again in Reports or your external client.';
  if (state === 'failed') return 'If eligible sources are available, ask your external agent for a new report.';
  if (state === 'expired' || state === 'withdrawn') return 'Ask your external agent for a new report using available sources.';
  if (state === 'blocked') {
    if (item.job.reasonCode === 'revoked') return 'Authoring access ended. Start a new authorization from your client.';
    if (item.job.reasonCode === 'sourceUnavailable') return 'Ask your external agent for a new report using available sources.';
    return 'Check report status again before requesting a new report.';
  }
  return '';
}

export function ReportsList({
  active,
  generation,
  request,
}: {
  active: boolean;
  generation: number;
  request: GateRequest;
}) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [items, setItems] = useState<ReportSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const previousPage = useRef<{ generation: number; items: ReportSummary[] } | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    listAbortRef.current?.abort();
  }, []);

  const loadFirstPage = useEffectEvent(async (signal: AbortSignal) => {
    listAbortRef.current?.abort();
    setStatus('loading');
    setPageError('');
    setAnnouncement('');
    try {
      const page = (await request('/reports?limit=25', signal)) as ReportPage;
      if (!signal.aborted) {
        const nextItems = Array.isArray(page.items) ? page.items : [];
        const previous = previousPage.current;
        if (previous?.generation === generation) {
          const prior = new Map(previous.items.map(item => [item.job.jobId, statusFor(item).label]));
          const changed = nextItems.filter(item => prior.get(item.job.jobId) !== statusFor(item).label);
          if (changed.length === 1) {
            const item = changed[0];
            const kind = item.kind === 'personalTrend' ? 'Personal trend report' : 'Session report';
            setAnnouncement(`${kind}. ${statusFor(item).label}.`);
          } else if (changed.length || previous.items.length !== nextItems.length) {
            setAnnouncement('Report history updated.');
          }
        }
        previousPage.current = { generation, items: nextItems };
        setItems(nextItems);
        setNextCursor(page.nextCursor ?? null);
        setStatus('ready');
      }
    } catch {
      if (!signal.aborted) setStatus('failed');
    }
  });

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void loadFirstPage(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, generation, refreshTick]);

  useEffect(() => {
    if (!active) return;
    function onFocus() {
      setRefreshTick((v) => v + 1);
    }
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [active]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setPageError('');
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    try {
      const page = (await request(`/reports?limit=25&cursor=${encodeURIComponent(nextCursor)}`, controller.signal)) as ReportPage;
      if (controller.signal.aborted) return;
      setItems((prev) => [...prev, ...(Array.isArray(page.items) ? page.items : [])]);
      setNextCursor(page.nextCursor ?? null);
    } catch {
      if (!controller.signal.aborted) {
        setPageError('Couldn’t load more reports.');
      }
    } finally {
      setLoadingMore(false);
    }
  }

  if (!active) return <p role="status">Loading reports…</p>;

  const helpBody = (
    <div className="mcp-report-help">
      <p>
        Connect a compatible external agent in Connections and authorize <strong>Author reports</strong>. In that agent,
        ask for a session or personal trend report. RAFIQ checks the submitted findings against approved evidence. Return
        here and select <strong>Review report</strong> when it’s ready.
      </p>
      <p>To correct a draft or request a new version, ask the agent in the external client.</p>
      <p>
        <Link href={privatePath('connections')} prefetch={false}>Open Connections</Link>
      </p>
    </div>
  );

  return (
    <div className="mcp-reports-shell">
      <p role="status" className="sr-only">{announcement}</p>
      {status === 'loading' ? (
        <p role="status"><span aria-hidden><CompactArcLoader /></span> Loading reports…</p>
      ) : status === 'failed' ? (
        <p role="alert">Couldn’t load reports. Status unavailable. Retry to check again.</p>
      ) : (
        <>
          {items.length > 0 && (
            <details className="connections-disclosure">
              <summary>How reports work</summary>
              {helpBody}
            </details>
          )}

          {items.length === 0 ? (
            <section className="connections-card" aria-labelledby="report-empty-heading">
              <h2 id="report-empty-heading">No reports available</h2>
              {helpBody}
            </section>
          ) : (
            <>
              <h2 id="report-list-heading">Report history</h2>
              <ol className="connections-list">
                {items.map((item) => {
                  const kindLabel = item.kind === 'personalTrend' ? 'Personal trend report' : 'Session report';
                  const statusInfo = statusFor(item);
                  const guidance = guidanceFor(item);
                  const createdText = formatUtc(item.createdAt);
                  return (
                    <li key={item.job.jobId} className="connections-card" data-job={item.job.jobId}>
                      <h3>{kindLabel}</h3>
                      <dl className="connections-rows">
                        <div>
                          <dt>Created</dt>
                          <dd><time dateTime={item.createdAt}>{createdText}</time></dd>
                        </div>
                        <div>
                          <dt>Status</dt>
                          <dd data-state={statusInfo.state} data-job-state={item.job.state}>
                            <span aria-hidden="true">{statusInfo.cue}</span>
                            {statusInfo.label}
                          </dd>
                        </div>
                      </dl>
                      {guidance && (
                        <p className="connections-note">
                          {guidance}{' '}
                          {item.job.state === 'blocked' && item.job.reasonCode === 'revoked' && (
                            <Link href={privatePath('connections')} prefetch={false}>Open Connections</Link>
                          )}
                        </p>
                      )}
                      <div className="connections-actions">
                        {item.job.state === 'ready' && item.reportId && (
                          <Link
                            className="entry-action entry-secondary"
                            href={`${privatePath('report')}?id=${encodeURIComponent(item.reportId)}`}
                            prefetch={false}
                            aria-label={`Review report · ${kindLabel} · ${createdText}`}
                          >
                            Review report
                          </Link>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>

              {pageError && <p role="alert" className="entry-error">{pageError}</p>}
            </>
          )}
        </>
      )}

      <div className="profile-actions">
        {status === 'ready' && items.length > 0 && nextCursor && (
          <button
            type="button"
            className="entry-action entry-secondary"
            aria-disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? <><span aria-hidden><CompactArcLoader /></span> Loading…</> : 'Load more reports'}
          </button>
        )}
        <button
          key="refresh-reports"
          type="button"
          className="entry-action entry-secondary"
          aria-disabled={status === 'loading'}
          onClick={() => {
            if (status !== 'loading') setRefreshTick((value) => value + 1);
          }}
        >
          {status === 'failed' ? 'Retry' : 'Refresh reports'}
        </button>
      </div>
    </div>
  );
}
