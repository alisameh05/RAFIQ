'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Fragment, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  AnimatedDisclosure, Badge, Banner, BorderBeamCard, CompactArcLoader, DataTable,
  FaceScannerLoader, MagneticButton, ShimmerButton, Skeleton, SpotlightCard, StaggerList,
} from '../pen';
import { canRetryRead, GateProblem, retryAfterTime, type GateDownload, type GateRequest } from './session-contract';
import { studyAggregateName } from './study-export-contract';
import './experiment-studio.css';

const base = '/analysis/studio';
const studio = '/account/studio';
const minimum = 10;
const formatSigned = (value: number) => value > 0 ? '+' + value : String(value);
const studyMethods = {
  pairedPermutation: {
    label: 'Two-sided paired permutation test',
    design: 'Paired',
    unit: 'One participant measured in both conditions',
    outcome: 'Compare the mean of each participant’s incident rate in the second condition minus their rate in the first condition.',
    requirement: `Inference requires at least ${minimum} complete eligible pairs.`,
    interval: '95% paired bootstrap percentile interval · 10,000 draws · Seed 20261120.',
    seed: 'Seed 20261120',
  },
  fishersExact: {
    label: 'Two-sided Fisher’s exact test',
    design: 'Independent groups',
    unit: 'One participant in a single group',
    outcome: 'Compare the share of participants with at least one incident. Each group has different participants.',
    requirement: `Inference requires at least ${minimum} eligible participants per arm.`,
    interval: '95% Wilson interval for each arm’s proportion.',
    seed: null,
  },
};
const formatPercent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 6 }).format;
type StudyMethod = keyof typeof studyMethods;

type Condition = { conditionId: string; label: string };
type Dataset = {
  datasetId: string;
  version: string;
  name: string;
  conditions: Condition[];
  methods: [StudyMethod];
};
type StudyInput = {
  datasetId: string;
  version: string;
  method: StudyMethod;
  conditionIds: [string, string];
};
type AcceptedInputs = StudyInput & {
  datasetName: string;
  conditions: [Condition, Condition];
  methodVersion: string;
  analysisVersion: string;
};
type Interval = { lower: number; upper: number };
type Group = {
  conditionId: string;
  incidentParticipants?: number | null;
  interval?: Interval | null;
  measure: { status: 'available'; value: number; sampleSize: number }
    | { status: 'suppressed'; value: null; sampleSize: null };
};
type PairedInference = {
  estimate: { value: number; sampleSize: number };
  interval: Interval;
  pValue: number;
};
type StudyRun = {
  job: { jobId: string; state: 'queued' | 'processing' | 'ready' | 'failed' };
  acceptedInputs: AcceptedInputs;
  createdAt: string;
  retryable: boolean;
  result: {
    groups: Group[];
    inference: PairedInference | { pValue: number } | null;
    limitations: string[];
    provenance: { inputRevision: string };
    exportAvailable?: boolean;
  } | null;
};
type Page<T> = { items: T[]; nextCursor: string | null };
type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error'; retryable: boolean };
const statusLabel = { queued: 'Queued', processing: 'Processing', ready: 'Ready', failed: 'Failed' };

function jobTone(state: StudyRun['job']['state']): 'lime' | 'info' | 'warning' {
  if (state === 'ready') return 'lime';
  if (state === 'failed') return 'warning';
  return 'info';
}

function JobIcon({ state }: { state: StudyRun['job']['state'] }) {
  if (state === 'ready') {
    return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" /><path d="m9 12 2 2 4-4" />
    </svg>;
  }
  if (state === 'failed') {
    return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" />
    </svg>;
  }
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" />
  </svg>;
}

function SelectChevron() {
  return <svg className="studio-select-chevron" aria-hidden="true" width="17" height="17" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m6 9 6 6 6-6" />
  </svg>;
}

