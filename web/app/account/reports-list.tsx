'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, CompactArcLoader, ShimmerButton, Skeleton, SpotlightCard, StaggerList } from '../pen';
import { formatReportUtc, reportKindLabel, type ReportPage, type ReportSummary } from './report-contract';
import { ReportIcon, type ReportIconName } from './report-icons';
import type { GateRequest } from './session-contract';
import './reports.css';

type Tone = 'ready' | 'progress' | 'attention' | 'inactive';
type StatusCueSpec = { label: string; tone: Tone; icon: ReportIconName | 'arc' };

const STATUS: Record<string, StatusCueSpec> = {
  queued: { label: 'Queued', tone: 'inactive', icon: 'clock' },
  processing: { label: 'Processing', tone: 'progress', icon: 'arc' },
  revisionRequired: { label: 'Needs revision', tone: 'attention', icon: 'pencil' },
  blocked: { label: 'Publication blocked', tone: 'attention', icon: 'slash' },
  failed: { label: 'Generation failed', tone: 'attention', icon: 'alert' },
  ready: { label: 'Ready to review', tone: 'ready', icon: 'check' },
  expired: { label: 'Expired', tone: 'inactive', icon: 'clock' },
  withdrawn: { label: 'Withdrawn', tone: 'inactive', icon: 'minus' },
  unavailable: { label: 'Report unavailable', tone: 'inactive', icon: 'alert' },
};
// A state this client does not know must not crash the list or imply an action.
const UNKNOWN_STATUS: StatusCueSpec = { label: 'Status unavailable', tone: 'inactive', icon: 'alert' };
const statusFor = (state: string) => STATUS[state] ?? UNKNOWN_STATUS;
const displayedState = (item: ReportSummary) => item.job.state === 'ready' && !item.reportId
  ? 'unavailable' : item.job.state;

/** D17 stores the row whose Review report link opened D18, so Back to reports can restore it. */
export const REPORT_RETURN_KEY = 'rafiq:report-return';
type ReportReturn = { jobId: string; scrollY: number; returning?: boolean };

/** Called by D18's Back to reports: only that return restores the originating row. */
export function markReportReturn() {
  try {
    const raw = sessionStorage.getItem(REPORT_RETURN_KEY);
    if (raw) sessionStorage.setItem(REPORT_RETURN_KEY, JSON.stringify({ ...JSON.parse(raw), returning: true }));
  } catch {
    // Without storage, focus starts at the page heading.
  }
}

function guidanceFor(item: ReportSummary): { text: string; connections: boolean } | null {
  switch (item.job.state) {
    case 'revisionRequired':
      return { text: 'Ask your external agent to correct and resubmit the draft.', connections: false };
    case 'queued':
    case 'processing':
      return { text: 'Check status again in Reports or your external client.', connections: false };
    case 'failed':
      return { text: 'If eligible sources are available, ask your external agent for a new report.', connections: false };
    case 'blocked':
      if (item.job.reasonCode === 'revoked') {
        return { text: 'Authoring access ended. Authorize the agent again in Connections. Start the request from your client.', connections: true };
      }
      if (item.job.reasonCode === 'sourceUnavailable') {
        return { text: 'Ask your external agent for a new report using available sources.', connections: false };
      }
      return { text: 'Check report status again before requesting a new report.', connections: false };
    case 'expired':
    case 'withdrawn':
      return { text: 'Ask your external agent for a new report using eligible sources.', connections: false };
    default:
      return null;
  }
}

function rowName(item: ReportSummary) {
  const created = formatReportUtc(item.createdAt);
  return `${reportKindLabel(item.kind)} · ${created.date} ${created.time}`.trim();
}

/** One polite announcement for meaningful changes between two reads of the first page. */
function describeChanges(previous: ReportSummary[], next: ReportSummary[], removed: boolean): string {
  const before = new Map(previous.map(item => [item.job.jobId, displayedState(item)]));
  const changes = next
    .filter(item => before.has(item.job.jobId) && before.get(item.job.jobId) !== displayedState(item))
    .map(item => `${rowName(item)}: ${statusFor(displayedState(item)).label}.`);
  if (removed) changes.push('A report is no longer available.');
  return changes.join(' ');
}

function ConnectionsAction() {
  return <Link className="report-pill" href={privatePath('connections')} prefetch={false}>
    Open Connections <ReportIcon name="arrowRight" />
  </Link>;
}

