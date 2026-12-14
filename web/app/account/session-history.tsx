'use client';

import { CompactArcLoader, DataTable, Skeleton, StaggerList } from '../pen';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { privatePath } from '../account-entry/return';
import { listenForPrivateAccess } from './private-access';
import {
  GateProblem, parseSessionList, sessionHref, type GateRequest, type SessionPage, type SessionRecord,
} from './session-contract';

const historyPath = privatePath('sessions');
const historyReturnKey = 'rafiq-history-return';
const sessionPagePath = '/sessions?limit=25';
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

export function historyDetailHref(sessionId: string) {
  const href = sessionHref('detail', sessionId);
  const id = returnIdFromLocation();
  return id ? href + '&historyReturn=' + encodeURIComponent(id) : href;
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
  if (record.analyticsState === 'ready') return 'Ready';
  if (record.analyticsState === 'pending') return 'Processing';
  return 'Unavailable';
}

export function sessionActionLabel(record: SessionRecord) {
  if (record.state === 'active') return 'Return to session';
  if (record.state === 'syncing') return 'Review summary';
  if (record.finalizationKind === 'interrupted') return 'Review interrupted session';
  if (record.analyticsState === 'ready') return 'View details';
  if (record.analyticsState === 'pending') return 'Check processing';
  return 'View status';
}

function noSubscription() { return () => {}; }

function localDateTime(value: string, history: boolean) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return {
    date: new Intl.DateTimeFormat(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
    }).format(date),
    time: new Intl.DateTimeFormat(undefined, {
      hour: 'numeric', minute: '2-digit', timeZoneName: history
        ? date.getTimezoneOffset() === new Date().getTimezoneOffset() ? undefined : 'longOffset'
        : 'short',
    }).format(date),
  };
}

function localZoneLabel() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.split('/').at(-1)?.replaceAll('_', ' ');
  const offset = new Intl.DateTimeFormat('en', { timeZoneName: 'longOffset' }).formatToParts()
    .find(part => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC');
  return offset ? `${zone} (${offset})` : zone;
}

function sessionDuration(startedAt: string, endedAt: string | null) {
  if (!endedAt) return 'Duration unavailable';
  const milliseconds = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return 'Duration unavailable';
  let remainder = Math.trunc(milliseconds);
  const hours = Math.floor(remainder / 3_600_000);
  remainder %= 3_600_000;
  const minutes = Math.floor(remainder / 60_000);
  remainder %= 60_000;
  const seconds = Math.floor(remainder / 1000);
  const millisecondsRemainder = remainder % 1000;
  const parts: string[] = [];
  if (hours) parts.push(`${hours} hr`);
  if (minutes) parts.push(`${minutes} min`);
  if (seconds) parts.push(`${seconds} sec`);
  if (millisecondsRemainder) parts.push(`${millisecondsRemainder} ms`);
  if (!parts.length) parts.push(milliseconds === 0 ? '0 sec' : `${remainder} ms`);
  return parts.join(' ');
}

function interruptedSnapshot(sessionId: string) {
  if (typeof window === 'undefined') return false;
  try {
    return sessionStorage.getItem('rafiq-session-interrupted-' + sessionId) !== null;
  } catch {
    return false;
  }
}

type OpenRow = (link: HTMLAnchorElement, href: string, sessionId: string, summary: boolean) => void;

