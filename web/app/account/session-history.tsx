'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { privatePath } from '../account-entry/return';
import {
  GateProblem, parseSessionList, sessionHref, type GateRequest, type SessionPage, type SessionRecord,
} from './session-contract';

const historyPath = privatePath('sessions');
const historyReturnKey = 'rafiq-history-return';
const sessionPagePath = '/sessions?limit=20';
const returnIdPattern = /^[0-9a-f-]{36}$/i;

type HistoryReturn = {
  entryId: string;
  accountId: string;
  authorityId: string;
  sessionId: string;
  cursors: string[];
  rowIds: string[];
  offset: number;
};

function returnIdFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const id = new URL(window.location.href).searchParams.get('historyReturn');
  return id && returnIdPattern.test(id) ? id : null;
}

export function historyBackHref() {
  const id = returnIdFromLocation();
  return id ? historyPath + '?historyReturn=' + encodeURIComponent(id) : historyPath;
}

export function clearHistoryReturn() {
  try { sessionStorage.removeItem(historyReturnKey); } catch { /* optional browser storage */ }
}

function readHistoryReturn(accountId: string, authorityId: string): HistoryReturn | null {
  const entryId = returnIdFromLocation() ?? window.history.state?.[historyReturnKey];
  if (typeof entryId !== 'string' || !returnIdPattern.test(entryId)) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(historyReturnKey) ?? 'null');
    if (!saved) return null;
    if (saved.accountId !== accountId || saved.authorityId !== authorityId) {
      clearHistoryReturn();
      return null;
    }
    if (saved.entryId !== entryId || !Array.isArray(saved.cursors) || !Array.isArray(saved.rowIds)
      || !saved.cursors.every((cursor: unknown) => typeof cursor === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(cursor))
      || !saved.rowIds.includes(saved.sessionId) || !Number.isFinite(saved.offset)) return null;
    return saved;
  } catch {
    return null;
  }
}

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

type OpenRow = (link: HTMLAnchorElement, href: string, sessionId: string, summary: boolean) => void;

