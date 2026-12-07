'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { canRetryRead, GateProblem, retryAfterTime, type GateRequest } from './session-contract';
import './experiment-studio.css';

const base = '/analysis/studio';
const studio = '/account/studio';
const minimum = 10;
const formatSigned = (value: number) => value > 0 ? '+' + value : String(value);
const method = 'Two-sided paired permutation test';
const pairUnit = 'One participant measured in both conditions';

type Condition = { conditionId: string; label: string };
type Dataset = {
  datasetId: string;
  version: string;
  name: string;
  conditions: Condition[];
};
type StudyInput = {
  datasetId: string;
  version: string;
  method: 'pairedPermutation';
  conditionIds: [string, string];
};
type AcceptedInputs = StudyInput & {
  datasetName: string;
  conditions: [Condition, Condition];
  methodVersion: string;
  analysisVersion: string;
};
type Group = {
  conditionId: string;
  measure: { status: 'available'; value: number; sampleSize: number }
    | { status: 'suppressed'; value: null; sampleSize: null };
};
type Inference = {
  estimate: { value: number; sampleSize: number };
  interval: { lower: number; upper: number };
  pValue: number;
};
type StudyRun = {
  job: { jobId: string; state: 'queued' | 'processing' | 'ready' | 'failed' };
  acceptedInputs: AcceptedInputs;
  createdAt: string;
  retryable: boolean;
  result: {
    groups: Group[];
    inference: Inference | null;
    limitations: string[];
    provenance: { inputRevision: string };
  } | null;
};
type Page<T> = { items: T[]; nextCursor: string | null };
type Load<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error'; retryable: boolean };
const statusLabel = { queued: 'Queued', processing: 'Processing', ready: 'Ready', failed: 'Failed' };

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
  return <div>
    <p role="alert">{kind === 'datasets' ? 'Study datasets are unavailable.' : 'Saved studies are unavailable.'}</p>
    {retryable && <button type="button" onClick={retry}>Retry {kind}</button>}
  </div>;
}

function formatDate(iso: string) {
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
    .format(new Date(iso)) + ' UTC';
}

