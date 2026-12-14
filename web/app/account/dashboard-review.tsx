import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { parseAnalyticsStatus, type ValidatedAnalytics } from './evaluation';
import { SessionMetricCards } from './session-metrics';
import { Banner, CompactArcLoader, FaceScannerLoader, Skeleton, SpotlightCard } from '../pen';
import { DashboardTimeline } from './dashboard-timeline';
import { SessionBehaviorAnalysis } from './session-behavior-analysis';
import './dashboard-review.css';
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
  const result = analytics.state === 'ready' ? analytics.result : analytics.previousResult;
  if (!result || result.sessionId !== session.sessionId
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

function isNewer(session: SessionRecord, than: SessionRecord) {
  const difference = Date.parse(session.startedAt) - Date.parse(than.startedAt);
  return difference > 0 || (difference === 0 && session.sessionId > than.sessionId);
}

export function DashboardReview({ accountId, active, generation, request, onRevalidated }: {
  accountId: string;
  active: boolean;
  generation: number;
  request: GateRequest;
  onRevalidated: () => void;
}) {
  const requestView = useEffectEvent(request);
  const restoreFocus = useEffectEvent(onRevalidated);
  const [attempt, setAttempt] = useState<{ open?: string }>({});
  const [status, setStatus] = useState<DashboardStatus>();
  const [review, setReview] = useState<Review | null>(null);
  const [failed, setFailed] = useState(false);
  const [backingOff, setBackingOff] = useState(false);
  const [opened, setOpened] = useState('');
  const [checkedGeneration, setCheckedGeneration] = useState<number>();
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const current = useRef<Review | null>(null);
  const pendingRequest = useRef<AbortController>(null);
  const retryDeadline = useRef(0);

  useLayoutEffect(() => {
    if (opened) reviewHeading.current?.focus();
  }, [opened]);

  const revalidated = active && checkedGeneration === generation;
  useLayoutEffect(() => {
    if (revalidated) restoreFocus();
  }, [revalidated]);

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
    function schedule(delay: number, open?: string) {
      timer = window.setTimeout(() => void refresh(open),
        Math.min(2_147_483_647, Math.max(delay, retryDeadline.current - Date.now())));
    }

    async function refresh(open?: string) {
      retryDeadline.current = 0;
      let next: Review | null = current.current;
      const prior = next?.session;
      const recordBackoff = (error: unknown) => {
        if (error instanceof GateProblem) retryDeadline.current = Math.max(retryDeadline.current, error.retryAt);
      };
      let reviewReadFailed = false;
      let selectedRevalidated = false;
      try {
        // A newer result changes the status row. The displayed session is
        // reauthorized independently, including when it leaves both references.
        const [discovery, selected] = await Promise.allSettled([
          requestView('/dashboard', signal, undefined, undefined, {
            onRetryAfter: (value) => {
              retryDeadline.current = Math.max(retryDeadline.current, retryAfterTime(value));
            },
          }).then(parseDashboard),
          prior ? readReview(requestView, prior, signal) : Promise.resolve(null),
        ]);
        if (signal.aborted) return;
        const snapshot = discovery.status === 'fulfilled' ? discovery.value : null;
        const selectedDisqualified = Boolean(prior && snapshot
          && (!snapshot.latestReady || isNewer(prior, snapshot.latestReady)));
        if (selected.status === 'fulfilled') {
          next = selected.value;
          selectedRevalidated = next !== null;
        }
        else {
          recordBackoff(selected.reason);
          reviewReadFailed = true;
          if (!canRetryRead(selected.reason) || selectedDisqualified) next = null;
          else if (prior && snapshot?.latestReady?.sessionId !== prior.sessionId) {
            // Discovery can only vouch for its latest reference. Keep a pinned
            // older result during a status outage only if its record still reads.
            try {
              const record = parseSession(await requestView('/sessions/' + encodeURIComponent(prior.sessionId), signal));
              if (record.sessionId !== prior.sessionId || record.state !== 'ended') next = null;
              else selectedRevalidated = true;
            } catch (error) {
              recordBackoff(error);
              next = null;
            }
          }
        }
        if (signal.aborted) return;
        if (!next && prior) {
          current.current = null;
          setReview(null);
        }
        if (discovery.status === 'rejected') throw discovery.reason;
        if (!snapshot) return;
        setStatus(snapshot);
        // The latest eligible reference rules out a newer stale selection even
        // if that selection's independent status service was unavailable.
        if (selectedDisqualified) {
          next = null;
          reviewReadFailed = false;
          current.current = null;
          setReview(null);
        }

        const chosen = open && open === snapshot.latestReady?.sessionId ? snapshot.latestReady : null;
        if (chosen || (!next && snapshot.latestReady?.sessionId !== prior?.sessionId)) {
          const candidate = chosen ?? snapshot.latestReady;
          if (candidate && candidate.sessionId !== next?.session.sessionId) {
            const replacement = await readReview(requestView, candidate, signal);
            if (replacement) {
              next = replacement;
              reviewReadFailed = false;
            }
          }
        }
        if (signal.aborted) return;
        current.current = next;
        setReview(next);
        if (!reviewReadFailed) setCheckedGeneration(generation);
        setFailed(reviewReadFailed || (snapshot.state === 'ready' && !next) || Boolean(open && next?.session.sessionId !== open));
        if (open && next?.session.sessionId === open) setOpened(open);
      } catch (error) {
        if (signal.aborted) return;
        recordBackoff(error);
        if (!canRetryRead(error)) next = null;
        if (!next && prior) setStatus((previous) => previous?.latestReady?.sessionId === prior.sessionId
          ? { ...previous, latestReady: null, state: previous.newestPending ? 'pending' : 'unavailable' } : previous);
        current.current = next;
        setReview(next);
        if (next && selectedRevalidated) setCheckedGeneration(generation);
        setFailed(true);
      } finally {
        if (!signal.aborted) {
          setBackingOff(retryDeadline.current > Date.now());
          schedule(pollMs);
        }
      }
    }

    if (retryDeadline.current > Date.now()) schedule(0, attempt.open);
    else void refresh(attempt.open);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, attempt, generation]);

  const pending = status?.newestPending;
  const latest = status?.latestReady;
  const newerReady = review && latest && isNewer(latest, review.session) ? latest : null;
  const updates = [newerReady, pending].filter((session): session is SessionRecord => session != null);
  return <div className="dashboard-review">
    {failed && <Banner>Couldn’t refresh session analytics.{' '}
      <button type="button" className="entry-action entry-secondary" disabled={backingOff} onClick={() => setAttempt({})}>Retry Dashboard</button>
    </Banner>}
    {(!status || !revalidated) && !failed && <div className="dashboard-loading">
      <FaceScannerLoader label="Loading dashboard…" />
      <Skeleton /><Skeleton /><Skeleton />
    </div>}
    <div hidden={!revalidated}>
      {status?.state === 'empty' && <SpotlightCard><h2>No sessions yet.</h2>
        <p>Start a session while stationary. Your first ready review will appear here.</p></SpotlightCard>}
      {status?.state === 'unavailable' && !review && <Banner>Session analytics are unavailable.{' '}
        <Link href={privatePath('sessions')} prefetch={false}>View sessions</Link>
      </Banner>}
      {review && <section className="review-heading" aria-labelledby="dashboard-review-heading">
        <h2 id="dashboard-review-heading" aria-label="Ready session review" ref={reviewHeading} tabIndex={-1}>
          {new Date(review.session.startedAt).toLocaleDateString('en-GB', { dateStyle: 'long' })}
        </h2>
        <span>Ready for review</span>
        <p><time dateTime={review.session.startedAt}>{sessionTime(review.session.startedAt)}</time>
          {' – '}{review.session.endedAt && <time dateTime={review.session.endedAt}>{sessionTime(review.session.endedAt)}</time>}</p>
        <p>Full session · Ready · Catalog {review.session.versions.catalog} · Model {review.session.versions.model}
          {' · '}Policy {review.session.versions.policy}</p>
      </section>}
      {updates.map((session) => <section key={session.sessionId} className="dashboard-session-update"
        aria-label={review ? 'Newer session status' : 'Session status'}>
        <CompactArcLoader active={session.analyticsState !== 'ready'} label="Session update in progress" />
        <time dateTime={session.startedAt}>{sessionTime(session.startedAt)}</time>
        <p role="status">{session.analyticsState === 'ready' ? 'Newer session analytics are ready.'
          : session.state === 'syncing' ? 'Syncing session records' : 'Processing analytics'}</p>
        {review && <small>{session.state === 'syncing' && 'Newer session syncing · '}Showing the {new Date(review.session.startedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })} review</small>}
        <Link href={sessionHref('summary', session.sessionId)} prefetch={false}>View session status</Link>
        {session.analyticsState === 'ready' && <button type="button" className="entry-action entry-secondary"
          disabled={backingOff}
          onClick={() => {
            pendingRequest.current?.abort();
            setAttempt({ open: session.sessionId });
          }}>Open newer session</button>}
      </section>)}
      {review && <>
        <section aria-label="Full-session metrics" className="dashboard-indicators">
          <SessionMetricCards analytics={review.analytics} dashboard />
        </section>
        {revalidated && <DashboardTimeline key={review.session.sessionId} accountId={accountId}
          session={review.session} request={request} />}
        <p><Link href={sessionHref('detail', review.session.sessionId)} prefetch={false}>Open session detail</Link></p>
        <SessionBehaviorAnalysis analysis={review.analytics.behaviorAnalysis ?? null} />
      </>}
    </div>
  </div>;
}