function useStudyPages<T>(path: string, active: boolean, request: GateRequest) {
  const [load, setLoad] = useState<Load<Page<T>>>({ state: 'loading' });
  const [query, setQuery] = useState<{ cursor?: string }>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const latestRequest = useEffectEvent(request);

  useEffect(() => {
    if (!active) return;
    const control = new AbortController();
    const url = query.cursor ? path + '?' + new URLSearchParams({ cursor: query.cursor }) : path;
    async function read() {
      try {
        const page = await latestRequest(url, control.signal) as Page<T>;
        if (!control.signal.aborted) {
          setLoad((prior) => ({ state: 'ready', value: {
            items: query.cursor && prior.state === 'ready' ? [...prior.value.items, ...page.items] : page.items,
            nextCursor: page.nextCursor,
          } }));
        }
      } catch (error) {
        if (!control.signal.aborted) setLoad({ state: 'error', retryable: canRetryRead(error) });
      } finally {
        if (!control.signal.aborted) setLoadingMore(false);
      }
    }
    void read();
    return () => control.abort();
  }, [active, query, path]);

  return {
    load, loadingMore,
    more: () => {
      if (load.state === 'ready' && load.value.nextCursor) {
        setLoadingMore(true);
        setQuery({ cursor: load.value.nextCursor });
      }
    },
    reload: () => {
      setLoad({ state: 'loading' });
      setQuery({});
    },
  };
}

function pageFailure(retryable: boolean, kind: 'datasets' | 'history', retry: () => void) {
  return <div className="studio-banner">
    <Banner warning>{kind === 'datasets' ? 'Study datasets are unavailable.' : 'Saved studies are unavailable.'}</Banner>
    {retryable && <div className="studio-actions">
      <MagneticButton className="studio-secondary-action" onClick={retry}>Retry {kind}</MagneticButton>
    </div>}
  </div>;
}

function formatDate(iso: string) {
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
    .format(new Date(iso)) + ' UTC';
}