export function ExperimentStudio({ active, request }: { active: boolean; request: GateRequest }) {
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
  const [submitting, setSubmitting] = useState(false);
  const sending = useRef<AbortController | null>(null);
  const submission = useRef<{ input: string; key: string } | null>(null);
  const origin = useRef<{ id: string; scroll: number } | null>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const [replacement, setReplacement] = useState<StudyRun | null>(null);
  const dataset = catalog.load.state === 'ready'
    ? catalog.load.value.items.find((item) => item.datasetId === datasetId) : undefined;
  const duplicates = Boolean(first && second && first === second);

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
      method: 'pairedPermutation', conditionIds: [first, second] };
    const input = JSON.stringify(body);
    const prior = submission.current;
    const key = prior?.input === input ? prior.key : crypto.randomUUID();
    submission.current = { input, key };
    const control = new AbortController();
    sending.current = control;
    setSubmitting(true);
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
        setMessage('Check the dataset and choose two distinct supported conditions.');
        submission.current = null;
      } else {
        setMessage('The submission could not be confirmed. Run study again to check the same request.');
      }
    } finally {
      if (sending.current === control) {
        sending.current = null;
        setSubmitting(false);
      }
    }
  }

  function loadSetup(run: StudyRun) {
    const saved = run.acceptedInputs;
    if (catalog.load.state !== 'ready' || !catalog.load.value.items.some(
      (item) => item.datasetId === saved.datasetId && item.version === saved.version
        && saved.conditionIds.every((id) => item.conditions.some((condition) => condition.conditionId === id)),
    )) {
      setMessage('This saved setup is unavailable.');
      return;
    }
    setDatasetId(saved.datasetId);
    setFirst(saved.conditionIds[0]);
    setSecond(saved.conditionIds[1]);
    setMessage('Saved setup loaded.');
    document.getElementById('study-dataset')?.focus();
  }

  function requestSavedSetup(run: StudyRun) {
    if (datasetId && (datasetId !== run.acceptedInputs.datasetId || first !== run.acceptedInputs.conditionIds[0]
      || second !== run.acceptedInputs.conditionIds[1])) {
      setReplacement(run);
      confirmation.current?.showModal();
    } else {
      loadSetup(run);
    }
  }

  if (!active) return <p role="status">Checking study access…</p>;
  if (!setup) return <StudyResult key={resultId} id={resultId} request={request} back={() => {
    history.reload();
    router.push(studio, { scroll: false });
  }} />;

  return <div className="studio-workspace">
    <section aria-labelledby="study-setup-heading">
      <h2 id="study-setup-heading">Study setup</h2>
      {catalog.load.state === 'loading' && <p role="status">Loading study datasets…</p>}
      {catalog.load.state === 'error' && pageFailure(catalog.load.retryable, 'datasets', catalog.reload)}
      {catalog.load.state === 'ready' && (catalog.load.value.items.length ? (
        <form className="studio-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label htmlFor="study-dataset">Dataset</label>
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
          {dataset && <>
            <dl className="studio-facts">
              <div><dt>Dataset revision</dt><dd>{dataset.version}</dd></div>
              <div><dt>Design</dt><dd>Paired · Synthetic fixture</dd></div>
              <div><dt>Observation unit</dt><dd>{pairUnit}</dd></div>
            </dl>
            <fieldset aria-describedby={duplicates ? 'study-condition-error' : undefined} disabled={submitting}>
              <legend>Conditions in comparison order</legend>
              <div className="studio-conditions">
                <label>First condition
                  <select value={first} onChange={(event) => { setFirst(event.target.value); setMessage(''); }}>
                    <option value="">Choose first condition</option>
                    {dataset.conditions.map((condition) => <option key={condition.conditionId} value={condition.conditionId}>
                      {condition.label}
                    </option>)}
                  </select>
                </label>
                <label>Second condition
                  <select value={second} onChange={(event) => { setSecond(event.target.value); setMessage(''); }}>
                    <option value="">Choose second condition</option>
                    {dataset.conditions.map((condition) => <option key={condition.conditionId} value={condition.conditionId}>
                      {condition.label}
                    </option>)}
                  </select>
                </label>
              </div>
              {duplicates && <p id="study-condition-error" role="alert">Choose two distinct conditions.</p>}
            </fieldset>
            <p>Compare each participant’s incident rate in the second condition minus their rate in the first condition.</p>
            <p>Exploratory · α = 0.05</p>
            <MethodDetails />
          </>}
          <button className="entry-action" id="study-submit" disabled={!dataset || !first || !second || duplicates || submitting}>
            {submitting ? 'Submitting…' : 'Run study'}
          </button>
        </form>
      ) : <p>No study datasets are available.</p>)}
      {catalog.load.state === 'ready' && catalog.load.value.nextCursor && <button type="button" onClick={catalog.more}
        disabled={catalog.loadingMore}>Load more datasets</button>}
      <p role="status">{message}</p>
    </section>
    <section aria-labelledby="study-history-heading">
      <h2 id="study-history-heading">Saved studies</h2>
      {history.load.state === 'loading' && <p role="status">Loading saved studies…</p>}
      {history.load.state === 'error' && pageFailure(history.load.retryable, 'history', history.reload)}
      {history.load.state === 'ready' && (history.load.value.items.length
        ? <ul className="studio-history">{history.load.value.items.map((run) => {
          const id = 'study-open-' + run.job.jobId;
          return <li key={run.job.jobId}>
            <h3>{run.acceptedInputs.datasetName}</h3>
            <p>{run.acceptedInputs.version} · {run.acceptedInputs.conditions.map((condition) => condition.label).join(' → ')}</p>
            <p>{method} · {formatDate(run.createdAt)}</p>
            <p>{statusLabel[run.job.state]}</p>
            <div className="studio-actions">
              <button id={id} type="button" onClick={() => open(run.job.jobId, id)} disabled={submitting}>Open study</button>
              <button type="button" onClick={() => requestSavedSetup(run)} disabled={submitting}>Use saved setup</button>
            </div>
          </li>;
        })}</ul> : <p>No saved studies.</p>)}
      {history.load.state === 'ready' && history.load.value.nextCursor && <button type="button" onClick={history.more}
        disabled={history.loadingMore}>Load more studies</button>}
    </section>
    <dialog ref={confirmation} className="studio-dialog" aria-labelledby="study-replace">
      <h2 id="study-replace">Replace your current setup?</h2>
      <div className="studio-actions">
        <button type="button" onClick={() => confirmation.current?.close()}>Keep editing</button>
        <button type="button" onClick={() => {
          confirmation.current?.close();
          if (replacement) loadSetup(replacement);
        }}>Replace with saved setup</button>
      </div>
    </dialog>
  </div>;
}

