'use client';

import Link from 'next/link';
import {
  useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode,
} from 'react';
import { privatePath } from '../account-entry/return';
import { CompactArcLoader, PenIcon, Skeleton, SpotlightCard, StaggerList, type PenIconName } from '../pen';
import { clearLocalClips, ownerQueuedClips, type QueuedClip } from './clip-private-store';
import {
  clearClipOrigin, clipBehaviorLabel, clipBehaviors, clipDate, clipHref, clipListPath, clipMoment, clipZone, consumeClipDeleted,
  incidentHref, noClipFilters, parseClipPage, readClipOrigin, rememberClipOrigin, type ClipEvidence, type ClipFilters, type ClipPage,
} from './clip-playback-contract';
import { clipState, ClipStatus } from './clip-status';
import { DeleteAction } from './delete-action';
import { notifyPrivateAccess } from './private-access';
import { GateProblem, parseSessionList, sessionHref, type GateRequest, type SessionRecord } from './session-contract';
import './clip-review.css';

type PageTarget = { filters: ClipFilters; cursors: (string | null)[] };
type ShownPage = PageTarget & { data: ClipPage };
type LoadMode = 'reset' | 'apply' | 'page';
type Failure = 'offline' | 'load' | 'paging';
/** hosted is false while a recording exists only in this device's encrypted queue. */
type Row = Omit<ClipEvidence, 'sessionStartedAt'> & {
  sessionStartedAt: string | null; hosted: boolean; transfer?: 'queued' | 'uploading';
};

const firstPage: PageTarget = { filters: noClipFilters, cursors: [null] };
const columns = ['Behavior and incident time', 'Source session', 'Clip status and expiry', 'Actions'];
const queueLifetimeMs = 24 * 60 * 60 * 1000;

function dateLabel({ from, through }: ClipFilters) {
  const day = (value: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })
    .format(new Date(value + 'T00:00:00Z'));
  if (from && from === through) return day(from);
  return [from && 'From ' + day(from), through && 'Through ' + day(through)].filter(Boolean).join(' ');
}

/** The service owns hosted filtering. The same scope applies to clips that only this device knows about. */
function matchesFilters(clip: QueuedClip, filters: ClipFilters) {
  const query = new URL(clipListPath(filters, null), 'https://scope.invalid').searchParams;
  const captured = Date.parse(clip.capturedAt);
  return (!filters.behavior || clip.behaviors?.includes(filters.behavior))
    && (!filters.sessionId || clip.sessionId === filters.sessionId)
    && (!query.has('from') || captured >= Date.parse(query.get('from')!))
    && (!query.has('before') || captured < Date.parse(query.get('before')!));
}

function transferOf(clip: QueuedClip) {
  return clip.state === 'uploading' ? 'uploading' as const : 'queued' as const;
}

/** Reconciles the hosted page with the local queue by stable clip ID. */
function mergeRows(shown: ShownPage | null, local: QueuedClip[], filters: ClipFilters): Row[] {
  const queue = new Map(local.map((clip) => [clip.clipId, clip]));
  const hosted = (shown?.data.items ?? []).map((clip): Row => {
    const queued = clip.state === 'pending' ? queue.get(clip.clipId) : undefined;
    return { ...clip, hosted: true, transfer: queued && transferOf(queued) };
  });
  if (shown && shown.cursors.length > 1) return hosted;
  const known = new Set(hosted.map((clip) => clip.clipId));
  return [...hosted, ...local.filter((clip) => !known.has(clip.clipId) && matchesFilters(clip, filters)).map((clip): Row => ({
    clipId: clip.clipId, sessionId: clip.sessionId, incidentId: clip.incidentId, capturedAt: clip.capturedAt,
    expiresAt: new Date(Date.parse(clip.capturedAt) + queueLifetimeMs).toISOString(),
    sessionStartedAt: null, incidentStartedAt: null, incidentEndedAt: null, durationMs: clip.durationMs,
    byteLength: clip.byteLength, truncated: clip.truncated, state: 'pending', unavailableReason: null,
    behaviors: (clip.behaviors ?? []).filter((code): code is keyof typeof clipBehaviors => Object.hasOwn(clipBehaviors, code)),
    hosted: false, transfer: transferOf(clip),
  }))].sort((left, right) => Date.parse(right.capturedAt) - Date.parse(left.capturedAt));
}