export function ExperimentStudio({ active, request, download }: { active: boolean; request: GateRequest; download: GateDownload }) {
  const params = useSearchParams();
  const router = useRouter();
  const resultId = params.get('studyId');
  const setup = resultId === null;
  const catalog = useStudyPages<Dataset>(base + '/datasets', active && setup, request);
  const history = useStudyPages<StudyRun>(base + '/runs', active && setup, request);
  const [datasetId, setDatasetId] = useState('');
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [message, setMessage] = useState('');
  const [operation, setOperation] = useState<'submit' | 'restore' | null>(null);
  const submitting = operation !== null;
  const sending = useRef<AbortController | null>(null);
  const submission = useRef<{ input: string; key: string } | null>(null);
  const origin = useRef<{ id: string; scroll: number } | null>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const [replacement, setReplacement] = useState<StudyRun | null>(null);
  const dataset = catalog.load.state === 'ready'
    ? catalog.load.value.items.find((item) => item.datasetId === datasetId) : undefined;
  const duplicates = Boolean(first && second && first === second);
  const method = dataset ? studyMethods[dataset.methods[0]] : undefined;

  useEffect(() => {
    if (!active) return;
    return () => {
      sending.current?.abort();
    };
  }, [active]);

  useEffect(() => {
    if (!setup || !active || !origin.current || history.load.state === 'loading') return;
    const prior = origin.current;
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(prior.id) ?? document.getElementById('study-dataset');
      target?.focus({ preventScroll: true });
      window.scrollTo(0, prior.scroll);
      origin.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, history.load.state, setup]);

  function open(id: string, focus: string) {
    origin.current = { id: focus, scroll: window.scrollY };
    router.push(studio + '?' + new URLSearchParams({ studyId: id }), { scroll: false });
  }

  async function submit() {
    if (!active || !dataset || !first || !second || duplicates || sending.current) return;
    const body: StudyInput = { datasetId: dataset.datasetId, version: dataset.version,
      method: dataset.methods[0], conditionIds: [first, second] };
    const input = JSON.stringify(body);
    const prior = submission.current;
    const key = prior?.input === input ? prior.key : crypto.randomUUID();
    submission.current = { input, key };
    const control = new AbortController();
    sending.current = control;
    setOperation('submit');
    setMessage('');
    try {
      const run = await request(base + '/runs', control.signal, 'POST', body, { idempotencyKey: key }) as StudyRun;
      if (control.signal.aborted) return;
      submission.current = null;
      open(run.job.jobId, 'study-submit');
    } catch (error) {
      if (control.signal.aborted) return;
      if (error instanceof GateProblem && error.status === 404) {
        setMessage('This dataset revision is unavailable. Choose an eligible dataset.');
        catalog.reload();
      } else if (error instanceof GateProblem && (error.status === 409 || error.status === 422)) {
        setMessage(error.code === 'invalid_study_method'
          ? 'The study method is unavailable for this dataset. Choose an eligible dataset.'
          : 'Check the dataset and choose two distinct supported conditions.');
        submission.current = null;
      } else {
        setMessage('The submission could not be confirmed. Run study again to check the same request.');
      }
    } finally {
      if (sending.current === control) {
        sending.current = null;
        setOperation(null);
      }
    }
  }

  async function loadSetup(run: StudyRun) {
    if (!active || sending.current) return;
    const control = new AbortController();
    sending.current = control;
    setOperation('restore');
    setMessage('Checking saved setup…');
    try {
      const current = await request(base + '/runs/' + encodeURIComponent(run.job.jobId), control.signal) as StudyRun;
      if (control.signal.aborted) return;
      const saved = current.acceptedInputs;
      if (catalog.load.state !== 'ready' || !catalog.load.value.items.some(
        (item) => item.datasetId === saved.datasetId && item.version === saved.version && item.methods.includes(saved.method)
          && saved.conditionIds.every((id) => item.conditions.some((condition) => condition.conditionId === id)),
      )) {
        setMessage('This saved setup is unavailable.');
        return;
      }
      setDatasetId(saved.datasetId);
      setFirst(saved.conditionIds[0]);
      setSecond(saved.conditionIds[1]);
      setMessage('Saved setup loaded.');
      window.requestAnimationFrame(() => document.getElementById('study-dataset')?.focus());
    } catch (error) {
      if (control.signal.aborted) return;
      setMessage(canRetryRead(error) ? 'Couldn’t check the saved setup. Try again.' : 'This saved setup is unavailable.');
    } finally {
      if (sending.current === control) {
        sending.current = null;
        setOperation(null);
      }
    }
  }

  function requestSavedSetup(run: StudyRun) {
    if (datasetId && (datasetId !== run.acceptedInputs.datasetId || first !== run.acceptedInputs.conditionIds[0]
      || second !== run.acceptedInputs.conditionIds[1])) {
      setReplacement(run);
      confirmation.current?.showModal();
    } else {
      void loadSetup(run);
    }
  }

  if (!active) return <p role="status">Checking study access…</p>;
  if (!setup) return <StudyResult key={resultId} id={resultId} request={request} download={download} back={() => {
    history.reload();
    router.push(studio, { scroll: false });
  }} />;

  return <div className="studio-shell">
    <p className="studio-subtitle">Compare two conditions in an approved study dataset.</p>
    <hr className="studio-divider" />
    <div className="studio-workspace">
      <section aria-labelledby="study-setup-heading">
        <h2 id="study-setup-heading" className="studio-section-heading">Study setup</h2>
        <p role="status" className="studio-status-message">{message}</p>
        {catalog.load.state === 'loading' && <div className="studio-skeletons">
          <p role="status">Loading study datasets…</p>
          <Skeleton className="studio-skeleton-line" />
          <Skeleton className="studio-skeleton-short" />
        </div>}
        {catalog.load.state === 'error' && pageFailure(catalog.load.retryable, 'datasets', catalog.reload)}
        {catalog.load.state === 'ready' && (catalog.load.value.items.length ? (
          <form className="studio-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            <label htmlFor="study-dataset">Dataset</label>
            <div className="studio-select-wrap">
              <select id="study-dataset" value={datasetId} disabled={submitting} onChange={(event) => {
                setDatasetId(event.target.value);
                setFirst('');
                setSecond('');
                setMessage(event.target.value ? 'Choose both conditions for this dataset.' : '');
              }}>
                <option value="">Choose a dataset</option>
                {catalog.load.value.items.map((item) => <option key={item.datasetId} value={item.datasetId}>
                  {item.name}
                </option>)}
              </select>
              <SelectChevron />
            </div>
            {dataset && method && <>
              <div className="studio-meta-bar">
                <div className="studio-badges">
                  <Badge tone="info">{method.design}</Badge>
                  <Badge tone="neutral">{dataset.version}</Badge>
                  {method.seed && <Badge tone="neutral">{method.seed}</Badge>}
                </div>
                <dl className="studio-facts">
                  <div><dt>Dataset revision</dt><dd>{dataset.version}</dd></div>
                  <div><dt>Design</dt><dd>{method.design} · Synthetic fixture</dd></div>
                  <div><dt>Observation unit</dt><dd>{method.unit}</dd></div>
                </dl>
              </div>
              <fieldset aria-describedby={duplicates ? 'study-condition-error' : undefined} disabled={submitting}>
                <legend>{dataset.methods[0] === 'fishersExact' ? 'Study arms in comparison order' : 'Conditions in comparison order'}</legend>
                <div className="studio-conditions">
                  <label>First condition
                    <span className="studio-select-wrap">
                      <select value={first} onChange={(event) => { setFirst(event.target.value); setMessage(''); }}>
                        <option value="">Choose first condition</option>
                        {dataset.conditions.map((condition) => <option key={condition.conditionId} value={condition.conditionId}>
                          {condition.label}
                        </option>)}
                      </select>
                      <SelectChevron />
                    </span>
                  </label>
                  <label>Second condition
                    <span className="studio-select-wrap">
                      <select value={second} onChange={(event) => { setSecond(event.target.value); setMessage(''); }}>
                        <option value="">Choose second condition</option>
                        {dataset.conditions.map((condition) => <option key={condition.conditionId} value={condition.conditionId}>
                          {condition.label}
                        </option>)}
                      </select>
                      <SelectChevron />
                    </span>
                  </label>
                </div>
                {duplicates && <Banner warning id="study-condition-error">Choose two distinct conditions.</Banner>}
              </fieldset>
              <hr className="studio-divider" />
              <div className="studio-outcome">
                <p>{method.outcome}</p>
                <div className="studio-badges">
                  <Badge tone="neutral">Exploratory · α = 0.05</Badge>
                </div>
                <MethodDetails method={dataset.methods[0]} />
              </div>
            </>}
            <div className="studio-actions">
              <ShimmerButton type="submit" className="studio-primary-action" id="study-submit"
                disabled={!dataset || !first || !second || duplicates || submitting}>
                {operation === 'submit' ? 'Submitting…' : 'Run study'}
              </ShimmerButton>
              <CompactArcLoader active={submitting} label={operation === 'submit' ? 'Submitting study' : 'Loading saved setup'} />
            </div>
          </form>
        ) : <p className="studio-status-message">No study datasets are available.</p>)}
        {catalog.load.state === 'ready' && catalog.load.value.nextCursor && <div className="studio-actions">
          <MagneticButton className="studio-secondary-action" onClick={catalog.more} disabled={catalog.loadingMore}>
            Load more datasets
          </MagneticButton>
          <CompactArcLoader active={catalog.loadingMore} label="Loading more datasets" />
        </div>}
      </section>

      <section aria-labelledby="study-history-heading">
        <SpotlightCard className="studio-history-panel">
          <h2 id="study-history-heading" className="studio-section-heading">Saved studies</h2>
          {history.load.state === 'loading' && <div className="studio-skeletons">
            <p role="status">Loading saved studies…</p>
            <Skeleton className="studio-skeleton-line" />
            <Skeleton className="studio-skeleton-short" />
          </div>}
          {history.load.state === 'error' && pageFailure(history.load.retryable, 'history', history.reload)}
          {history.load.state === 'ready' && (history.load.value.items.length
            ? <StaggerList className="studio-history">{history.load.value.items.map((run) => {
              const id = 'study-open-' + run.job.jobId;
              return <div key={run.job.jobId} className="studio-history-item">
                <h3>{run.acceptedInputs.datasetName}</h3>
                <p>{run.acceptedInputs.version} · {run.acceptedInputs.conditions.map((condition) => condition.label).join(' → ')}</p>
                <p>{studyMethods[run.acceptedInputs.method].label} · {formatDate(run.createdAt)}</p>
                <div className="studio-badges">
                  <Badge tone={jobTone(run.job.state)}>
                    <JobIcon state={run.job.state} />{statusLabel[run.job.state]}
                  </Badge>
                </div>
                <div className="studio-actions">
                  <MagneticButton id={id} className="studio-secondary-action" onClick={() => open(run.job.jobId, id)} disabled={submitting}>
                    Open study
                  </MagneticButton>
                  <MagneticButton className="studio-secondary-action" onClick={() => requestSavedSetup(run)} disabled={submitting}>
                    Use saved setup
                  </MagneticButton>
                </div>
              </div>;
            })}</StaggerList> : <p className="studio-status-message">No saved studies.</p>)}
          {history.load.state === 'ready' && history.load.value.nextCursor && <div className="studio-actions">
            <MagneticButton className="studio-secondary-action" onClick={history.more} disabled={history.loadingMore}>
              Load more studies
            </MagneticButton>
            <CompactArcLoader active={history.loadingMore} label="Loading more studies" />
          </div>}
        </SpotlightCard>
      </section>
    </div>

    <dialog ref={confirmation} className="studio-dialog" aria-labelledby="study-replace">
      <h2 id="study-replace">Replace your current setup?</h2>
      <div className="studio-actions">
        <MagneticButton className="studio-secondary-action" onClick={() => confirmation.current?.close()}>Keep editing</MagneticButton>
        <ShimmerButton className="studio-primary-action" onClick={() => {
          confirmation.current?.close();
          if (replacement) void loadSetup(replacement);
        }}>Replace with saved setup</ShimmerButton>
      </div>
    </dialog>
  </div>;
}

