import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { parseAnalyticsStatus, type ValidatedAnalytics } from './evaluation';
import { listenForPrivateAccess } from './private-access';
import { canRetryRead, GateProblem, parseSession, retryAfterTime, sessionHref, type GateRequest, type SessionRecord } from './session-contract';

type DashboardStatus = {
  state: 'empty' | 'pending' | 'ready' | 'unavailable';
  latestReady: SessionRecord | null;
  newestPending: SessionRecord | null;
};

type Review = { session: SessionRecord; analytics: ValidatedAnalytics };
const pollMs = 5_000;

function parseDashboard(value: Record<string, unknown>): DashboardStatus {
  const latestReady = value.latestReady === null ? null : parseSession(value.latestReady);
  const newestPending = value.newestPending === null ? null : parseSession(value.newestPending);
  const state = value.state;
  if ((state !== 'ready' && state !== 'pending' && state !== 'empty' && state !== 'unavailable')
    || (state === 'ready') !== Boolean(latestReady)
    || (state === 'pending' && !newestPending)
    || (newestPending && state !== 'ready' && state !== 'pending')
    || (latestReady && (latestReady.state !== 'ended' || latestReady.analyticsState !== 'ready'))
    || (newestPending && newestPending.analyticsState !== 'pending')
    || (latestReady && newestPending && latestReady.sessionId === newestPending.sessionId)) {
    throw new GateProblem('invalid_dashboard', undefined, 422);
  }
  return { state, latestReady, newestPending };
}

async function readReview(request: GateRequest, session: SessionRecord, signal: AbortSignal): Promise<Review | null> {
  let response;
  try {
    response = await request('/sessions/' + encodeURIComponent(session.sessionId) + '/analytics', signal);
  } catch (error) {
    if (error instanceof GateProblem && error.status === 404) return null;
    throw error;
  }
  let analytics;
  try {
    analytics = parseAnalyticsStatus(response);
  } catch {
    return null;
  }
  const result = analytics.result;
  if (analytics.state !== 'ready' || !result || result.sessionId !== session.sessionId
    || result.versions.catalog !== session.versions.catalog || result.versions.model !== session.versions.model
    || result.versions.policy !== session.versions.policy) return null;
  return { session, analytics: result };
}

function sessionTime(value: string) {
  return new Date(value).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    second: '2-digit', timeZoneName: 'short',
  });
}

function ratioLabel(value: number) {
  return `${(100 * value).toLocaleString(undefined, { maximumFractionDigits: 3 })}% (${value} ratio)`;
}

function DashboardMetrics({ analytics }: { analytics: ValidatedAnalytics }) {
  function value(unit: string, ...codes: string[]) {
    return analytics.metrics.find((metric) => metric.unit === unit && codes.includes(metric.code))?.value;
  }
  const monitored = value('ms', 'monitoredMs', 'monitoredTime');
  const usable = value('ms', 'usableMs');
  const coverage = value('ratio', 'coverage', 'observationCoverage');
  const incidents = value('count', 'incidents', 'incidentCount');
  const rate = value('incidents/hour', 'incidentsPerHour', 'incidentsPerMonitoredHour');
  const behaviorTime = value('ms', 'behaviorDurationMs', 'detectedBehaviorTime');
  const behaviorShare = value('ratio', 'behaviorTimeShare', 'behaviorDurationRatio', 'detectedBehaviorRatio');
  const warnings = value('count', 'warnings', 'warningCount');
  const noCues = coverage === 0 || (analytics.behaviors.length > 0 && analytics.behaviors.every((behavior) =>
    value('ratio', 'coverage.' + behavior) === 0));
  const missing = 'Missing data';
  const unavailableObservation = monitored === 0 ? 'No monitored exposure' : noCues ? 'No usable observations' : missing;
  const exact = (amount: number | undefined, unit: string, unavailable = missing) =>
    amount === undefined ? unavailable : `${amount} ${unit}`;
  const cards = [
    { title: 'Monitored time', value: exact(monitored, 'ms'), detail: monitored === 0 ? 'No monitored exposure' : '' },
    { title: 'Incidents', value: exact(incidents, 'count', unavailableObservation),
      detail: rate === undefined ? `Rate unavailable · ${unavailableObservation}` : `${rate} incidents/hour` },
    { title: 'Time with detected behavior', value: exact(behaviorTime, 'ms', unavailableObservation),
      detail: behaviorShare === undefined ? `Share unavailable · ${unavailableObservation}` : ratioLabel(behaviorShare) },
    { title: 'Observation coverage', value: coverage === undefined ? unavailableObservation : ratioLabel(coverage),
      detail: [`${exact(usable, 'usable ms')} / ${exact(monitored, 'monitored ms')}`,
        coverage === 0 ? 'No usable observations' : '', coverage !== undefined && coverage < 0.9 ? 'Low coverage' : '']
        .filter(Boolean).join(' · ') },
    { title: 'Warnings', value: exact(warnings, 'count') },
  ];

  return <section aria-label="Full-session metrics" className="session-kpis">
    {cards.map((card) => <article key={card.title}>
      <h3>{card.title}</h3>
      <strong>{card.value}</strong>
      {card.detail && <small>{card.detail}</small>}
    </article>)}
  </section>;
}