function Feedback({ icon, title, children, action }: {
  icon: PenIconName; title: string; children: ReactNode; action: ReactNode;
}) {
  return <div className="clip-feedback">
    <PenIcon name={icon} size={22} />
    <h3>{title}</h3>
    <p>{children}</p>
    {action}
  </div>;
}

function RowActions({ clip, title, time, request, onDeleted }: {
  clip: Row; title: string; time: string; request: GateRequest; onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !trigger.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Tab') return setOpen(false);
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const target = { ArrowDown: (at + 1) % all.length, ArrowUp: (at + all.length - 1) % all.length, Home: 0, End: all.length - 1 }[event.key];
    if (event.key !== 'Escape' && target === undefined) return;
    event.preventDefault();
    if (target !== undefined) return all[target]?.focus();
    setOpen(false);
    trigger.current?.focus();
  }

  return <div className="clip-menu">
    <button ref={trigger} type="button" className="clip-button" aria-haspopup="menu" aria-expanded={open}
      aria-label={'Actions for ' + title + ' at ' + time}
      onClick={() => setOpen(!open)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault();
        setOpen(true);
      }}><PenIcon name="ellipsis" />Actions</button>
    {open && <div ref={menu} role="menu" aria-label={'Actions for ' + title + ' at ' + time} onKeyDown={onKeyDown}>
      <Link role="menuitem" tabIndex={-1} href={incidentHref(clip.sessionId, clip.incidentId)} prefetch={false}>
        <PenIcon name="external-link" />View incident</Link>
      {/* Access already ended at expiry, so the service has no clip left to delete. */}
      {clipState(clip, clip.transfer) !== 'expired' && <button type="button" role="menuitem" tabIndex={-1}
        onClick={() => { setOpen(false); setConfirming(true); }}><PenIcon name="trash" />Delete clip</button>}
    </div>}
    {confirming && <DeleteAction scope="clip" title="Delete clip?" menuTrigger={trigger} onClose={() => setConfirming(false)}
      submit={async (signal) => {
        try {
          await request('/clips/' + clip.clipId, signal, 'DELETE');
        } catch (error) {
          // A clip that never left this device has no hosted record to remove.
          if (clip.hosted || !(error instanceof GateProblem) || error.status !== 404) throw error;
        }
      }}
      check={async (signal) => (await request('/clips/' + clip.clipId + '/deletion', signal)).state === 'deleted'}
      onDeleted={onDeleted}>
      <p className="clip-dialog-subject"><strong>{title}</strong>
        <span>{Object.values(clipMoment(clip.incidentStartedAt ?? clip.capturedAt)).join(' · ')} · {clipZone(clip.capturedAt)}</span></p>
      <p>Deleting ends replay and linked access, and withdraws any hosted report that depends on this clip. The session and its
        incident details stay available.</p>
    </DeleteAction>}
  </div>;
}

/** Marks the returned row and focuses its action, or the fallback when no row survives. */
function focusRow(row: HTMLElement | undefined, fallback: HTMLElement | null) {
  const focus = row?.querySelector<HTMLElement>('[data-open-clip]') ?? row ?? fallback;
  row?.setAttribute('data-returned', '');
  focus?.focus({ preventScroll: true });
  return focus;
}