// Reusable Pen RcI4y (D15-C01 · Method details disclosure) shared by D14 & D15.
function MethodDetails({ method, run }: { method: StudyMethod; run?: StudyRun }) {
  const details = studyMethods[method];
  return <AnimatedDisclosure key={method} label="Method details" chevron
    triggerClassName="studio-disclosure-trigger" panelClassName="studio-disclosure-panel">
    <p>{details.label}. {details.requirement}</p>
    <p>{details.interval}</p>
    {run && <>
      <p>Method version {run.acceptedInputs.methodVersion} · Analysis version {run.acceptedInputs.analysisVersion}</p>
      {run.result && <p className="studio-revision">Input revision {run.result.provenance.inputRevision}</p>}
    </>}
  </AnimatedDisclosure>;
}

function StudyResult({ id, request, download, back }: {
  id: string; request: GateRequest; download: GateDownload; back: () => void;
}) {
  const [load, setLoad] = useState<Load<StudyRun>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [retryCompute, setRetryCompute] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const latestRequest = useEffectEvent(request);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEffect(() => {
    let timer = 0;
    const control = new AbortController();
    const path = base + '/runs/' + encodeURIComponent(id);
    async function read(retry: boolean) {
      try {
        let wait = 2000;
        const run = await latestRequest(retry ? path + '/retry' : path, control.signal, retry ? 'POST' : 'GET',
          undefined, { onRetryAfter: (value) => { wait = Math.max(1000, retryAfterTime(value) - Date.now()); } }) as StudyRun;
        if (control.signal.aborted) return;
        setLoad({ state: 'ready', value: run });
        if (run.job.state === 'queued' || run.job.state === 'processing') {
          timer = window.setTimeout(() => void read(false), wait);
        }
      } catch (error) {
        if (!control.signal.aborted) setLoad({ state: 'error', retryable: canRetryRead(error) });
      }
    }
    if (id && /^[0-9a-f-]{36}$/i.test(id)) void read(retryCompute);
    else timer = window.setTimeout(() => setLoad({ state: 'error', retryable: false }), 0);
    return () => {
      window.clearTimeout(timer);
      control.abort();
    };
  }, [attempt, id, retryCompute]);

  function reload(retry: boolean) {
    setLoad({ state: 'loading' });
    setRetryCompute(retry);
    setAttempt((value) => value + 1);
  }

  const run = load.state === 'ready' ? load.value : null;
  const method = run ? studyMethods[run.acceptedInputs.method] : null;
  const pendingJob = run?.job.state === 'queued' || run?.job.state === 'processing';

  return <section aria-labelledby="study-result-heading" className="studio-result">
    <div className="studio-result-header">
      <button type="button" className="studio-back-button" onClick={back}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m12 19-7-7 7-7M19 12H5" />
        </svg>Back to Experiment Studio
      </button>
      {run && <div className="studio-status-line">
        <Badge tone={jobTone(run.job.state)}>
          <JobIcon state={run.job.state} />
          <span role="status">{statusLabel[run.job.state]}</span>
        </Badge>
      </div>}
      <h2 id="study-result-heading" ref={heading} tabIndex={-1} className="studio-result-heading">Study result</h2>
    </div>

    {load.state === 'loading' && <SpotlightCard className="studio-provenance-card">
      <div className="studio-skeletons">
        <p role="status">Loading result…</p>
        <Skeleton className="studio-skeleton-line" />
        <Skeleton className="studio-skeleton-short" />
      </div>
    </SpotlightCard>}

    {load.state === 'error' && <div className="studio-banner">
      <Banner warning>{load.retryable ? 'Couldn’t read the study result.' : 'This study is unavailable.'}</Banner>
      {load.retryable && <div className="studio-actions">
        <MagneticButton className="studio-secondary-action" onClick={() => reload(false)}>Retry result read</MagneticButton>
      </div>}
    </div>}

    {run && method && <>
      {pendingJob && <div className="studio-loader-box">
        <FaceScannerLoader active label="Running study calculation" />
        <div className="studio-loader-copy">
          <strong>{run.job.state === 'queued' ? 'Study queued for R worker' : 'Computing study statistics'}</strong>
          <p>Validating eligibility, disclosure rules, and exact intervals from the immutable dataset snapshot.</p>
        </div>
      </div>}

      <SpotlightCard className="studio-provenance-card">
        <h3 className="studio-dataset-title">{run.acceptedInputs.datasetName}</h3>
        <div className="studio-badges">
          <Badge tone="info">{method.design}</Badge>
          <Badge tone="neutral">Synthetic fixture</Badge>
          <Badge tone="neutral">{run.acceptedInputs.analysisVersion}</Badge>
          {method.seed && <Badge tone="neutral">{method.seed}</Badge>}
        </div>
        <dl className="studio-facts">
          <div><dt>Dataset</dt><dd>{run.acceptedInputs.datasetName} · {run.acceptedInputs.version}</dd></div>
          <div><dt>Design</dt><dd>{method.design} · Synthetic fixture</dd></div>
          <div><dt>Observation unit</dt><dd>{method.unit}</dd></div>
          <div><dt>Analysis version</dt><dd>{run.acceptedInputs.analysisVersion}</dd></div>
          <div><dt>Comparison</dt><dd>{run.acceptedInputs.method === 'fishersExact'
            ? run.acceptedInputs.conditions.map((condition) => condition.label).join(' → ')
            : run.acceptedInputs.conditions[1].label + ' minus ' + run.acceptedInputs.conditions[0].label}</dd></div>
        </dl>
        <hr className="studio-divider" />
        <p className="studio-method-summary">{method.label} · Exploratory · α = 0.05</p>
      </SpotlightCard>

      {run.job.state === 'failed' && <Banner warning role="note" className="studio-banner">
        <p>The calculation was unavailable.</p>
        {run.retryable && <div className="studio-actions">
          <ShimmerButton className="studio-primary-action" onClick={() => reload(true)}>Retry calculation</ShimmerButton>
        </div>}
      </Banner>}
      {run.job.state !== 'failed' && run.retryable && <div className="studio-actions">
        <ShimmerButton className="studio-primary-action" onClick={() => reload(true)}>Retry calculation</ShimmerButton>
      </div>}

      {run.result && <StudyEvidence run={run} />}
      <MethodDetails method={run.acceptedInputs.method} run={run} />
      {run.job.state === 'ready' && run.result && <StudyExport key={run.job.jobId} run={run} download={download}
        onStudyUnavailable={() => { setLoad({ state: 'error', retryable: false }); }} />}
    </>}
  </section>;
}