function MethodDetails({ run }: { run?: StudyRun }) {
  return <details>
    <summary>Method details</summary>
    <p>{method} of the mean within-participant rate difference. Inference requires at least {minimum} complete pairs.</p>
    <p>95% paired bootstrap percentile interval · 10,000 draws · Seed 20261120.</p>
    {run && <>
      <p>Method version {run.acceptedInputs.methodVersion} · Analysis version {run.acceptedInputs.analysisVersion}</p>
      {run.result && <p className="studio-revision">Input revision {run.result.provenance.inputRevision}</p>}
    </>}
  </details>;
}

function StudyResult({ id, request, back }: { id: string; request: GateRequest; back: () => void }) {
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
  return <section aria-labelledby="study-result-heading" className="studio-result">
    <button type="button" onClick={back}>Back to Experiment Studio</button>
    <h2 id="study-result-heading" ref={heading} tabIndex={-1}>Study result</h2>
    {load.state === 'loading' && <p role="status">Loading result…</p>}
    {load.state === 'error' && <>
      <p role="alert">{load.retryable ? 'Couldn’t read the study result.' : 'This study is unavailable.'}</p>
      {load.retryable && <button type="button" onClick={() => reload(false)}>Retry result read</button>}
    </>}
    {run && <>
      <p role="status">{statusLabel[run.job.state]}</p>
      <dl className="studio-facts">
        <div><dt>Dataset</dt><dd>{run.acceptedInputs.datasetName} · {run.acceptedInputs.version}</dd></div>
        <div><dt>Design</dt><dd>Paired · Synthetic fixture</dd></div>
        <div><dt>Observation unit</dt><dd>{pairUnit}</dd></div>
        <div><dt>Comparison</dt><dd>{run.acceptedInputs.conditions[1].label} minus {run.acceptedInputs.conditions[0].label}</dd></div>
      </dl>
      <p>{method} · Exploratory · α = 0.05</p>
      {run.job.state === 'failed' && <p>The calculation was unavailable.</p>}
      {run.retryable && <button type="button" onClick={() => reload(true)}>Retry calculation</button>}
      {run.result && <StudyEvidence run={run} />}
      <MethodDetails run={run} />
      {run.result && <p>Aggregate downloads aren’t available yet.</p>}
    </>}
  </section>;
}

function StudyEvidence({ run }: { run: StudyRun }) {
  const result = run.result!;
  const inference = result.inference;
  return <>
    {inference ? <IntervalPlot inference={inference} /> :
      <p>Inference requires at least {minimum} complete eligible pairs. Available descriptive evidence appears below.</p>}
    <div className="studio-table" role="region" aria-label="Exact study values" tabIndex={0}>
      <table>
        <caption>Study evidence</caption>
        <thead><tr><th scope="col">Measure</th><th scope="col">Exact value</th><th scope="col">Sample</th></tr></thead>
        <tbody>
          {result.groups.map((group) => <tr key={group.conditionId}>
            <th scope="row">{run.acceptedInputs.conditions.find((condition) => condition.conditionId === group.conditionId)?.label}
              {' mean participant incident rate'}</th>
            <td>{group.measure.status === 'suppressed' ? 'Hidden to protect participant privacy.'
              : group.measure.value + ' incidents per monitored hour'}</td>
            <td>{group.measure.status === 'available' ? group.measure.sampleSize + ' participants' : 'Hidden'}</td>
          </tr>)}
          {inference && <>
            <tr><th scope="row">Mean paired difference</th>
              <td>{formatSigned(inference.estimate.value)} incidents per monitored hour</td>
              <td>{inference.estimate.sampleSize} complete pairs</td></tr>
            <tr><th scope="row">95% paired bootstrap interval</th>
              <td>{formatSigned(inference.interval.lower)} to {formatSigned(inference.interval.upper)}</td>
              <td>{inference.estimate.sampleSize} complete pairs</td></tr>
            <tr><th scope="row">Permutation test p-value</th><td>{inference.pValue}</td>
              <td>{inference.estimate.sampleSize} complete pairs</td></tr>
          </>}
        </tbody>
      </table>
    </div>
    {result.limitations.map((limitation) => <p key={limitation}>{limitation}</p>)}
  </>;
}

function IntervalPlot({ inference }: { inference: Inference }) {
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
