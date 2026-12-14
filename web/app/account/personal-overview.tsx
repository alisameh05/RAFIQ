
import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedTabs, CompactArcLoader, PenIcon, Skeleton } from '../pen';
import { listenForPrivateAccess } from './private-access';
import { behaviorCodes, behaviorNames, dateError, defaultFilters, overviewDates, overviewPath, parseSnapshot,
  forgetOverviewReturn, pendingOverviewReturn, rangeKinds, rangeNames, rememberOverview, requestScope,
  sessionDate, sessionScopeLabel, type Filters, type ReadySnapshot, type Snapshot } from './overview-contract';
import { AppliedScope, OverviewResults } from './overview-results';
import { periodLabel } from './overview-format';
import { OverviewJump } from './overview-patterns';
import { GateProblem, canRetryRead, retryAfterTime, sessionHref, type GateRequest } from './session-contract';
import './personal-overview.css';

function eligiblePrevious(previous: ReadySnapshot | null, current: Snapshot) {
  if (!previous) return null;
  const revisions = new Map(current.options.map(row => [row.sessionId, row.inputRevision]));
  const priorRevisions = new Map(previous.options.map(row => [row.sessionId, row.inputRevision]));
  return previous.sourceIds.every(id => revisions.has(id) && revisions.get(id) !== null
    && revisions.get(id) === priorRevisions.get(id)) ? previous : null;
}

