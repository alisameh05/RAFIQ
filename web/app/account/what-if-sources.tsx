'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { privatePath } from '../account-entry/return';
import {
  AnimatedDisclosure, Badge, Banner, CompactArcLoader, MagneticButton, ShimmerButton, Skeleton, SpotlightCard,
} from '../pen';
import { GateProblem, sessionHref, type GateRequest } from './session-contract';
import {
  isReplaySessionId, parseExactScore, parseReplaySource, parseReplaySourcePage,
  replayBehaviorLabels, replaySourcePath, replaySourcesPath,
  type ReplaySource, type ReplayThreshold,
} from './what-if-contract';
import { parseReplayRun, replayHistoryCursor, replayRunPath, replayRunsPath, whatIfRunHref,
  type ReplayRun, type ReplayThresholdValue } from './what-if-run-contract';
import { SavedReplay, SavedReplays } from './what-if-runs';
import { forgetPendingReplay, rememberPendingReplay, restorePendingReplay } from './what-if-pending';
import styles from './what-if.module.css';

const unavailableSource = 'This session is unavailable. Choose another eligible session.';
const sessionDate = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  second: '2-digit', timeZoneName: 'short',
});

type SourcePage = ReturnType<typeof parseReplaySourcePage>;
type PageRequest = { cursor?: string };
type Selection = { state: 'loading' | 'failed' | 'unavailable' } | { state: 'ready'; source: ReplaySource };
type Props = { sourceId?: string; runId?: string; authority: string; request: GateRequest; active: boolean; generation: number };

function isUnavailable(error: unknown) {
  return error instanceof GateProblem && error.status === 404;
}

export function WhatIfSources({ sourceId, runId, authority, request, active, generation }: Props) {
  const query = useSearchParams();
  const edit = query.get('editRunId');
  const editId = isReplaySessionId(edit) ? edit : undefined;
  const cursor = replayHistoryCursor(query.get('historyCursor'));
  if (!active) return null;
  return <div className={styles.workspace}>
    {runId ? <SavedReplay key={JSON.stringify([generation, runId])} runId={runId} request={request} /> :
      <div className={styles.stack} key={generation}>
        <Banner tone="neutral" role="note" className={styles.scopeBanner}>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" /><path d="M12 16v-4M12 8h.01" />
          </svg>
          <p>Try different thresholds on a past session. These thresholds apply only to this simulation.
            Live monitoring uses the approved release policy.</p>
        </Banner>
        <SourcePicker key={JSON.stringify([sourceId, editId])} sourceId={sourceId} editId={editId} authority={authority} request={request} />
        <SavedReplays key={cursor} request={request} initialCursor={cursor} />
      </div>}
  </div>;
}