export function ClipLibrary({ accountId, authorityId, active, generation, request }: {
  accountId: string;
  authorityId: string;
  active: boolean;
  generation: number;
  request: GateRequest;
}) {
  const [draft, setDraft] = useState(noClipFilters);
  const [applied, setApplied] = useState(noClipFilters);
  const [shown, setShown] = useState<ShownPage | null>(null);
  const [local, setLocal] = useState<QueuedClip[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionCursor, setSessionCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState(false);
  const [filterError, setFilterError] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const [announcement, setAnnouncement] = useState('Loading clips…');
  const [deleted, setDeleted] = useState(false);
  const [, expireRows] = useState(0);
  const pageScope = useRef<AbortController | null>(null);
  const sessionScope = useRef<AbortController | null>(null);
  const target = useRef<PageTarget>(firstPage);
  const results = useRef<HTMLElement>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<ReturnType<typeof readClipOrigin>>(null);
  const focusAfterDelete = useRef<number | null>(null);
  const read = useEffectEvent((path: string, signal: AbortSignal) => request(path, signal));

  const updating = shown !== null && shown.filters !== applied;
  const rows = mergeRows(shown, local, shown?.filters ?? applied);

  async function load(next: PageTarget, mode: LoadMode) {
    pageScope.current?.abort();
    const controller = new AbortController();
    pageScope.current = controller;
    const { signal } = controller;
    target.current = next;
    setBusy(true);
    setFailure(null);
    setAnnouncement(mode === 'apply' ? 'Updating clips…' : 'Loading clips…');
    for (const row of results.current?.querySelectorAll('[data-returned]') ?? []) row.removeAttribute('data-returned');
    if (mode === 'reset') {
      setShown(null);
      setLocal([]);
    }
    if (mode !== 'page') setApplied(next.filters);
    // Device state stays readable while the hosted library is unreachable.
    const queue = await ownerQueuedClips(accountId).catch((): QueuedClip[] => []);
    if (signal.aborted) return;
    setLocal(queue);
    try {
      const cursor = next.cursors.at(-1) ?? null;
      const data = parseClipPage(await request(clipListPath(next.filters, cursor), signal));
      if (signal.aborted) return;
      if (cursor && !data.items.length && restore.current) return await load({ filters: next.filters, cursors: [null] }, 'reset');
      const page = { ...next, data };
      setShown(page);
      const total = mergeRows(page, queue, next.filters).length;
      setAnnouncement(total === 0
        ? Object.values(next.filters).some(Boolean) ? 'No clips match these filters.' : data.hasClipHistory ? 'No clips available.' : 'No clips yet.'
        : 'Page ' + next.cursors.length + ' loaded. ' + total + (total === 1 ? ' clip.' : ' clips.'));
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GateProblem && error.code === 'invalid_clip_cursor' && next.cursors.length > 1) {
        return await load({ filters: next.filters, cursors: [null] }, 'reset');
      }
      // Results from another scope never stand in for a failed selection.
      if (mode !== 'page') setShown(null);
      setFailure(mode === 'page' ? 'paging' : navigator.onLine ? 'load' : 'offline');
      setAnnouncement(mode === 'page' ? 'That page could not load.' : 'Clip results could not load.');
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
    void load(next, 'reset');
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

  // Access ends at expiry. The row stays with its independently retained incident until the next read.
  const nextExpiry = rows.reduce((soonest, clip) => clipState(clip, clip.transfer) === 'expired' ? soonest
    : Math.min(soonest, Date.parse(clip.expiresAt)), Infinity);
  useEffect(() => {
    if (!active || !Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => {
      const row = document.activeElement?.closest<HTMLElement>('[data-clip-row]');
      expireRows((count) => count + 1);
      requestAnimationFrame(() => { if (row?.isConnected && document.activeElement === document.body) row.focus(); });
    }, Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now()) + 1));
    return () => window.clearTimeout(timer);
  }, [active, nextExpiry]);

  useLayoutEffect(() => {
    const saved = restore.current;
    if (saved?.kind !== 'library' || !shown || busy || !active) return;
    restore.current = null;
    clearClipOrigin();
    const elements = [...(results.current?.querySelectorAll<HTMLElement>('[data-clip-row]') ?? [])];
    const row = elements.find((element) => element.dataset.clipRow === saved.clipId);
    const focus = focusRow(row ?? elements[Math.min(saved.index, elements.length - 1)], resultsHeading.current);
    if (row) window.scrollBy(0, row.getBoundingClientRect().top - saved.offset);
    else focus?.scrollIntoView({ block: 'nearest' });
  }, [shown, busy, active]);

  useLayoutEffect(() => {
    const index = focusAfterDelete.current;
    if (index === null) return;
    focusAfterDelete.current = null;
    const elements = [...(results.current?.querySelectorAll<HTMLElement>('[data-clip-row]') ?? [])];
    focusRow(elements[Math.min(index, elements.length - 1)], resultsHeading.current)?.scrollIntoView({ block: 'nearest' });
  }, [shown, local]);

  function removed(clip: Row, index: number) {
    try { notifyPrivateAccess({ type: 'clipDeleted', accountId, resourceId: clip.clipId }); } catch { /* optional */ }
    void clearLocalClips(accountId, clip.sessionId, clip.clipId).catch(() => undefined);
    focusAfterDelete.current = index;
    setDeleted(true);
    setLocal((prior) => prior.filter((item) => item.clipId !== clip.clipId));
    setShown((prior) => prior && { ...prior, data: {
      ...prior.data, hasClipHistory: true, items: prior.data.items.filter((item) => item.clipId !== clip.clipId),
    } });
    // The last row of a page leaves other pages to read.
    if (shown && shown.data.items.length <= 1 && (shown.data.nextCursor || shown.cursors.length > 1)) {
      void load({ filters: applied, cursors: [null] }, 'reset');
    }
  }

  function apply(filters: ClipFilters, event?: FormEvent) {
    event?.preventDefault();
    try {
      clipListPath(filters, null);
    } catch (error) {
      setFilterError(error instanceof Error ? error.message : 'Check the capture dates.');
      return;
    }
    setFilterError('');
    setDeleted(false);
    // A new object identifies this submission, so matching scopes still settle.
    const next = { ...filters };
    setDraft(next);
    void load({ filters: next, cursors: [null] }, 'apply');
  }

  const sessionLabel = (sessionId: string, unknown = 'Selected session') => {
    const date = sessions.find((session) => session.sessionId === sessionId)?.startedAt
      ?? shown?.data.items.find((clip) => clip.sessionId === sessionId)?.sessionStartedAt;
    return date ? clipDate(date) : unknown;
  };
  const scopeParts = (filters: ClipFilters) => [
    filters.behavior && clipBehaviors[filters.behavior as keyof typeof clipBehaviors],
    dateLabel(filters), filters.sessionId && sessionLabel(filters.sessionId),
  ].filter(Boolean).join(' / ');
  const scope = scopeParts(applied);
  const empty = shown && rows.length === 0 && !updating && !failure;
  // The empty result carries the one Clear filters action.
  const noMatches = empty && Boolean(scope);
  const turnPage = (cursors: (string | null)[]) => void load({ filters: applied, cursors }, 'page');
  const clear = <button type="button" className="clip-button" onClick={() => {
    resultsHeading.current?.focus();
    apply(noClipFilters);
  }}>Clear filters</button>;
  const retry = <button type="button" className="clip-button" disabled={busy} onClick={() => {
    resultsHeading.current?.focus();
    void load(target.current, 'apply');
  }}>Retry</button>;
  const header = <div className="clip-columns" aria-hidden="true">{columns.map((column) => <span key={column}>{column}</span>)}</div>;

  return <div className="clips-library">
    <form className="clip-filters" onSubmit={(event) => apply(draft, event)}>
      <div className="clip-field"><label htmlFor="clip-behavior">Behavior</label>
        <select id="clip-behavior" value={draft.behavior} onChange={(event) => setDraft({ ...draft, behavior: event.target.value })}>
          <option value="">Any behavior</option>
          {Object.entries(clipBehaviors).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select></div>
      <fieldset className="clip-field clip-dates" aria-describedby={filterError ? 'clip-filter-error' : undefined}>
        <legend>Capture date</legend>
        <div>
          <label>From <input type="date" value={draft.from} aria-invalid={Boolean(filterError)}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })} /></label>
          <label>Through <input type="date" value={draft.through} aria-invalid={Boolean(filterError)}
            onChange={(event) => setDraft({ ...draft, through: event.target.value })} /></label>
        </div>
      </fieldset>
      <div className="clip-field clip-session"><label htmlFor="clip-session">Session</label>
        <select id="clip-session" value={draft.sessionId} onChange={(event) => setDraft({ ...draft, sessionId: event.target.value })}>
          <option value="">Any session</option>
          {draft.sessionId && !sessions.some((session) => session.sessionId === draft.sessionId) &&
            <option value={draft.sessionId}>{sessionLabel(draft.sessionId)}</option>}
          {sessions.map((session) => <option key={session.sessionId} value={session.sessionId}>{clipDate(session.startedAt)}</option>)}
        </select></div>
      <button type="submit" className="clip-button clip-primary">Apply</button>
      {sessionCursor && !sessionError && <button type="button" className="clip-link" disabled={sessionBusy}
        onClick={() => void loadSessions(sessionCursor)}>More sessions</button>}
      {sessionError && <button type="button" className="clip-link" onClick={() => void loadSessions(sessionCursor)}>Retry session options</button>}
    </form>
    {filterError && <p id="clip-filter-error" className="clip-error" role="alert">{filterError}</p>}
    {scope && <div className="clip-scope">
      <p><span>Applied<span className="sr-only"> filters ·</span></span> <strong>{scope}</strong></p>
      {!noMatches && <button type="button" className="clip-link" onClick={() => apply(noClipFilters)}>Clear filters</button>}
    </div>}
    <p role="status" className="sr-only">{announcement}</p>
    <section ref={results} className="clip-results" aria-labelledby="clip-results" aria-busy={busy}>
      <header>
        <h2 id="clip-results" tabIndex={-1} ref={resultsHeading}>Clip results</h2>
        <p>Newest captures first · {clipZone()}</p>
      </header>
      {busy && updating && <div className="clip-updating">
        <p><CompactArcLoader decorative />Updating clips…</p>
        {rows.length > 0 && <p>Previous results · {scopeParts(shown.filters) || 'All clips'}</p>}
      </div>}
      {busy && !shown && <div aria-hidden="true">
        {header}
        {[0, 1, 2].map((row) => <div className="clip-row clip-placeholder" key={row}>
          {columns.map((column) => <div key={column}><Skeleton /><Skeleton /></div>)}
        </div>)}
        <p>Loading clips</p>
      </div>}
      {failure === 'offline' && <Feedback icon="cloud-off" title="Hosted clips unavailable offline" action={retry}>
        {rows.length > 0 ? 'Showing verified clips queued on this device. ' : ''}Reconnect to check hosted clips.</Feedback>}
      {failure === 'load' && <Feedback icon="circle-alert" title="Clips could not load" action={retry}>
        Your filters are saved. Retry to check this selection again.</Feedback>}
      {empty && (scope
        ? <Feedback icon="list-filter" title="No clips match these filters." action={clear}>
          Try another behavior, capture date or session.</Feedback>
        : shown.data.hasClipHistory
          ? <Feedback icon="film" title="No clips available." action={
            <Link className="clip-button" href={privatePath('sessions')} prefetch={false}>Sessions</Link>}>
            You can still review retained session and incident details in Sessions.</Feedback>
          : <Feedback icon="film" title="No clips yet." action={
            <Link className="clip-button" href={privatePath('monitoring')} prefetch={false}>Monitoring settings</Link>}>
            Clips from completed sessions appear here when you enable recording in Monitoring settings.</Feedback>)}
      {rows.length > 0 && (shown || failure) && <div inert={updating} aria-hidden={updating || undefined}>
        {!failure && header}
        <StaggerList className="clip-list" label="Clips">
          {rows.map((clip, index) => {
            const title = clipBehaviorLabel(clip.behaviors, ' + ');
            const captured = clipMoment(clip.capturedAt);
            const incidentAt = clip.incidentStartedAt ?? clip.incidentEndedAt;
            const incident = incidentAt ? clipMoment(incidentAt) : null;
            const state = clipState(clip, clip.transfer);
            const playable = state === 'available' || state === 'segment';
            return <SpotlightCard key={clip.clipId} className="clip-card"><div className="clip-row" data-clip-row={clip.clipId} tabIndex={-1}>
              <div><span className="clip-label">{columns[0]}</span>
                <strong className="clip-title">{title}</strong>
                {incident && incidentAt ? <Link className="clip-incident" href={incidentHref(clip.sessionId, clip.incidentId)} prefetch={false}>
                  <span className="sr-only">View </span>{clip.incidentStartedAt ? 'Incident' : 'Incident ended'}{' '}
                  <time dateTime={incidentAt}>{incident.time} · {incident.date}</time></Link>
                  : <span>Incident time unavailable</span>}
              </div>
              <div><span className="clip-label">{columns[1]}</span>
                <Link className="clip-session-link" href={sessionHref('detail', clip.sessionId)} prefetch={false}>
                  {clip.sessionStartedAt ? clipDate(clip.sessionStartedAt) : sessionLabel(clip.sessionId, 'View session')}</Link>
                <span>Captured <time dateTime={clip.capturedAt}>{captured.date !== incident?.date && captured.date + ' · '}{captured.time}</time></span>
              </div>
              <div><span className="clip-label">{columns[2]}</span><ClipStatus clip={clip} transfer={clip.transfer} /></div>
              <div className="clip-actions"><span className="sr-only">{columns[3]}</span>
                {playable ? <Link className="clip-button" href={clipHref(clip.clipId)} prefetch={false}
                  data-open-clip onClick={(event) => shown && rememberClipOrigin({
                    kind: 'library', owner: accountId, authority: authorityId, clipId: clip.clipId,
                    filters: shown.filters, cursors: shown.cursors, index,
                    offset: event.currentTarget.closest('[data-clip-row]')?.getBoundingClientRect().top ?? 0,
                  })}><PenIcon name="play" />Open clip</Link>
                  : <Link className="clip-link" href={incidentHref(clip.sessionId, clip.incidentId)} prefetch={false}>View incident</Link>}
                <RowActions clip={clip} title={title} time={(incident ?? captured).time} request={request}
                  onDeleted={() => removed(clip, index)} />
              </div>
            </div></SpotlightCard>;
          })}
        </StaggerList>
      </div>}
    </section>
    {deleted && <p role="status" className="clip-deleted"><PenIcon name="check" />Clip deleted</p>}
    <footer className="clip-footer">
      <Link className="clip-privacy" href={privatePath('privacy')} prefetch={false}>Privacy</Link>
      {failure === 'paging' && <p>That page could not load. Your current results are still here.{' '}
        <button type="button" className="clip-button" disabled={busy} onClick={() => void load(target.current, 'page')}>Retry older clips</button></p>}
      {shown && !updating && <nav aria-label="Clip pages">
        {busy && <CompactArcLoader decorative />}
        {shown.cursors.length > 1 && <button type="button" className="clip-button" aria-label="Newer clips, previous page" disabled={busy}
          onClick={() => turnPage(shown.cursors.slice(0, -1))}><PenIcon name="arrow-up" />Newer clips</button>}
        <span>Page {shown.cursors.length}</span>
        <button type="button" className="clip-button" aria-label="Older clips, next page" disabled={busy || !shown.data.nextCursor}
          onClick={() => turnPage([...shown.cursors, shown.data.nextCursor])}><PenIcon name="chevron-down" />Older clips</button>
      </nav>}
    </footer>
  </div>;
}