type ExportState = 'idle' | 'working' | 'started' | 'failed' | 'withheld' | 'notReady' | 'formatPending';

function StudyExport({ run, download, onStudyUnavailable }: {
  run: StudyRun; download: GateDownload; onStudyUnavailable: () => void;
}) {
  const [state, setState] = useState<ExportState>('idle');
  const sending = useRef<AbortController | null>(null);
  const jobId = run.job.jobId;
  const available = run.result?.exportAvailable === true && state !== 'formatPending';

  useEffect(() => () => sending.current?.abort(), []);

  async function save() {
    if (!available || sending.current) return;
    const control = new AbortController();
    sending.current = control;
    setState('working');
    try {
      // The server rechecks owner, source, approval and disclosure for this exact release.
      const file = await download(base + '/runs/' + encodeURIComponent(jobId) + '/export', control.signal);
      if (control.signal.aborted) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = url;
      link.download = studyAggregateName(jobId);
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setState('started');
    } catch (error) {
      if (control.signal.aborted) return;
      if (error instanceof GateProblem && ['authentication_required', 'verification_required',
        'account_restricted', 'controlled_use_required'].includes(error.code)) return;
      if (error instanceof GateProblem && error.status === 404) onStudyUnavailable();
      else if (error instanceof GateProblem && error.code === 'study_export_unavailable') setState('formatPending');
      else if (error instanceof GateProblem && error.code === 'study_export_withheld') setState('withheld');
      else if (error instanceof GateProblem && error.code === 'study_export_not_ready') setState('notReady');
      else setState('failed');
    } finally {
      if (sending.current === control) sending.current = null;
    }
  }

  const messages: Record<ExportState, string> = {
    idle: '',
    working: 'Preparing download…',
    started: 'Download started.',
    failed: 'The download couldn’t be prepared. Try again.',
    withheld: 'This aggregate can’t be released. It isn’t available for download.',
    notReady: 'This result isn’t ready to download.',
    formatPending: 'Aggregate downloads aren’t available yet.',
  };
  const blocked = !available || state === 'withheld' || state === 'notReady';
  const message = !available ? 'Aggregate downloads aren’t available yet.' : messages[state];
  return <div className="studio-export-block">
    <div className="studio-export-row">
      <button type="button" id="study-export" className="studio-export-btn"
        aria-disabled={state === 'working' || blocked}
        aria-describedby="study-export-status" onClick={() => { if (!blocked) void save(); }}>
        Export aggregate
      </button>
      <CompactArcLoader active={state === 'working'} label="Preparing aggregate export" />
    </div>
    <p id="study-export-status" className="studio-export-status" role="status">{message}</p>
  </div>;
}