export function SessionRow({ record, onOpen, restored }: {
  record: SessionRecord;
  onOpen?: OpenRow;
  restored?: boolean;
}) {
  const started = new Date(record.startedAt);
  const recovery = useSyncExternalStore(noSubscription,
    () => interruptedSnapshot(record.sessionId), () => false);
  const date = Number.isNaN(started.getTime()) ? 'this session' : started.toLocaleString();
  const summary = recovery || record.state !== 'active';
  const href = sessionHref(summary ? 'summary' : 'session', record.sessionId);
  const action = recovery ? 'Recover interrupted session' : onOpen && summary
    ? record.analyticsState === 'ready' ? 'View details' : 'View status' : sessionActionLabel(record);
  return <li data-state={record.state} data-analytics={record.analyticsState} data-recovery={recovery}
    data-restored={restored ? 'true' : undefined}
    style={restored ? { borderInlineStart: '3px solid var(--settings-stone)' } : undefined}>
    <strong>{date}</strong>
    <span>{sessionStateLabel(record)}{record.finalizationKind === 'interrupted'
      ? ' · Interrupted; finalized at the last durable observation' : ''}</span>
    <Link href={href} data-history-row={onOpen ? record.sessionId : undefined}
      aria-label={onOpen ? `${action} for ${date}` : undefined} prefetch={false}
      onClick={onOpen ? (event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
          || event.shiftKey || event.altKey) return;
        event.preventDefault();
        onOpen(event.currentTarget, href, record.sessionId, summary);
      } : undefined}>{action}</Link>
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
    }).catch(() => {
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

type HistoryPage = {
  page: SessionPage;
  cursors: string[];
  focusRow?: string;
  restoreOffset?: number;
  focusResults: boolean;
};

function nearestSurvivor(saved: HistoryReturn, page: SessionPage) {
  const available = new Set(page.items.map((row) => row.sessionId));
  const selected = saved.rowIds.indexOf(saved.sessionId);
  let nearest: string | undefined;
  let distance = Infinity;
  saved.rowIds.forEach((id, index) => {
    if (available.has(id) && Math.abs(index - selected) < distance) {
      nearest = id;
      distance = Math.abs(index - selected);
    }
  });
  return nearest;
}

/** D06 owner-scoped newest-first status list with cursor paging and browser return. */
export function SessionHistory({ accountId, authorityId, request, active }: {
  accountId: string;
  authorityId: string;
  request: GateRequest;
  active: boolean;
}) {
  const router = useRouter();
  const [history, setHistory] = useState<HistoryPage | null>(null);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<{ cursors: string[]; expired: boolean; saved: HistoryReturn | null } | null>(null);
  const results = useRef<HTMLDivElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const activeRead = useRef<AbortController | null>(null);
  const displayedCursors = useRef<string[]>([]);
  const lastReturn = useRef<string | null>(null);

  async function load(selectedCursors: string[], saved: HistoryReturn | null, focusResults: boolean) {
    if (!active || document.hidden || activeRead.current) return;
    const controller = new AbortController();
    activeRead.current = controller;
    const { signal } = controller;
    const returnEntry = saved?.entryId;
    let cursors = selectedCursors;
    function read(cursor: string | undefined) {
      return request(cursor ? sessionPagePath + '&cursor=' + encodeURIComponent(cursor) : sessionPagePath, signal)
        .then(parseSessionList);
    }
    function cursorUnavailable(error: unknown) {
      return cursors.length > 0 && error instanceof GateProblem
        && error.status === 404 && error.code === 'resource_unavailable';
    }
    try {
      let page: SessionPage;
      try {
        page = await read(cursors.at(-1));
        if (!page.items.length && cursors.length && saved) {
          cursors = [];
          saved = null;
          page = await read(undefined);
        }
      } catch (error) {
        if (!saved || !cursorUnavailable(error) || signal.aborted) throw error;
        cursors = [];
        saved = null;
        page = await read(undefined);
      }
      if (signal.aborted) return;
      const focusRow = saved ? nearestSurvivor(saved, page) : undefined;
      if (returnEntry) lastReturn.current = returnEntry;
      displayedCursors.current = cursors;
      setHistory({
        page, cursors, focusRow, focusResults,
        restoreOffset: saved && focusRow === saved.sessionId ? saved.offset : undefined,
      });
      setFailure(null);
    } catch (error) {
      if (!signal.aborted) setFailure({ cursors, expired: cursorUnavailable(error), saved });
    } finally {
      if (activeRead.current === controller) {
        activeRead.current = null;
        if (!signal.aborted) setBusy(false);
      }
    }
  }

  const readCurrentPage = useEffectEvent(() => {
    const saved = readHistoryReturn(accountId, authorityId);
    const restoring = saved !== null && saved.entryId !== lastReturn.current;
    if (returnIdFromLocation()) {
      // Consume the in-app return token. Native Back uses the same entry marker.
      window.history.replaceState({ ...window.history.state,
        [historyReturnKey]: saved?.entryId ?? null }, '', historyPath);
    }
    void load(restoring ? saved.cursors : displayedCursors.current, restoring ? saved : null, restoring);
  });

  useEffect(() => {
    if (!active) return;
    const cancel = () => {
      activeRead.current?.abort();
      activeRead.current = null;
    };
    function pause() {
      cancel();
      setHistory(null);
      setBusy(true);
    }
    const onVisibility = () => { if (document.hidden) pause(); };
    window.addEventListener('pagehide', pause);
    document.addEventListener('visibilitychange', onVisibility);
    readCurrentPage();
    return () => {
      cancel();
      window.removeEventListener('pagehide', pause);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [accountId, authorityId, active]);

  useLayoutEffect(() => {
    if (!history?.focusResults) return;
    const link = Array.from(results.current?.querySelectorAll<HTMLAnchorElement>('[data-history-row]') ?? [])
      .find((element) => element.dataset.historyRow === history.focusRow);
    const target = link ?? resultsHeading.current;
    if (!target) return;
    if (link && history.restoreOffset !== undefined) {
      const row = link.closest('li');
      if (row) window.scrollBy({ top: row.getBoundingClientRect().top - history.restoreOffset, behavior: 'instant' });
      if (row && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        row.animate([{ backgroundColor: '#282b24' }, { backgroundColor: 'transparent' }], { duration: 150 });
      }
    } else {
      target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
    target.focus({ preventScroll: true });
  }, [history]);

  const openRow: OpenRow = (link, href, sessionId, summary) => {
    let target = href;
    if (history) {
      try {
        const entryId = crypto.randomUUID();
        const saved: HistoryReturn = {
          entryId, accountId, authorityId, sessionId, cursors: history.cursors,
          rowIds: history.page.items.map((row) => row.sessionId),
          offset: link.closest('li')?.getBoundingClientRect().top ?? 0,
        };
        sessionStorage.setItem(historyReturnKey, JSON.stringify(saved));
        window.history.replaceState({ ...window.history.state, [historyReturnKey]: entryId }, '');
        if (summary) target += '&historyReturn=' + encodeURIComponent(entryId);
      } catch { /* the session link works without optional browser storage */ }
    }
    router.push(target);
  };

  function changePage(cursors: string[], saved: HistoryReturn | null = null) {
    if (activeRead.current || !active || document.hidden) return;
    setBusy(true);
    setFailure(null);
    void load(cursors, saved, true);
  }

  return <div className="session-history">
    <p>Newest first · {Intl.DateTimeFormat().resolvedOptions().timeZone}</p>
    <div ref={results} aria-busy={busy}>
      <h2 ref={resultsHeading} tabIndex={-1}>Session history</h2>
      {busy && <p role="status">{history ? 'Loading another page…' : 'Loading sessions…'}</p>}
      {failure && <div className="profile-actions">
        <p role="alert">{failure.expired ? 'This page is no longer available.'
          : history ? 'Couldn’t load sessions.' : 'Session history is currently unavailable.'}</p>
        <button className="entry-action entry-secondary" type="button"
          onClick={() => changePage(failure.expired ? [] : failure.cursors, failure.saved)}>
          {failure.expired ? 'Reload sessions' : 'Retry'}
        </button>
      </div>}
      {history && (history.page.items.length === 0
        ? <p>No sessions to show.</p>
        : <ul className="readiness-list">
          {history.page.items.map((record) => <SessionRow key={record.sessionId} record={record}
            onOpen={openRow} restored={history.focusRow === record.sessionId && history.restoreOffset !== undefined} />)}
        </ul>)}
    </div>
    {history && (history.cursors.length > 0 || history.page.nextCursor) && <div className="session-actions">
      {history.cursors.length > 0 && <button className="entry-action entry-secondary" type="button"
        aria-disabled={busy} onClick={() => changePage(history.cursors.slice(0, -1))}>Newer sessions</button>}
      {history.page.nextCursor && <button className="entry-action entry-secondary" type="button"
        aria-disabled={busy} onClick={() => changePage([...history.cursors, history.page.nextCursor!])}>
        Older sessions
      </button>}
    </div>}
    <div className="session-actions">
      <Link href={privatePath('readiness')} prefetch={false}>Start session</Link>
      <Link href={privatePath('dashboard')} prefetch={false}>Return to Dashboard</Link>
    </div>
  </div>;
}
