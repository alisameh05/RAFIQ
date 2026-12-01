'use client';

import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { privatePath } from '../account-entry/return';
import {
  GateRequest, parseSessionList, sessionHref, type SessionPage, type SessionRecord,
} from './session-contract';

export function sessionStateLabel(record: SessionRecord) {
  if (record.state === 'active') return 'Active';
  if (record.state === 'syncing') return 'Syncing records';
  if (record.analyticsState === 'ready') return 'Summary ready';
  if (record.analyticsState === 'pending') return 'Processing';
  return 'Summary unavailable';
}

export function sessionActionLabel(record: SessionRecord) {
  if (record.state === 'active') return 'Return to session';
  if (record.state === 'syncing') return 'Review summary';
  if (record.finalizationKind === 'interrupted') return 'Review interrupted session';
  if (record.analyticsState === 'ready') return 'View summary';
  if (record.analyticsState === 'pending') return 'Check processing';
  return 'View summary';
}

function noSubscription() { return () => {}; }

function interruptedSnapshot(sessionId: string) {
  if (typeof window === 'undefined') return false;
  try {
    return sessionStorage.getItem('rafiq-session-interrupted-' + sessionId) !== null;
  } catch {
    return false;
  }
}

export function SessionRow({ record }: { record: SessionRecord }) {
  const started = new Date(record.startedAt);
  const recovery = useSyncExternalStore(noSubscription,
    () => interruptedSnapshot(record.sessionId), () => false);
  return <li data-state={record.state} data-analytics={record.analyticsState} data-recovery={recovery}>
    <strong>{Number.isNaN(started.getTime()) ? 'Session' : started.toLocaleString()}</strong>
    <span>{sessionStateLabel(record)}{record.finalizationKind === 'interrupted'
      ? ' · Interrupted; finalized at the last durable observation' : ''}</span>
    <Link href={sessionHref(recovery || record.state !== 'active' ? 'summary' : 'session', record.sessionId)}
      prefetch={false}>{recovery ? 'Recover interrupted session' : sessionActionLabel(record)}</Link>
  </li>;
}

/** D01 recent status; true first use shows the empty state instead of a dead list. */
export function RecentSessions({ request }: { request: GateRequest }) {
  const [page, setPage] = useState<SessionPage | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');

  useEffect(() => {
    const controller = new AbortController();
    request('/sessions?limit=5', controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setPage(parseSessionList(result));
      setLoad('ready');
    }, () => {
      if (!controller.signal.aborted) setLoad('failed');
    });
    return () => controller.abort();
    // The dashboard summary is fenced by the gate's Clerk session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (load === 'loading') return <p role="status">Loading recent sessions…</p>;
  if (load === 'failed') return <p role="alert">Recent sessions are unavailable. Open Sessions to retry.</p>;
  if (!page || page.items.length === 0) return <p>No sessions yet.</p>;
  return <>
    <h2>Recent sessions</h2>
    <ul className="readiness-list">
      {page.items.map((record) => <SessionRow key={record.sessionId} record={record} />)}
    </ul>
    <p><Link href={privatePath('sessions')} prefetch={false}>View all sessions</Link></p>
  </>;
}

/** D06 owner-scoped newest-first status list with true first use and cursor paging. */
export function SessionHistory({ request }: { request: GateRequest }) {
  const [page, setPage] = useState<SessionPage | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    request('/sessions?limit=20', controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setPage(parseSessionList(result));
      setLoad('ready');
    }, () => {
      if (!controller.signal.aborted) setLoad('failed');
    });
    return () => controller.abort();
    // The list is fenced by the gate's Clerk session and this explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  async function loadMore() {
    if (!page?.nextCursor || more === 'loading') return;
    setMore('loading');
    const controller = new AbortController();
    try {
      const result = await request('/sessions?limit=20&cursor=' + encodeURIComponent(page.nextCursor),
        controller.signal);
      const next = parseSessionList(result);
      setPage({ items: [...page.items, ...next.items], nextCursor: next.nextCursor });
      setMore('idle');
    } catch {
      setMore('failed');
    }
  }

  return <div className="session-history">
    <p>Newest first. Each session is available only to its owner for the retention window.</p>
    {load === 'loading' && <p role="status">Loading sessions…</p>}
    {load === 'failed' && <div className="profile-actions">
      <p role="alert">Session history is currently unavailable.</p>
      <button className="entry-action entry-secondary" type="button"
        onClick={() => { setLoad('loading'); setPage(null); setAttempt((value) => value + 1); }}>Retry</button>
    </div>}
    {load === 'ready' && page && (page.items.length === 0
      ? <p>No sessions yet. Start a session from the dashboard while stationary.</p>
      : <ul className="readiness-list">
        {page.items.map((record) => <SessionRow key={record.sessionId} record={record} />)}
      </ul>)}
    {load === 'ready' && page?.nextCursor && <div className="session-actions">
      <button className="entry-action entry-secondary" type="button" disabled={more === 'loading'}
        onClick={() => void loadMore()}>{more === 'loading' ? 'Loading more sessions…' : 'Load more sessions'}</button>
      {more === 'failed' && <p role="alert">More sessions could not be loaded. Try again.</p>}
    </div>}
    <div className="session-actions">
      <Link href={privatePath('dashboard')} prefetch={false}>Return to Dashboard</Link>
    </div>
  </div>;
}