function StudyEvidence({ run }: { run: StudyRun }) {
  const result = run.result!;
  const method = run.acceptedInputs.method;
  const independent = method === 'fishersExact';
  const inference = result.inference;
  const paired = inference && 'estimate' in inference ? inference : null;
  const groups = result.groups.map((group) => ({
    ...group,
    label: run.acceptedInputs.conditions.find((condition) => condition.conditionId === group.conditionId)!.label,
  }));
  const hasSuppressed = groups.some((group) => group.measure.status === 'suppressed');

  return <>
    {paired && <BorderBeamCard className="studio-plot-card"><IntervalPlot inference={paired} /></BorderBeamCard>}
    {independent && inference && <BorderBeamCard className="studio-plot-card"><ProportionPlot groups={groups} /></BorderBeamCard>}
    {!inference && <Banner tone="warning" role="note" className="studio-banner">
      <p>{studyMethods[method].requirement} Available descriptive evidence appears below.</p>
    </Banner>}
    {hasSuppressed && <Banner tone="warning" role="note" className="studio-banner">
      <p>Disclosure protection active: groups below the 10-participant minimum are redacted to protect participant privacy.</p>
    </Banner>}
    <DataTable caption="Study evidence" regionLabel="Exact study values" className="studio-table"
      columns={['Measure', 'Exact value', 'Sample']}>
      {groups.map(({ conditionId, label, measure, interval, incidentParticipants }) => (
        <Fragment key={conditionId}>
          <tr>
            <th scope="row">{label}{independent ? ' with at least one incident' : ' mean participant incident rate'}</th>
            <td>{measure.status === 'suppressed' ? 'Hidden to protect participant privacy.'
              : independent ? formatPercent(measure.value) : measure.value + ' incidents per monitored hour'}</td>
            <td>{measure.status === 'suppressed' ? 'Hidden' : independent
              ? `${incidentParticipants} of ${measure.sampleSize} participants` : measure.sampleSize + ' participants'}</td>
          </tr>
          {independent && inference && interval && measure.status === 'available' &&
            <tr>
              <th scope="row">{label} 95% Wilson interval</th>
              <td>{formatPercent(interval.lower)} to {formatPercent(interval.upper)}</td>
              <td>{measure.sampleSize} participants</td>
            </tr>}
        </Fragment>
      ))}
      {paired && <>
        <tr><th scope="row">Mean paired difference</th>
          <td>{formatSigned(paired.estimate.value)} incidents per monitored hour</td>
          <td>{paired.estimate.sampleSize} complete pairs</td></tr>
        <tr><th scope="row">95% paired bootstrap interval</th>
          <td>{formatSigned(paired.interval.lower)} to {formatSigned(paired.interval.upper)}</td>
          <td>{paired.estimate.sampleSize} complete pairs</td></tr>
        <tr><th scope="row">Permutation test p-value</th><td>{paired.pValue}</td>
          <td>{paired.estimate.sampleSize} complete pairs</td></tr>
      </>}
      {independent && inference && <tr>
        <th scope="row">Fisher’s exact test p-value</th><td>{inference.pValue}</td><td>Both arms</td>
      </tr>}
    </DataTable>
    {result.limitations.length > 0 && <ul className="studio-limitations">
      {result.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
    </ul>}
  </>;
}

function ProportionPlot({ groups }: { groups: (Group & { label: string })[] }) {
  return <figure className="studio-plot">
    <figcaption>Participants with at least one incident · 95% Wilson intervals</figcaption>
    {groups.map(({ conditionId, label, measure, interval, incidentParticipants }) => {
      if (measure.status !== 'available' || !interval) return null;
      const estimate = formatPercent(measure.value);
      const bounds = `${formatPercent(interval.lower)} to ${formatPercent(interval.upper)}`;
      return <div key={conditionId} role="img"
        aria-label={`${label}, ${estimate}, ${incidentParticipants} of ${measure.sampleSize} participants; 95% Wilson interval ${bounds}`}>
        <p className="studio-plot-arm-label" aria-hidden="true">{label} · {estimate} · {bounds}</p>
        <div className="studio-plot-axis" aria-hidden="true">
          <div className="studio-plot-interval" style={{
            left: formatPercent(interval.lower), width: formatPercent(interval.upper - interval.lower),
          }} />
          <div className="studio-plot-estimate" style={{ left: estimate }} />
        </div>
      </div>;
    })}
    <div className="studio-plot-labels" aria-hidden="true"><span>0%</span><span>50%</span><span>100%</span></div>
  </figure>;
}

function IntervalPlot({ inference }: { inference: PairedInference }) {
  const { interval, estimate } = inference;
  const bound = Math.max(1, Math.abs(interval.lower), Math.abs(interval.upper), Math.abs(estimate.value)) * 1.125;
  const position = (value: number) => (value / bound + 1) * 50;
  const lower = formatSigned(interval.lower);
  const upper = formatSigned(interval.upper);
  const effect = formatSigned(estimate.value);
  return <figure className="studio-plot" role="img"
    aria-label={effect + ' incidents per monitored hour; 95% paired bootstrap interval ' + lower + ' to ' + upper}>
    <figcaption>Mean paired difference · incidents per monitored hour</figcaption>
    <div className="studio-plot-axis" aria-hidden="true">
      <div className="studio-plot-zero" />
      <div className="studio-plot-interval" style={{ left: position(interval.lower) + '%',
        width: (position(interval.upper) - position(interval.lower)) + '%' }} />
      <div className="studio-plot-estimate" style={{ left: position(estimate.value) + '%' }} />
    </div>
    <div className="studio-plot-labels" aria-hidden="true">
      <span>{formatSigned(-bound)}</span><span>0</span><span>{formatSigned(bound)}</span>
    </div>
  </figure>;
}
