'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { privatePath } from '../account-entry/return';
import {
  clearClipOrigin, clipBehaviors, clipDate, clipHref, clipListPath, consumeClipDeleted, incidentHref, noClipFilters, parseClipPage,
  readClipOrigin, rememberClipOrigin, type ClipEvidence, type ClipFilters, type ClipPage,
} from './clip-playback-contract';
import { GateProblem, parseSessionList, sessionHref, type GateRequest, type SessionRecord } from './session-contract';

export function ClipStatus({ clip }: { clip: ClipEvidence }) {
  const reason = clip.unavailableReason === 'revoked' ? ' · Recording consent changed'
    : clip.unavailableReason === 'storageLimit' ? ' · Storage limit reached' : '';
  return <>
    <strong>{clip.state === 'available' ? 'Playable' : clip.state === 'pending' ? 'Pending' : 'Unavailable'}{reason}</strong>
    <span>{clip.state === 'pending' ? 'Queue expires' : 'Expires'} {clipDate(clip.expiresAt)}</span>
    {clip.truncated && <span>Available first segment</span>}
  </>;
}

type PageTarget = { filters: ClipFilters; cursors: (string | null)[] };
const firstPage: PageTarget = { filters: noClipFilters, cursors: [null] };

export function ClipLibrary({ accountId, authorityId, active, generation, request }: {
  accountId: string;
  authorityId: string;
  active: boolean;
  generation: number;
  request: GateRequest;
}) {
  const [draft, setDraft] = useState(noClipFilters);
  const [applied, setApplied] = useState(noClipFilters);
  const [page, setPage] = useState<ClipPage | null>(null);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionCursor, setSessionCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState(false);
  const [filterError, setFilterError] = useState('');
  const [failure, setFailure] = useState('');
  const [announcement, setAnnouncement] = useState('Loading clips…');
  const [deleted, setDeleted] = useState(false);
  const pageScope = useRef<AbortController | null>(null);
  const sessionScope = useRef<AbortController | null>(null);
  const target = useRef<PageTarget>(firstPage);
  const results = useRef<HTMLElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<ReturnType<typeof readClipOrigin>>(null);
  const read = useEffectEvent((path: string, signal: AbortSignal) => request(path, signal));

  async function load(next: PageTarget, changeFilters: boolean) {
    pageScope.current?.abort();
    const controller = new AbortController();
    pageScope.current = controller;
    const { signal } = controller;
    target.current = next;
    setBusy(true);
    setFailure('');
    setAnnouncement('Loading clips…');
    if (changeFilters) {
      setPage(null);
      setApplied(next.filters);
      setCursors(next.cursors);
    }
    try {
      const cursor = next.cursors.at(-1) ?? null;
      const data = parseClipPage(await request(clipListPath(next.filters, cursor), signal));
      if (signal.aborted) return;
      data.items = data.items.filter((clip) => Date.parse(clip.expiresAt) > Date.now());
      if (cursor && !data.items.length && restore.current) {
        await load({ filters: next.filters, cursors: [null] }, true);
        return;
      }
      setPage(data);
      setCursors(next.cursors);
      const filtered = Object.values(next.filters).some(Boolean);
      setAnnouncement(data.items.length === 0
        ? filtered ? 'No clips match these filters.' : data.hasClipHistory ? 'No clips available.' : 'No clips yet.'
        : 'Page ' + next.cursors.length + ' loaded. ' + data.items.length + (data.items.length === 1 ? ' clip.' : ' clips.'));
    } catch (error) {
      if (!signal.aborted) {
        const staleCursor = error instanceof GateProblem && error.code === 'invalid_clip_cursor';
        if (staleCursor && next.cursors.length > 1) {
          await load({ filters: next.filters, cursors: [null] }, true);
          return;
        }
        setFailure('Couldn’t load clips. Try again when connected.');
        setAnnouncement('Clip results could not load.');
      }
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        pageScope.current = null;
      }
    }
  }

  async function loadSessions(cursor: string | null, loader = request) {
    if (sessionScope.current) return;
    const controller = new AbortController();
    sessionScope.current = controller;
    const { signal } = controller;
    setSessionBusy(true);
    setSessionError(false);
    try {
      const query = cursor ? '?' + new URLSearchParams({ cursor }) : '';
      const data = parseSessionList(await loader('/sessions' + query, signal));
      if (signal.aborted) return;
      setSessions((prior) => cursor ? [...prior, ...data.items] : data.items);
      setSessionCursor(data.nextCursor);
    } catch {
      if (!signal.aborted) setSessionError(true);
    } finally {
      if (!signal.aborted) {
        sessionScope.current = null;
        setSessionBusy(false);
      }
    }
  }

  const initialLoad = useEffectEvent((next: PageTarget, returning: boolean) => {
    if (returning) setDraft(next.filters);
    void load(next, true);
  });
  const idleRefresh = useEffectEvent((next: PageTarget) => {
    if (!pageScope.current) void load(next, false);
  });

  useLayoutEffect(() => {
    if (!active) return;
    const saved = readClipOrigin(accountId, authorityId);
    const returning = saved?.kind === 'library';
    restore.current = returning ? saved : null;
    // Clear stale rows before the reauthorized page can paint.
    initialLoad(returning ? { filters: saved.filters, cursors: saved.cursors } : target.current, returning);
    void loadSessions(null, read);
    return () => {
      pageScope.current?.abort();
      pageScope.current = null;
      sessionScope.current?.abort();
      sessionScope.current = null;
    };
    // Account authorization must complete again before any prior page is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, authorityId, active, generation]);

  useEffect(() => {
    if (active && consumeClipDeleted(accountId)) queueMicrotask(() => setDeleted(true));
  }, [accountId, active]);

  useEffect(() => {
    if (!page?.items.length || !active) return;
    const expiry = Math.min(...page.items.map((clip) => Date.parse(clip.expiresAt)));
    const timer = window.setTimeout(() => {
      setPage((prior) => prior && { ...prior, items: prior.items.filter((clip) => Date.parse(clip.expiresAt) > Date.now()) });
      idleRefresh({ filters: applied, cursors });
    }, Math.max(0, expiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [page, active, applied, cursors]);

  useLayoutEffect(() => {
    const saved = restore.current;
    if (saved?.kind !== 'library' || !page || busy || !active) return;
    restore.current = null;
    clearClipOrigin();
    const rows = [...(results.current?.querySelectorAll<HTMLElement>('[data-clip-row]') ?? [])];
    const row = rows.find((element) => element.dataset.clipRow === saved.clipId);
    const nearest = rows[Math.min(saved.index, rows.length - 1)];
    const focus = row?.querySelector<HTMLElement>('[data-open-clip]') ?? row ?? nearest ?? resultsHeading.current;
    focus?.focus({ preventScroll: true });
    if (row) window.scrollBy(0, row.getBoundingClientRect().top - saved.offset);
    else focus?.scrollIntoView({ block: 'nearest' });
  }, [page, busy, active]);

  function apply(filters: ClipFilters, event?: FormEvent) {
    event?.preventDefault();
    try {
      clipListPath(filters, null);
    } catch (error) {
      setFilterError(error instanceof Error ? error.message : 'Check the capture dates.');
      return;
    }
    setFilterError('');
    setDraft(filters);
    void load({ filters, cursors: [null] }, true);
  }

  const sessionLabel = (sessionId: string) => {
    const date = sessions.find((session) => session.sessionId === sessionId)?.startedAt
      ?? page?.items.find((clip) => clip.sessionId === sessionId)?.sessionStartedAt;
    return date ? clipDate(date) : 'Selected session';
  };
  const filtered = Object.values(applied).some(Boolean);
  const rows = page?.items ?? [];
  const scopeLabel = [
    applied.behavior ? clipBehaviors[applied.behavior as keyof typeof clipBehaviors] : 'Any behavior',
    applied.sessionId ? sessionLabel(applied.sessionId) : 'Any session',
    applied.from || applied.through ? [applied.from && 'from ' + applied.from, applied.through && 'through ' + applied.through].filter(Boolean).join(' ')
      : 'Any capture date',
  ].join(' · ');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return <div className="clips-library">
    {deleted && <p role="status">Clip deleted</p>}
    <div className="profile-actions"><Link href={privatePath('readiness')} prefetch={false}>Start session</Link></div>
    <form className="clip-filters" onSubmit={(event) => apply(draft, event)}>
      <label>Behavior <select value={draft.behavior} onChange={(event) => setDraft({ ...draft, behavior: event.target.value })}>
        <option value="">Any behavior</option>
        {Object.entries(clipBehaviors).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
      </select></label>
      <fieldset>
        <legend>Capture date</legend>
        <label>From <input type="date" value={draft.from} onChange={(event) => setDraft({ ...draft, from: event.target.value })} /></label>
        <label>Through <input type="date" value={draft.through} onChange={(event) => setDraft({ ...draft, through: event.target.value })} /></label>
      </fieldset>
      <label>Session <select value={draft.sessionId} onChange={(event) => setDraft({ ...draft, sessionId: event.target.value })}>
        <option value="">Any session</option>
        {draft.sessionId && !sessions.some((session) => session.sessionId === draft.sessionId) &&
          <option value={draft.sessionId}>{sessionLabel(draft.sessionId)}</option>}
        {sessions.map((session) => <option key={session.sessionId} value={session.sessionId}>{clipDate(session.startedAt)}</option>)}
      </select></label>
      {sessionCursor && <button type="button" disabled={sessionBusy} onClick={() => void loadSessions(sessionCursor)}>More sessions</button>}
      {sessionError && <button type="button" onClick={() => void loadSessions(sessionCursor)}>Retry session options</button>}
      <button type="submit">Apply</button>
    </form>
    {filterError && <p role="alert">{filterError}</p>}
    <p>Applied filters · {scopeLabel}</p>
    {filtered && <button type="button" onClick={() => apply(noClipFilters)}>Clear filters</button>}
    <p>Newest captures first · {zone}</p>
    <p role="status" className="sr-only">{announcement}</p>
    <section ref={results} aria-labelledby="clip-results" aria-busy={busy}>
      <h2 id="clip-results" tabIndex={-1} ref={resultsHeading}>Clip results</h2>
      {!page && busy && <p aria-hidden="true">Loading clips…</p>}
      {page && rows.length === 0 && !busy && !failure && (filtered
        ? <p>No clips match these filters.</p>
        : page.hasClipHistory
          ? <p>No clips available. <Link href={privatePath('sessions')} prefetch={false}>Sessions</Link></p>
          : <p>No clips yet. <Link href={privatePath('monitoring')} prefetch={false}>Monitoring settings</Link></p>)}
      {rows.length > 0 && <ul className="clip-results">
        {rows.map((clip, index) => <li key={clip.clipId} data-clip-row={clip.clipId} tabIndex={-1}>
          <div><strong>{clip.behaviors.map((behavior) => clipBehaviors[behavior]).join(' and ') || 'Recorded clip'}</strong>
            <span>{clip.incidentStartedAt ? 'Incident at ' + clipDate(clip.incidentStartedAt)
              : clip.incidentEndedAt ? 'Incident ended at ' + clipDate(clip.incidentEndedAt) : 'Incident time unavailable'}</span>
            <span>Captured {clipDate(clip.capturedAt)}</span>
          </div>
          <div><span>Source session</span><Link href={sessionHref('detail', clip.sessionId)} prefetch={false}>
            {clipDate(clip.sessionStartedAt)}</Link></div>
          <div><ClipStatus clip={clip} /></div>
          <div>
            {clip.state === 'available' && <Link href={clipHref(clip.clipId)} prefetch={false}
              data-open-clip onClick={(event) => rememberClipOrigin({
                kind: 'library', owner: accountId, authority: authorityId, clipId: clip.clipId,
                filters: applied, cursors, index, offset: event.currentTarget.closest('li')?.getBoundingClientRect().top ?? 0,
              })}>Open clip</Link>}
            <Link href={incidentHref(clip.sessionId, clip.incidentId)} prefetch={false}>View incident</Link>
          </div>
        </li>)}
      </ul>}
    </section>
    {failure && <p>{failure} <button type="button" disabled={busy} onClick={() => void load(target.current, false)}>Retry</button></p>}
    {page && <nav className="profile-actions" aria-label="Clip pages">
      <button type="button" disabled={busy || cursors.length < 2}
        onClick={() => void load({ filters: applied, cursors: cursors.slice(0, -1) }, false)}>Previous page</button>
      <span>Page {cursors.length}</span>
      <button type="button" disabled={busy || !page.nextCursor}
        onClick={() => void load({ filters: applied, cursors: [...cursors, page.nextCursor] }, false)}>Next page</button>
    </nav>}
  </div>;
}