export function SessionRow({ record, onOpen, restored, tableRowIndex }: {
  record: SessionRecord;
  onOpen?: OpenRow;
  restored?: boolean;
  tableRowIndex?: number;
}) {
  const recovery = useSyncExternalStore(noSubscription,
    () => interruptedSnapshot(record.sessionId), () => false);
  const startedLocal = localDateTime(record.startedAt, !!onOpen);
  const endedLocal = record.endedAt ? localDateTime(record.endedAt, !!onOpen) : null;
  const startLabel = startedLocal ? `${startedLocal.date} ${startedLocal.time}` : 'this session';
  const endLabel = !record.endedAt || !endedLocal ? 'End time unavailable'
    : `${endedLocal.date !== startedLocal?.date ? `${endedLocal.date} ` : ''}${endedLocal.time}`;
  const detail = !recovery && record.state === 'ended' && record.analyticsState === 'ready';
  const summary = recovery || record.state !== 'active';
  const href = detail ? sessionHref('detail', record.sessionId)
    : sessionHref(summary ? 'summary' : 'session', record.sessionId);
  const action = recovery ? 'Recover interrupted session'
    : detail ? 'View details' : onOpen && summary ? 'View status' : sessionActionLabel(record);
  const pending = record.state === 'syncing' || (record.state === 'ended' && record.analyticsState === 'pending');
  const open = <Link href={href} data-history-row={onOpen ? record.sessionId : undefined}
        aria-label={onOpen ? `${action} for ${startLabel}` : undefined} prefetch={false}
        onClick={onOpen ? (event) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
            || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onOpen(event.currentTarget, href, record.sessionId, summary);
        } : undefined}>{action}</Link>;
  const fields = [
    startedLocal ? <><time dateTime={record.startedAt}>{startedLocal.date}</time>{' '}
      <time dateTime={record.startedAt}>{startedLocal.time}</time></> : 'Start time unavailable',
    endedLocal && record.endedAt ? <time dateTime={record.endedAt}>{endLabel}</time> : endLabel,
    sessionDuration(record.startedAt, record.endedAt),
    <>{onOpen && pending && <CompactArcLoader label={sessionStateLabel(record)} />}
      <span>{sessionStateLabel(record)}</span>{record.finalizationKind === 'interrupted'
        ? ' · Interrupted; finalized at the last durable observation' : ''}</>,
    open,
  ];
  const attributes = {
    className: 'session-history-row', 'data-state': record.state, 'data-analytics': record.analyticsState,
    'data-recovery': recovery, 'data-restored': restored || undefined,
  };
  if (tableRowIndex !== undefined) return <tr {...attributes} data-index={Math.min(tableRowIndex, 8)}>
    {fields.map((field, index) => <td key={historyColumns[index]}>
      {field === open ? <ul className="row-actions"><li>{field}</li></ul> : field}
    </td>)}
  </tr>;
  const Row = onOpen ? 'div' : 'li';
  return <Row {...attributes}>
    <dl className="session-row-data">
      {fields.map((field, index) => <div key={historyColumns[index]}>
        <dt>{historyColumns[index]}</dt><dd>{field}</dd>
      </div>)}
    </dl>
  </Row>;
}