export function DashboardReview({ accountId, active, request }: {
  accountId: string;
  active: boolean;
  request: GateRequest;
}) {
  const requestView = useEffectEvent(request);
  const [attempt, setAttempt] = useState<{ open?: string }>({});
  const [status, setStatus] = useState<DashboardStatus>();
  const [review, setReview] = useState<Review | null>(null);
  const [failed, setFailed] = useState(false);
  const [opened, setOpened] = useState('');
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const current = useRef<Review | null>(null);
  const pendingRequest = useRef<AbortController>(null);

  useLayoutEffect(() => {
    if (opened) reviewHeading.current?.focus();
  }, [opened]);

  useEffect(() => listenForPrivateAccess((change) => {
    if (change.type !== 'sessionDeleted' || change.accountId !== accountId) return;
    pendingRequest.current?.abort();
    if (current.current?.session.sessionId === change.resourceId) {
      current.current = null;
      setReview(null);
    }
    setStatus((previous) => previous?.latestReady?.sessionId === change.resourceId
      || previous?.newestPending?.sessionId === change.resourceId ? undefined : previous);
    setAttempt({});
  }), [accountId]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    pendingRequest.current = controller;
    const { signal } = controller;
    let timer: number;
    let retryAt = 0;

    async function refresh(open?: string) {
      let next: Review | null = current.current;
      try {
        const snapshot = parseDashboard(await requestView('/dashboard', signal, undefined, undefined, {
          onRetryAfter: (value) => { retryAt = retryAfterTime(value); },
        }));
        // A newer result changes the status row. The displayed session is
        // reauthorized independently, including when it leaves both references.
        const prior = next?.session;
        const chosen = open && open === snapshot.latestReady?.sessionId ? snapshot.latestReady : null;
        if (prior) next = await readReview(requestView, prior, signal);
        if (chosen || (!next && snapshot.latestReady?.sessionId !== prior?.sessionId)) {
          const candidate = chosen ?? snapshot.latestReady;
          if (candidate && candidate.sessionId !== next?.session.sessionId) {
            const replacement = await readReview(requestView, candidate, signal);
            if (replacement) next = replacement;
          }
        }
        if (signal.aborted) return;
        current.current = next;
        setReview(next);
        setStatus(snapshot);
        setFailed((snapshot.state === 'ready' && !next) || Boolean(open && next?.session.sessionId !== open));
        if (open && next?.session.sessionId === open) setOpened(open);
      } catch (error) {
        if (signal.aborted) return;
        if (!canRetryRead(error)) next = null;
        current.current = next;
        setReview(next);
        setFailed(true);
      } finally {
        if (!signal.aborted) timer = window.setTimeout(() => void refresh(),
          Math.min(2_147_483_647, Math.max(pollMs, retryAt - Date.now())));
      }
    }

    void refresh(attempt.open);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, attempt]);

  const pending = status?.newestPending;
  const latest = status?.latestReady;
  const newerReady = review && latest && (Date.parse(latest.startedAt) > Date.parse(review.session.startedAt)
    || (Date.parse(latest.startedAt) === Date.parse(review.session.startedAt)
      && latest.sessionId > review.session.sessionId)) ? latest : null;
  const updates = [newerReady, pending].filter((session): session is SessionRecord => session != null);
  return <div className="dashboard-review">
    {failed && <p role="status">Couldn’t refresh session analytics.{' '}
      <button type="button" className="entry-action entry-secondary" onClick={() => setAttempt({})}>Retry Dashboard</button>
    </p>}
    {!status && !failed && <p role="status">Loading dashboard…</p>}
    {status?.state === 'empty' && <p>No sessions yet.</p>}
    {status?.state === 'unavailable' && !review && <p role="status">Session analytics are unavailable.{' '}
      <Link href={privatePath('sessions')} prefetch={false}>View sessions</Link>
    </p>}
    {review && <section aria-labelledby="dashboard-review-heading">
      <h2 id="dashboard-review-heading" ref={reviewHeading} tabIndex={-1}>Ready session review</h2>
      <p><time dateTime={review.session.startedAt}>{sessionTime(review.session.startedAt)}</time>
        {' – '}{review.session.endedAt && <time dateTime={review.session.endedAt}>{sessionTime(review.session.endedAt)}</time>}</p>
      <p>Full session · Ready · Catalog {review.session.versions.catalog} · Model {review.session.versions.model}
        {' · '}Policy {review.session.versions.policy}</p>
      <DashboardMetrics analytics={review.analytics} />
      <p><Link href={sessionHref('detail', review.session.sessionId)} prefetch={false}>Open session detail</Link></p>
    </section>}
    {updates.map((session) => <section key={session.sessionId} className="dashboard-session-update"
      aria-label={review ? 'Newer session status' : 'Session status'}>
      <p><time dateTime={session.startedAt}>{sessionTime(session.startedAt)}</time></p>
      <p role="status">{session.analyticsState === 'ready' ? 'Newer session analytics are ready.'
        : session.state === 'syncing' ? 'Syncing session records' : 'Processing analytics'}</p>
      <Link href={sessionHref('summary', session.sessionId)} prefetch={false}>View session status</Link>
      {session.analyticsState === 'ready' && <button type="button" className="entry-action entry-secondary"
        onClick={() => {
          pendingRequest.current?.abort();
          setAttempt({ open: session.sessionId });
        }}>Open newer session</button>}
    </section>)}
  </div>;
}