/** External MCP authoring explanation shared by first use and the help disclosure. */
function AuthoringHelp({ heading }: { heading?: ReactNode }) {
  return <SpotlightCard className="reports-authoring">
    {heading}
    <p className="reports-authoring-lead">
      Connect a compatible external agent in Connections and authorize <strong>Author reports</strong>.
    </p>
    <p>
      Ask that agent for a session or personal trend report. RAFIQ checks its findings against approved evidence.
      When the report is ready, return here and select <strong>Review report</strong>.
    </p>
    <p>For corrections or a new version, ask the agent in your external client.</p>
    <ConnectionsAction />
  </SpotlightCard>;
}

function ColumnHeadings() {
  return <div className="reports-columns" aria-hidden="true">
    <span>Report</span><span>Source scope</span><span>Created</span><span>Status</span><span>Action</span>
  </div>;
}

function StatusCue({ state }: { state: string }) {
  const status = statusFor(state);
  return <dd className="report-status" data-tone={status.tone}>
    {status.icon === 'arc'
      ? <span className="report-status-arc" aria-hidden="true"><CompactArcLoader label="Report in progress" /></span>
      : <ReportIcon name={status.icon} />}
    {status.label}
  </dd>;
}

function ReportRow({ item, onReview }: { item: ReportSummary; onReview: (jobId: string) => void }) {
  const created = formatReportUtc(item.createdAt);
  const guidance = guidanceFor(item);
  // Ended reports keep only their lifecycle status (Pen AYceb).
  const ended = item.job.state === 'expired' || item.job.state === 'withdrawn';
  return <article className="report-row" data-job={item.job.jobId} data-state={item.job.state}>
    <h3 className="report-name">{ended ? 'Report' : reportKindLabel(item.kind)}</h3>
    <dl className="report-facts">
      <div className="report-scope" data-empty="true">
        <dt className="report-sr">Source scope</dt>
        <dd><span aria-hidden="true">—</span><span className="report-sr">Shown in the report</span></dd>
      </div>
      <div className="report-created">
        <dt className="report-sr">Created</dt>
        {ended ? <dd><span aria-hidden="true">—</span><span className="report-sr">Not shown</span></dd> : <dd>
          <time dateTime={item.createdAt}>{created.date}</time>
          {created.time && <span className="report-sub">{created.time}</span>}
        </dd>}
      </div>
      <div className="report-state">
        <dt className="report-sr">Status</dt>
        <StatusCue state={displayedState(item)} />
      </div>
    </dl>
    <div className="report-action">
      {item.reportId && item.job.state === 'ready' && <Link className="report-open" prefetch={false}
        href={`${privatePath('report')}?id=${encodeURIComponent(item.reportId)}`}
        aria-label={`Review report · ${rowName(item)}`}
        onClick={() => onReview(item.job.jobId)}>
        Review report <ReportIcon name="arrowRight" />
      </Link>}
    </div>
    {guidance && <div className="report-guidance">
      <p>{guidance.text}</p>
      {guidance.connections && <ConnectionsAction />}
    </div>}
  </article>;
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
  const [pageError, setPageError] = useState(false);
  const [removedNotice, setRemovedNotice] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const itemsRef = useRef<ReportSummary[]>([]);
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    listAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const loadFirstPage = useEffectEvent(async (signal: AbortSignal) => {
    listAbortRef.current?.abort();
    const previous = itemsRef.current;
    // A refresh keeps the current rows visible; only the first read shows placeholders.
    if (status !== 'ready') setStatus('loading');
    setPageError(false);
    try {
      const page = (await request('/reports?limit=25', signal)) as ReportPage;
      if (signal.aborted) return;
      const next = Array.isArray(page.items) ? page.items : [];
      // Rows are newest first. A previously visible row inside the refreshed range that is
      // now missing lost eligibility (revocation, deletion or ownership change).
      const ids = new Set(next.map(item => item.job.jobId));
      const oldest = next.length ? Date.parse(next[next.length - 1].createdAt) : NaN;
      const removed = previous.some(item => !ids.has(item.job.jobId)
        && (page.nextCursor === null || Date.parse(item.createdAt) >= oldest));
      setRemovedNotice(removed);
      setAnnouncement(describeChanges(previous, next, removed));
      setItems(next);
      setNextCursor(page.nextCursor ?? null);
      setStatus('ready');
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

  // Back to reports restores the originating row and scroll position. When that row is gone,
  // focus moves to the nearest remaining review action, then to the page heading.
  useEffect(() => {
    if (status !== 'ready') return;
    let stored: ReportReturn | null = null;
    try {
      const raw = sessionStorage.getItem(REPORT_RETURN_KEY);
      sessionStorage.removeItem(REPORT_RETURN_KEY);
      stored = raw ? JSON.parse(raw) as ReportReturn : null;
    } catch {
      return;
    }
    if (!stored?.jobId || !stored.returning) return;
    const rows = Array.from(shellRef.current?.querySelectorAll<HTMLElement>('[data-job]') ?? []);
    const index = rows.findIndex(element => element.dataset.job === stored.jobId);
    const nearest = index >= 0 ? rows[index].querySelector<HTMLAnchorElement>('.report-open')
      : rows.map(row => row.querySelector<HTMLAnchorElement>('.report-open')).find(Boolean);
    window.scrollTo({ top: stored.scrollY, behavior: 'instant' });
    if (index >= 0 && nearest) nearest.focus({ preventScroll: true });
    else if (nearest) nearest.focus();
    else document.getElementById('driver-content')?.focus();
  }, [status]);

  function rememberReview(jobId: string) {
    try {
      sessionStorage.setItem(REPORT_RETURN_KEY, JSON.stringify({ jobId, scrollY: window.scrollY } satisfies ReportReturn));
    } catch {
      // Storage can be unavailable; focus then starts at the page heading.
    }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setPageError(false);
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    try {
      const page = (await request(`/reports?limit=25&cursor=${encodeURIComponent(nextCursor)}`, controller.signal)) as ReportPage;
      if (controller.signal.aborted) return;
      setItems((prev) => [...prev, ...(Array.isArray(page.items) ? page.items : [])]);
      setNextCursor(page.nextCursor ?? null);
    } catch {
      if (!controller.signal.aborted) setPageError(true);
    } finally {
      setLoadingMore(false);
    }
  }

  const empty = status === 'ready' && items.length === 0;
  const shell = (content: ReactNode) => <div className="reports-page" ref={shellRef}>
    {!empty && <div className="reports-help">
      <AnimatedDisclosure
        label={<>How reports work <ReportIcon name="chevronDown" /></>}
        expandedLabel={<>How reports work <span className="report-flip"><ReportIcon name="chevronDown" /></span></>}>
        <AuthoringHelp />
      </AnimatedDisclosure>
    </div>}
    <ShimmerButton className="reports-start" href={privatePath('readiness')} prefetch={false}>
      <ReportIcon name="play" /> Start session
    </ShimmerButton>
    <p className="report-sr" role="status" aria-live="polite">{announcement}</p>
    {content}
  </div>;

  if (!active || status === 'loading') {
    return shell(<>
      <p className="reports-message" role="status">Loading reports…</p>
      <ColumnHeadings />
      <div className="reports-placeholders" role="region" aria-label="Report history" aria-busy="true">
        {[0, 1, 2].map(row => <div key={row} className="reports-placeholder" aria-hidden="true">
          <Skeleton /><Skeleton /><Skeleton /><Skeleton />
        </div>)}
      </div>
    </>);
  }

  if (status === 'failed') {
    return shell(<div className="reports-feedback">
      <p className="reports-feedback-title" role="alert">Couldn’t load reports. Status unavailable. Retry to check again.</p>
      <button type="button" className="report-pill" onClick={() => setRefreshTick((v) => v + 1)}>
        <ReportIcon name="retry" /> Retry
      </button>
    </div>);
  }

  const removed = removedNotice && <p className="reports-message">A report is no longer available.</p>;

  if (empty) {
    return shell(<>
      {removed}
      <section className="reports-first-use" aria-labelledby="report-empty-heading">
        <AuthoringHelp heading={<h2 id="report-empty-heading">No reports available</h2>} />
      </section>
    </>);
  }

  return shell(<>
    {removed}
    <h2 id="report-list-heading" className="report-sr">Report history</h2>
    <ColumnHeadings />
    <div className="reports-rows" role="region" aria-labelledby="report-list-heading">
      <StaggerList>
        {items.map(item => <ReportRow key={item.job.jobId} item={item} onReview={rememberReview} />)}
      </StaggerList>
    </div>

    {pageError ? <div className="reports-feedback reports-page-error">
      <p className="reports-feedback-title" role="alert">Couldn’t load more reports</p>
      <button type="button" className="report-pill" onClick={() => void loadMore()}>
        <ReportIcon name="retry" /> Retry
      </button>
    </div> : nextCursor && <div className="reports-pagination">
      <button type="button" className="report-pill" aria-disabled={loadingMore}
        onClick={() => void loadMore()}>
        {loadingMore ? <>
          <span aria-hidden="true"><CompactArcLoader /></span> Loading more reports…
        </> : <>Load more reports <ReportIcon name="chevronDown" /></>}
      </button>
    </div>}
  </>);
}