export function PersonalOverview({ accountId, authorityId, active, generation, request }: {
  accountId: string; authorityId: string; active: boolean; generation: number; request: GateRequest;
}) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const load = useEffectEvent(request);
  const [returnContext] = useState(() => pendingOverviewReturn(accountId, authorityId));
  const restored = useRef(false);
  const [draft, setDraft] = useState(returnContext?.filters ?? defaultFilters);
  const [submission, setSubmission] = useState({ filters: returnContext?.filters ?? defaultFilters, retryFailed: false });
  const [view, setView] = useState<{
    submission: typeof submission; generation: number; snapshot: Snapshot; shown: ReadySnapshot | null;
  }>();
  const [error, setError] = useState('');
  const [selectionMessage, setSelectionMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const controller = useRef<AbortController>(null);

  const authorizedView = active && view?.generation === generation ? view : undefined;
  const snapshot = authorizedView?.snapshot;
  const shown = authorizedView?.shown ?? null;
  const refreshing = authorizedView?.submission !== submission || snapshot?.state === 'pending';
  const prior = shown && (refreshing || failed || shown !== snapshot);
  const applied = shown ?? snapshot;
  const options = snapshot?.options ?? [];
  const dateProblem = dateError(draft);
  const today = snapshot?.today ?? new Intl.DateTimeFormat('sv-SE', { timeZone }).format(new Date());
  const bounds = overviewDates(draft, today);
  const requested = overviewDates(submission.filters, today);
  const requestedFrom = requested.from || options.at(-1)?.localDate;
  const inRange = options.filter(option => option.localDate >= bounds.from && option.localDate <= bounds.through);
  const ready = inRange.filter(option => option.status === 'ready');
  const readyIds = new Set(ready.map(option => option.sessionId));
  const invalid = active ? draft.sessionIds.filter(id => !readyIds.has(id)) : [];
  const singlePick = draft.sessionIds.length === 1 ? ready.find(option => option.sessionId === draft.sessionIds[0]) : undefined;

  useLayoutEffect(() => {
    if (!returnContext || restored.current || !snapshot || snapshot.state === 'pending') return;
    restored.current = true;
    forgetOverviewReturn();
    const link = document.getElementById('compare-link-' + returnContext.sessionId);
    const table = link?.closest('.overview-table-scroll');
    if (table) table.scrollLeft = returnContext.tableScroll;
    (link ?? document.getElementById('driver-content'))?.focus({ preventScroll: true });
    if (link) window.scrollTo({ top: returnContext.scrollTop });
  }, [returnContext, snapshot]);

  function rememberComparison(sessionId: string) {
    if (!shown) return;
    const { range, behaviors, sessionIds } = shown.scope;
    const table = document.getElementById('compare-link-' + sessionId)?.closest('.overview-table-scroll');
    rememberOverview({ accountId, authorityId, sessionId,
      scrollTop: window.scrollY, tableScroll: table?.scrollLeft ?? 0,
      filters: { kind: range.kind, from: range.from ?? '', through: range.through ?? '',
        behaviors: behaviors.length === behaviorCodes.length ? [] : behaviors, sessionIds },
    });
  }

  function submit(filters: Filters, retryFailed = false) {
    controller.current?.abort();
    setFailed(false);
    setSubmission({ filters, retryFailed });
  }

  useEffect(() => listenForPrivateAccess((change) => {
    if (change.type !== 'sessionDeleted' || change.accountId !== accountId) return;
    controller.current?.abort();
    setView(undefined);
    setSubmission(previous => ({ filters: previous.filters, retryFailed: false }));
  }), [accountId]);

  useEffect(() => {
    if (!active) return;
    const pending = new AbortController();
    controller.current = pending;
    const signal = pending.signal;
    const scope = requestScope(submission.filters, timeZone);
    let timer = 0;
    let retryFailed = submission.retryFailed;

    async function refresh() {
      let retryAt = 0;
      let delay = 5000;
      try {
        const next = parseSnapshot(await load(overviewPath, signal, 'POST', { scope, retryFailed }, {
          onRetryAfter: header => { retryAt = retryAfterTime(header); },
        }), scope);
        retryFailed = false;
        if (signal.aborted) return;
        delay = next.state === 'pending' ? 2000 : 5000;
        setView(previous => ({
          submission, generation, snapshot: next,
          shown: next.state === 'ready' ? next : next.state === 'pending' && previous?.generation === generation
            ? eligiblePrevious(previous.shown, next) : null,
        }));
        setFailed(false);
      } catch (problem) {
        if (signal.aborted) return;
        if (!canRetryRead(problem)) setView(undefined);
        if (problem instanceof GateProblem) retryAt = problem.retryAt;
        setFailed(true);
      } finally {
        if (!signal.aborted) timer = window.setTimeout(() => void refresh(),
          Math.min(2_147_483_647, Math.max(delay, retryAt - Date.now())));
      }
    }

    void refresh();
    return () => {
      pending.abort();
      window.clearTimeout(timer);
    };
  }, [active, generation, submission, timeZone]);

  function changeDraft(next: Filters) {
    setDraft(next);
    setError('');
    setSelectionMessage('');
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    const problem = dateProblem || (invalid.length ? 'Remove unavailable selections before applying.' : '')
      || (draft.sessionIds.length === 1 ? 'Choose at least 2 sessions to compare.' : '');
    setError(draft.sessionIds.length === 1 && !dateProblem && !invalid.length ? '' : problem);
    if (!problem) submit(draft);
  }

  const clearFilters = () => {
    changeDraft(defaultFilters);
    submit(defaultFilters);
  };
  const requestedScope = [
    rangeNames[submission.filters.kind],
    requestedFrom && periodLabel(requestedFrom, requested.through, true),
    timeZone, sessionScopeLabel(submission.filters.sessionIds, options, timeZone),
    submission.filters.behaviors.length ? submission.filters.behaviors.map(code => behaviorNames[code]).join(', ') : 'All behaviors',
  ].filter(Boolean).join(' · ');
  const working = active && refreshing && !failed;

  return <div className="personal-overview">
    {shown && <OverviewJump target="overview-results" label="Skip to overview results" className="overview-button overview-skip" />}
    {applied && <AppliedScope snapshot={applied} previous={Boolean(prior)} />}
    <form onSubmit={apply} className="overview-filter" aria-label="Overview filters">
      <fieldset>
        <legend className="sr-only">Date range</legend>
        <AnimatedTabs label="Date range" choices={rangeKinds.map(kind => ({
          value: kind, label: rangeNames[kind], selected: kind === draft.kind, onSelect: () => changeDraft({ ...draft, kind }),
        }))} />
      </fieldset>
      {draft.kind === 'custom' && <div className="overview-dates">
        <label>From <input type="date" value={draft.from} aria-invalid={Boolean(error && dateProblem)}
          aria-describedby="overview-date-help"
          onChange={event => changeDraft({ ...draft, from: event.target.value })} /></label>
        <label>Through <input type="date" value={draft.through} aria-invalid={Boolean(error && dateProblem)}
          aria-describedby="overview-date-help"
          onChange={event => changeDraft({ ...draft, through: event.target.value })} /></label>
        <small id="overview-date-help" data-error={Boolean(error && dateProblem) || undefined}>{error && dateProblem ? dateProblem
          : 'Enter inclusive dates in ' + timeZone + '. A single calendar date can be used for both fields.'}</small>
      </div>}
      <div className="overview-controls">
        <fieldset id="overview-behavior-filter" tabIndex={-1} aria-describedby="overview-behavior-help">
          <legend className="sr-only">Behaviors</legend>
          {behaviorCodes.map(code => <label key={code} className="overview-check">
            <input type="checkbox" checked={draft.behaviors.includes(code)} onChange={event =>
              changeDraft({ ...draft, behaviors: event.target.checked ? [...draft.behaviors, code]
                : draft.behaviors.filter(value => value !== code) })} />{behaviorNames[code]}
          </label>)}
        </fieldset>
        <fieldset className="overview-sessions">
          <legend className="sr-only">Sessions</legend>
          <details>
            <summary className="overview-button">{draft.sessionIds.length ? 'Sessions (' + draft.sessionIds.length + ')' : 'All eligible sessions'}</summary>
            <div className="overview-session-options">
              {ready.map(option => <label key={option.sessionId}>
                <input type="checkbox" checked={draft.sessionIds.includes(option.sessionId)}
                  onChange={event => {
                    if (event.target.checked && draft.sessionIds.length >= 4) {
                      setSelectionMessage('Up to 4 sessions can be compared. Remove a session to make room.');
                      return;
                    }
                    changeDraft({ ...draft, sessionIds: event.target.checked ? [...draft.sessionIds, option.sessionId]
                      : draft.sessionIds.filter(id => id !== option.sessionId) });
                  }} />
                {sessionDate(option, timeZone)} · Ready
              </label>)}
              {!ready.length && <p>No ready sessions in this date range.</p>}
            </div>
          </details>
          {singlePick && <div className="overview-state">
            <strong>1 selected · {sessionDate(singlePick, timeZone)}</strong>
            <p role="status">Choose at least 2 sessions to compare.</p>
            <Link className="overview-button" href={sessionHref('detail', singlePick.sessionId)} prefetch={false}>Open session detail</Link>
          </div>}
          {selectionMessage && <p className="overview-note" role="status">{selectionMessage}</p>}
          {invalid.length > 0 && <div className="overview-state">
            <p role="status">{invalid.length === 1 ? 'One selected session is' : invalid.length + ' selected sessions are'}
              {' no longer available for comparison in this range.'}</p>
            <ul>{invalid.map((id, index) => {
              const option = options.find(item => item.sessionId === id);
              return <li key={id}>{option ? sessionDate(option, timeZone) : 'Unavailable selection ' + (index + 1)}
                {option && (inRange.includes(option) ? ' · ' + option.status : ' · Outside date range')}</li>;
            })}</ul>
            <button type="button" className="overview-button" onClick={() =>
              changeDraft({ ...draft, sessionIds: draft.sessionIds.filter(id => !invalid.includes(id)) })}>
              Remove unavailable selections
            </button>
          </div>}
        </fieldset>
        <button type="submit" className="overview-button" data-selected>Apply</button>
        <button type="button" className="overview-button" onClick={clearFilters}>Clear filters</button>
      </div>
      <small id="overview-behavior-help">No selection includes all behaviors. Multiple selections match any selected behavior.</small>
      {error && error !== dateProblem && <p role="alert">{error}</p>}
    </form>
    {applied && !working && <p className="overview-counts">
      {applied.counts.ready} ready sessions · {applied.counts.syncing} syncing · {applied.counts.unavailable} unavailable</p>}
    {working && (shown ? <p className="overview-counts" role="status"><CompactArcLoader decorative />
      <span>Updating overview · Requested: {requestedScope}</span></p>
      : <div className="overview-state">
        <h2>Loading overview</h2>
        <p role="status"><CompactArcLoader decorative /><span>Resolving the applied scope · {requestedScope}</span></p>
        <div className="overview-placeholder"><Skeleton /><Skeleton /><Skeleton /></div>
      </div>)}
    {active && (failed || snapshot?.state === 'failed') && <div className="overview-state">
      <h2><PenIcon name="circle-alert" size={20} />Overview could not update</h2>
      <p role="status">Overview calculation could not be loaded. Requested: {requestedScope}</p>
      <button type="button" className="overview-button" onClick={() => submit(submission.filters, snapshot?.state === 'failed')}>Retry overview</button>
    </div>}
    {snapshot?.state === 'unavailable' && !failed && !working && <div className="overview-state">
      <h2>Selected session unavailable</h2>
      <p>A previously selected session is no longer eligible. Replace it to compare the remaining sessions.</p>
    </div>}
    {snapshot?.state === 'empty' && !failed && !working && <div className="overview-state">
      <h2>{snapshot.counts.syncing ? 'Waiting for analytics' : snapshot.options.length ? 'No matching sessions' : 'No completed sessions yet'}</h2>
      <p role="status">{snapshot.counts.syncing ? 'Session records are syncing or analytics are processing. Review processing status in Sessions.'
        : snapshot.options.length ? 'No ready analytics in this date range. No ready sessions match the applied scope.'
          : 'No ready analytics in this date range. Your personal overview becomes available after a session completes.'}</p>
      {snapshot.options.length ? <Link className="overview-button" href={privatePath('sessions')} prefetch={false}>View Sessions</Link>
        : <Link className="overview-button" href={privatePath('readiness')} prefetch={false}>Start session</Link>}
      {snapshot.options.length > 0 && !snapshot.counts.syncing
        && <button type="button" className="overview-button" onClick={clearFilters}>Clear filters</button>}
    </div>}
    {shown && <OverviewResults snapshot={shown} onOpenSession={rememberComparison} />}
  </div>;
}