function SourcePicker({ sourceId, editId, authority, request }: Pick<Props, 'sourceId' | 'authority' | 'request'> & { editId?: string }) {
  const pickerId = useId();
  const picker = useRef<HTMLSelectElement>(null);
  const focusPicker = useRef(false);
  const requestView = useEffectEvent(request);
  const [page, setPage] = useState<SourcePage>({ items: [], nextCursor: null });
  const [pageState, setPageState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [pageRequest, setPageRequest] = useState<PageRequest>({});
  const [selectedId, setSelectedId] = useState(sourceId ?? '');
  const [selection, setSelection] = useState<Selection>({ state: 'loading' });
  const [retrySelection, setRetrySelection] = useState(0);
  const [savedInput, setSavedInput] = useState<ReplayRun['input'] | undefined>(editId ? undefined : null);
  const eligible = selection.state === 'ready' && selection.source.sessionId === selectedId.toLowerCase()
    ? selection.source : null;
  const invalidLink = Boolean(selectedId) && !isReplaySessionId(selectedId);
  const unavailable = invalidLink || selection.state === 'unavailable';

  function loadPage(next: PageRequest) {
    setPageState('loading');
    setPageRequest({ ...next });
  }

  function removeSelection() {
    forgetPendingReplay();
    focusPicker.current = true;
    setSelection({ state: 'unavailable' });
    setSelectedId('');
    setPage(({ items }) => ({ items: items.filter((source) => source.sessionId !== selectedId), nextCursor: null }));
    loadPage({});
  }

  const withdraw = useEffectEvent(removeSelection);

  useEffect(() => {
    if (!editId) return;
    const controller = new AbortController();
    requestView(replayRunPath(editId), controller.signal)
      .then((run) => parseReplayRun(run, editId).input)
      .then((input) => { if (!controller.signal.aborted) setSavedInput(input); })
      .catch(() => { if (!controller.signal.aborted) setSavedInput(null); });
    return () => controller.abort();
  }, [editId]);

  useEffect(() => {
    const controller = new AbortController();
    const suffix = pageRequest.cursor ? '?cursor=' + encodeURIComponent(pageRequest.cursor) : '';
    requestView(replaySourcesPath + suffix, controller.signal).then(parseReplaySourcePage).then((answer) => {
      if (controller.signal.aborted) return;
      if (pageRequest.cursor && !answer.nextCursor) focusPicker.current = true;
      setPage((current) => pageRequest.cursor ? {
        items: [...new Map([...current.items, ...answer.items].map((source) => [source.sessionId, source])).values()],
        nextCursor: answer.nextCursor,
      } : answer);
      setPageState('ready');
    }).catch(() => {
      if (!controller.signal.aborted) setPageState('failed');
    });
    return () => controller.abort();
  }, [pageRequest]);

  useEffect(() => {
    if (!isReplaySessionId(selectedId)) return;
    const controller = new AbortController();
    let timer: number;
    let checking = false;
    let sourceRevision: string | undefined;
    async function refresh() {
      window.clearTimeout(timer);
      if (checking || document.hidden || controller.signal.aborted) return;
      checking = true;
      try {
        const answer = parseReplaySource(await requestView(replaySourcePath(selectedId), controller.signal));
        if (controller.signal.aborted) return;
        if (answer.sessionId !== selectedId.toLowerCase() || (sourceRevision && answer.sourceRevision !== sourceRevision)) {
          controller.abort();
          withdraw();
          return;
        }
        sourceRevision = answer.sourceRevision;
        setSelection({ state: 'ready', source: answer });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isUnavailable(error)) {
          controller.abort();
          withdraw();
          return;
        }
        if (!sourceRevision) setSelection({ state: 'failed' });
      } finally {
        checking = false;
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5_000);
      }
    }

    void refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [selectedId, retrySelection]);

  useLayoutEffect(() => {
    if (focusPicker.current && (unavailable || pageState === 'ready')) {
      focusPicker.current = false;
      picker.current?.focus();
    }
  }, [pageState, unavailable]);

  const choices = eligible && !page.items.some((source) => source.sessionId === eligible.sessionId)
    ? [eligible, ...page.items] : page.items;
  const selectionInChoices = choices.some((source) => source.sessionId === selectedId.toLowerCase()) ? selectedId.toLowerCase() : '';

  return <>
    <section aria-labelledby={pickerId + '-heading'} className={styles.sectionBlock}>
      <h2 id={pickerId + '-heading'} className={styles.sectionHeading}>Source session</h2>
      <SpotlightCard className={styles.panelCard}>
        <div className={styles.sourceColumns}>
          <div className={styles.sourceControl}>
            <label htmlFor={pickerId} className={styles.fieldLabel}>Eligible session</label>
            <div className={styles.selectWrap}>
              <select id={pickerId} ref={picker} className={styles.selectControl} value={selectionInChoices} onChange={(event) => {
                setSelection({ state: 'loading' });
                setSelectedId(event.currentTarget.value);
              }}>
                <option value="">Select an eligible session</option>
                {choices.map((source) => <option key={source.sessionId} value={source.sessionId}>
                  {sessionDate.format(new Date(source.startedAt))}
                </option>)}
              </select>
              <svg className={styles.selectChevron} aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </div>
            {page.nextCursor && pageState !== 'failed' && <div className={styles.actionsRow}>
              <MagneticButton className={styles.secondaryAction}
                aria-disabled={pageState === 'loading' || undefined}
                onClick={() => {
                  if (pageState === 'ready') loadPage({ cursor: page.nextCursor ?? undefined });
                }}>Older eligible sessions</MagneticButton>
              <span aria-hidden="true"><CompactArcLoader active={pageState === 'loading'} label="Loading older eligible sessions" /></span>
            </div>}
            {pageState === 'loading' && <div className={styles.skeletonStack}>
              <p role="status">Loading eligible sessions…</p>
              <Skeleton className={styles.skeletonLine} />
              <Skeleton className={styles.skeletonShort} />
            </div>}
            {pageState === 'failed' && <div className={styles.statusBanner}>
              <Banner tone="warning" role="status">Eligible sessions could not be loaded.</Banner>
              <div className={styles.actionsRow}>
                <MagneticButton className={styles.secondaryAction} onClick={() => loadPage(pageRequest)}>Retry eligible sessions</MagneticButton>
                {pageRequest.cursor && <MagneticButton className={styles.secondaryAction} onClick={() => loadPage({})}>Reload from newest</MagneticButton>}
              </div>
            </div>}
            {pageState === 'ready' && !choices.length && !page.nextCursor && <Banner tone="neutral" role="note" className={styles.statusBanner}>
              <p><strong>No eligible sessions.</strong> What-If needs a retained, compatible session with enough usable observations.</p>
              <Link href={privatePath('sessions')} className={styles.backLink}>View sessions</Link>
            </Banner>}
            {unavailable && <Banner tone="warning" role="status">{unavailableSource}</Banner>}
            {!unavailable && selectedId && selection.state === 'loading' && <div className={styles.statusRow}>
              <span aria-hidden="true"><CompactArcLoader active label="Checking source eligibility" /></span>
              <p role="status">Checking source eligibility…</p>
            </div>}
            {selection.state === 'failed' && <div className={styles.statusBanner}>
              <Banner tone="warning" role="status">The selected session could not be checked.</Banner>
              <div className={styles.actionsRow}>
                <MagneticButton className={styles.secondaryAction} onClick={() => {
                  setSelection({ state: 'loading' });
                  setRetrySelection((value) => value + 1);
                }}>Retry selected session</MagneticButton>
              </div>
            </div>}
            {eligible && sourceId?.toLowerCase() === eligible.sessionId &&
              <Link href={sessionHref('detail', eligible.sessionId)} className={styles.backLink}>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m12 19-7-7 7-7M19 12H5" />
                </svg>Back to session
              </Link>}
          </div>
          {eligible && <div className={styles.provenance}>
            <dl>
              <dt>Session started</dt><dd>{sessionDate.format(new Date(eligible.startedAt))}</dd>
              <dt>Measurement version</dt><dd>{eligible.seriesVersion}</dd>
              <dt>Recorded policy version</dt><dd>{eligible.versions.policy}</dd>
              <dt>Reference labels</dt>
              <dd className={styles.labelStatus}>
                <span>
                  <Badge tone={eligible.hasReferenceLabels ? 'info' : 'neutral'}>
                    {eligible.hasReferenceLabels ? 'Reference labels possible' : 'Unlabeled replay'}
                  </Badge>
                </span>
                <span>{eligible.hasReferenceLabels
                  ? 'Potential reference labels available. Coverage depends on the behavior.'
                  : 'Reference labels unavailable. You can still compare recorded and simulated counts and rates. Accuracy, false alarms, and missed detections need reference labels.'}</span>
              </dd>
            </dl>
            <AnimatedDisclosure label="Source details" chevron panelClassName={styles.disclosureContent}>
              <dl>
                <dt>Catalog version</dt><dd>{eligible.versions.catalog}</dd>
                <dt>Model version</dt><dd>{eligible.versions.model}</dd>
              </dl>
            </AnimatedDisclosure>
          </div>}
        </div>
      </SpotlightCard>
    </section>

    <hr className={styles.sectionDivider} />

    <section aria-labelledby={pickerId + '-thresholds'} className={styles.sectionBlock}>
      <h2 id={pickerId + '-thresholds'} className={styles.sectionHeading}>Simulation thresholds</h2>
      <SpotlightCard className={styles.panelCard}>
        {eligible ? savedInput === undefined && eligible.sessionId === sourceId?.toLowerCase()
          ? <div className={styles.statusRow}>
            <span aria-hidden="true"><CompactArcLoader active label="Checking saved inputs" /></span>
            <p role="status">Checking saved inputs…</p>
          </div>
          : <ThresholdForm key={eligible.sourceRevision} source={eligible} authority={authority} request={request}
            initial={savedInput?.source.sessionId === eligible.sessionId
              && savedInput.source.sourceRevision === eligible.sourceRevision ? savedInput.thresholds : undefined}
            onUnavailable={removeSelection} />
          : <p className={styles.bounds}>Select a session to see its supported thresholds.</p>}
      </SpotlightCard>
    </section>
  </>;
}