/** D01 recent status; true first use shows the empty state instead of a dead list. */
export function RecentSessions({ accountId, request }: { accountId: string; request: GateRequest }) {
  const [page, setPage] = useState<SessionPage | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const read = useEffectEvent((signal: AbortSignal) => request('/sessions?limit=5', signal));

  useEffect(() => {
    let requestScope: AbortController;
    let timer: number;
    let retryAt = 0;
    async function refresh() {
      window.clearTimeout(timer);
      requestScope?.abort();
      const { signal } = requestScope = new AbortController();
      retryAt = 0;
      try {
        const result = await read(signal);
        if (signal.aborted) return;
        setPage(parseSessionList(result));
        setLoad('ready');
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof GateProblem) retryAt = error.retryAt;
        setLoad('failed');
      } finally {
        if (!signal.aborted) timer = window.setTimeout(() => void refresh(),
          Math.min(2_147_483_647, Math.max(5_000, retryAt - Date.now())));
      }
    }
    const unsubscribe = listenForPrivateAccess((change) => {
      if (change.type !== 'sessionDeleted' || change.accountId !== accountId) return;
      setPage((previous) => previous && {
        ...previous, items: previous.items.filter((record) => record.sessionId !== change.resourceId),
      });
      if (retryAt <= Date.now()) void refresh();
    });
    void refresh();
    return () => {
      requestScope?.abort();
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [accountId]);

  if (load === 'loading') return <p role="status">Loading recent sessions…</p>;
  if (load === 'failed') return <p role="alert">Recent sessions are unavailable. Open Sessions to retry.</p>;
  if (!page || page.items.length === 0) return null;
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
export function rememberSessionDeleted(accountId: string) {
  try { sessionStorage.setItem('rafiq-session-deleted', accountId); } catch { /* optional storage */ }
}

const historyColumns = ['Started', 'Ended', 'Duration', 'Review status', 'Open'];

export function SessionHistory({ accountId, authorityId, request, active }: {
  accountId: string;
  authorityId: string;
  request: GateRequest;
  active: boolean;
}) {
  const router = useRouter();
  const [history, setHistory] = useState<HistoryPage | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<{ cursors: string[]; expired: boolean; saved: HistoryReturn | null } | null>(null);
  const results = useRef<HTMLDivElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const activeRead = useRef<AbortController | null>(null);
  const displayedCursors = useRef<string[]>([]);
  const lastReturn = useRef<string | null>(null);
  const [wide, setWide] = useState<boolean | null>(null);
  const focusedPage = useRef<HistoryPage | null>(null);
  const resizingFocus = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    const container = results.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width >= 760;
      if (next === wide) return;
      resizingFocus.current = document.activeElement instanceof HTMLElement
        ? document.activeElement.dataset.historyRow : undefined;
      setWide(next);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [wide]);

  useLayoutEffect(() => {
    if (resizingFocus.current) {
      results.current?.querySelector<HTMLElement>(`[data-history-row="${resizingFocus.current}"]`)?.focus();
      resizingFocus.current = undefined;
    }
  }, [wide]);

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
    let removed = false;
    try {
      removed = sessionStorage.getItem('rafiq-session-deleted') === accountId;
      if (removed) sessionStorage.removeItem('rafiq-session-deleted');
    } catch { /* optional storage */ }
    if (removed) queueMicrotask(() => setDeleted(true));
    if (returnIdFromLocation()) {
      // Consume the in-app return token. Native Back uses the same entry marker.
      window.history.replaceState({ ...window.history.state,
        [historyReturnKey]: saved?.entryId ?? null }, '', historyPath);
    }
    void load(restoring ? saved.cursors : displayedCursors.current, restoring ? saved : null, restoring || removed);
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
    if (wide === null || !history?.focusResults || focusedPage.current === history) return;
    focusedPage.current = history;
    const link = Array.from(results.current?.querySelectorAll<HTMLAnchorElement>('[data-history-row]') ?? [])
      .find((element) => element.dataset.historyRow === history.focusRow);
    const target = link ?? resultsHeading.current;
    if (!target) return;
    if (link && history.restoreOffset !== undefined) {
      const row = link.closest('tr, li');
      if (row) window.scrollBy({ top: row.getBoundingClientRect().top - history.restoreOffset, behavior: 'instant' });
    } else {
      target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
    target.focus({ preventScroll: true });
  }, [history, wide]);

  const openRow: OpenRow = (link, href, sessionId, summary) => {
    let target = href;
    if (history) {
      try {
        const entryId = crypto.randomUUID();
        const saved: HistoryReturn = {
          entryId, accountId, authorityId, sessionId, cursors: history.cursors,
          rowIds: history.page.items.map((row) => row.sessionId),
          offset: link.closest('tr, li')?.getBoundingClientRect().top ?? 0,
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

  const rows = history?.page.items.map((record, index) => <SessionRow key={record.sessionId}
    record={record} onOpen={openRow} tableRowIndex={wide ? index : undefined}
    restored={history.focusRow === record.sessionId && history.restoreOffset !== undefined} />);
  return <div className="session-history">
    {deleted && <p role="status">Session deleted</p>}
    <p>Newest first · {localZoneLabel()}</p>
    <div ref={results} aria-busy={busy}>
      <h2 className="sr-only" ref={resultsHeading} tabIndex={-1}>Session history</h2>
      {busy && !history && <p role="status">Loading sessions…</p>}
      {busy && !history ? <div className="history-columns" aria-hidden="true">
        {historyColumns.map(label => <span key={label}>{label}</span>)}
      </div> : null}
      {busy && !history && Array.from({ length: 4 }, (_, index) => <div className="history-placeholder" key={index} aria-hidden="true">
        {historyColumns.map(label => <Skeleton key={label} />)}
      </div>)}
      {history && wide !== null && (history.page.items.length === 0
        ? <div className="history-empty">
          <h3>No sessions to show.</h3>
          <p>After you finish a session, its review status will appear here.</p>
        </div>
        : wide ? <DataTable caption="Session history" columns={historyColumns}
          className={history.focusResults ? 'history-table' : 'history-table history-entrance'}>
          {rows}
        </DataTable> : history.focusResults
          ? <ul className="history-list">{rows?.map(row => <li key={row.key}>{row}</li>)}</ul>
          : <StaggerList className="history-list">{rows}</StaggerList>)}
      {busy && history && <p role="status" className="history-feedback">
        <CompactArcLoader label="Refreshing sessions" /> Loading another page…
      </p>}
      {failure && <div className="profile-actions history-feedback">
        {!navigator.onLine && <p>Reconnect to load sessions.</p>}
        <p role="alert">{failure.expired ? 'This page is no longer available.'
          : history ? 'Couldn’t load sessions.' : 'Session history is currently unavailable.'}</p>
        <button className="entry-action entry-secondary" type="button"
          onClick={() => changePage(failure.expired ? [] : failure.cursors, failure.saved)}>
          {failure.expired ? 'Reload sessions' : 'Retry'}
        </button>
      </div>}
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
      <Link href={privatePath('dashboard')} prefetch={false}>Return to Dashboard</Link>
    </div>
  </div>;
}