type Draft = { included: boolean; exact: string; position: number };
function ThresholdForm({ source, authority, request, onUnavailable, initial }: {
  source: ReplaySource;
  authority: string;
  request: GateRequest;
  onUnavailable: () => void;
  initial?: ReplayThresholdValue[];
}) {
  const formId = useId();
  const router = useRouter();
  const [restored] = useState(() => restorePendingReplay(source, authority));
  const identity = useRef(restored ? { body: JSON.stringify(restored.draft), key: restored.key } : null);
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef<AbortController>(null);
  const [drafts, setDrafts] = useState<Draft[]>(() => source.thresholds.map((threshold) => {
    const submitted = restored?.draft.thresholds ?? initial;
    const previous = submitted?.find((row) => row.behavior === threshold.behavior);
    const position = previous?.score ?? threshold.initial;
    return { included: !submitted || Boolean(previous), exact: position.toFixed(threshold.precision), position };
  }));
  const [status, setStatus] = useState(restored ? 'Run simulation again to recover the submitted comparison.' : '');
  const [action, setAction] = useState<'check' | 'run' | null>(null);
  const busy = action !== null;
  useEffect(() => () => pending.current?.abort(), []);

  function edit(index: number, update: Partial<Draft>) {
    pending.current?.abort();
    pending.current = null;
    setAction(null);
    setStatus('');
    setDrafts((current) => current.map((draft, key) => key === index ? { ...draft, ...update } : draft));
  }

  function bounds(threshold: ReplayThreshold) {
    const format = (value: number) => value.toFixed(threshold.precision);
    return format(threshold.min) + ' to ' + format(threshold.max) + ' in steps of ' + format(threshold.step) + '.';
  }

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const simulate = submitter instanceof HTMLButtonElement && submitter.value === 'run';
    const thresholds = source.thresholds.flatMap((threshold, index) => drafts[index].included
      ? [{ behavior: threshold.behavior, score: parseExactScore(drafts[index].exact, threshold), index }] : []);
    if (!thresholds.length) {
      setStatus('Include at least one behavior.');
      form.current?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus();
      return;
    }
    const invalid = thresholds.find((threshold) => threshold.score === null);
    if (invalid) {
      setStatus('Check the highlighted threshold before continuing.');
      document.getElementById(formId + '-' + invalid.index + '-exact')?.focus();
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setStatus('');
    setAction(simulate ? 'run' : 'check');
    const draft = {
      sourceRevision: source.sourceRevision,
      thresholds: thresholds.flatMap(({ behavior, score }) => score === null ? [] : [{ behavior, score }]),
    };
    try {
      if (simulate) {
        const body = { ...draft, sessionId: source.sessionId };
        const serialized = JSON.stringify(body);
        if (identity.current?.body !== serialized) identity.current = { body: serialized, key: crypto.randomUUID() };
        rememberPendingReplay(authority, identity.current.key, body);
        const currentUrl = new URL(window.location.href);
        currentUrl.searchParams.set('sessionId', source.sessionId);
        window.history.replaceState(window.history.state, '', currentUrl);
        const run = parseReplayRun(await request(replayRunsPath, controller.signal, 'POST', body,
          { idempotencyKey: identity.current.key }));
        if (controller.signal.aborted) return;
        if (run.input?.source.sourceRevision !== source.sourceRevision
          || run.input?.source.sessionId !== source.sessionId
          || run.input.thresholds.length !== draft.thresholds.length
          || !run.input.thresholds.every(({ behavior, score }) =>
            draft.thresholds.some((row) => row.behavior === behavior && row.score === score))) {
          if (run.state === 'unavailable') { onUnavailable(); return; }
          throw new Error('Simulation response does not match its submission');
        }
        forgetPendingReplay();
        router.push(whatIfRunHref(run.jobId));
      } else {
        await request(replaySourcePath(source.sessionId) + '/thresholds/validation', controller.signal, 'POST', draft);
        if (!controller.signal.aborted) setStatus('Thresholds checked. This selection is compatible.');
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (isUnavailable(error)) {
        onUnavailable();
        return;
      }
      setStatus(error instanceof GateProblem && error.status === 422
        ? 'The server could not validate these thresholds. Check the selected behaviors and scores.'
        : simulate ? 'Submission could not be confirmed. Run simulation again to recover the same comparison.'
          : 'Thresholds could not be checked. Try again.');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setAction(null);
      }
    }
  }

  return <form ref={form} className={styles.thresholdForm} onSubmit={(event) => void check(event)}>
    {source.thresholds.map((threshold, index) => {
      const draft = drafts[index];
      const behavior = replayBehaviorLabels[threshold.behavior];
      const field = formId + '-' + index;
      const invalid = draft.included && parseExactScore(draft.exact, threshold) === null;
      const span = threshold.max - threshold.min;
      const pct = span > 0 ? Math.max(0, Math.min(100, ((draft.position - threshold.min) / span) * 100)) : 0;
      const sliderStyle = { '--range-pct': pct + '%' } as CSSProperties;
      return <fieldset className={styles.threshold} key={threshold.behavior}>
        <legend>{behavior}</legend>
        <label className={styles.included}><input type="checkbox" checked={draft.included}
          onChange={(event) => edit(index, { included: event.currentTarget.checked })} /> Include {behavior}</label>
        <div className={styles.inputs}>
          <div className={styles.sliderCol}>
            <label htmlFor={field + '-slider'} className={styles.controlLabel}>{behavior} threshold slider</label>
            <input id={field + '-slider'} className={styles.range} style={sliderStyle} type="range" min={threshold.min} max={threshold.max}
              step={threshold.step} value={draft.position} disabled={!draft.included} aria-describedby={field + '-bounds'}
              onChange={(event) => {
                const next = event.currentTarget.valueAsNumber;
                edit(index, { position: next, exact: next.toFixed(threshold.precision) });
              }} />
          </div>
          <div className={styles.exactCol}>
            <label htmlFor={field + '-exact'} className={styles.controlLabel}>{behavior} exact threshold</label>
            <input id={field + '-exact'} className={styles.exactInput} type="text" inputMode="decimal" value={draft.exact} maxLength={24}
              disabled={!draft.included} aria-describedby={field + '-bounds' + (invalid ? ' ' + field + '-error' : '')}
              aria-invalid={invalid || undefined} onChange={(event) => {
                const exact = event.currentTarget.value;
                const position = parseExactScore(exact, threshold);
                edit(index, position === null ? { exact } : { exact, position });
              }} />
          </div>
        </div>
        <p id={field + '-bounds'} className={styles.bounds}>Score {bounds(threshold)}</p>
        {invalid && <p id={field + '-error'} className={styles.invalid}>Enter a score from {bounds(threshold)}</p>}
      </fieldset>;
    })}
    <div className={styles.actionsRow}>
      <MagneticButton type="submit" value="check" className={styles.secondaryAction} disabled={busy}>
        {action === 'check' ? 'Checking thresholds…' : 'Check thresholds'}
      </MagneticButton>
      <ShimmerButton type="submit" value="run" className={styles.primaryAction} disabled={busy}>
        {action === 'run' ? 'Submitting simulation…' : 'Run simulation'}
      </ShimmerButton>
      <span aria-hidden="true"><CompactArcLoader active={busy} label={action === 'run' ? 'Submitting simulation' : 'Checking thresholds'} /></span>
      <p className={styles.actionHint}>RAFIQ replays retained measurements from this session and saves a separate comparison.</p>
    </div>
    <div className={styles.statusRow}>
      <p role="status">{status}</p>
    </div>
  </form>;
}
