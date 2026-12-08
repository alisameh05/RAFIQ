'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { GateProblem, retryAfterTime, type GateRequest } from './session-contract';
import { isReplaySessionId, replayBehaviorLabels } from './what-if-contract';
import {
  parseReplayHistory, parseReplayRun, replayHistoryCursor, replayRunPath, replayRunsPath, replayRunStates, whatIfRunHref,
  type ReplayComparison, type ReplayRun,
} from './what-if-run-contract';
import styles from './what-if.module.css';

const date = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const exactNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 20 });
const scoreNumber = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function unavailable(error: unknown) {
  return error instanceof GateProblem && [401, 403, 404].includes(error.status ?? 0);
}

export function SavedReplays({ request, initialCursor }: { request: GateRequest; initialCursor?: string }) {
  const read = useEffectEvent(request);
  const [position, setPosition] = useState<{ cursor?: string }>({ cursor: initialCursor });
  const [history, setHistory] = useState<ReturnType<typeof parseReplayHistory> | null>(null);
  const [failed, setFailed] = useState(false);
  const restoredFocus = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const path = position.cursor ? replayRunsPath + '?cursor=' + encodeURIComponent(position.cursor) : replayRunsPath;
    let timer: number;
    let loading = false;
    async function refresh() {
      if (loading || controller.signal.aborted || document.hidden) return;
      window.clearTimeout(timer);
      loading = true;
      try {
        const answer = parseReplayHistory(await read(path, controller.signal));
        if (!controller.signal.aborted) {
          setHistory(answer);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setHistory(null);
          setFailed(true);
        }
      } finally {
        loading = false;
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 5000);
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
  }, [position]);

  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (!history || restoredFocus.current || !hash.startsWith('run-') || !isReplaySessionId(hash.slice(4))) return;
    restoredFocus.current = true;
    const target = document.getElementById(hash) ?? document.getElementById('saved-replays');
    target?.focus();
  }, [history]);

  function load(cursor?: string) {
    setHistory(null);
    setFailed(false);
    setPosition({ cursor });
  }

  return <section className={styles.panel} aria-labelledby="saved-replays">
    <h2 id="saved-replays" tabIndex={-1}>Saved comparisons</h2>
    {!history && !failed && <p role="status">Loading saved comparisons…</p>}
    {failed && <>
      <p role="status">Saved comparisons could not be loaded.</p>
      <button type="button" className="entry-action" onClick={() => load(position.cursor)}>Retry history</button>
    </>}
    {history && (history.items.length ? <ul className={styles.history}>
      {history.items.map((run) => <li key={run.jobId}>
        <Link id={'run-' + run.jobId} href={whatIfRunHref(run.jobId, position.cursor)} prefetch={false}>
          {run.input ? date.format(new Date(run.input.source.startedAt)) : 'Unavailable source'}
        </Link>
        <span>{replayRunStates[run.state]}</span>
        <span>Saved {date.format(new Date(run.createdAt))}</span>
      </li>)}
    </ul> : <p>No saved comparisons.</p>)}
    <div className={styles.actions}>
      {history?.nextCursor && <button type="button" className="entry-action"
        onClick={() => load(history.nextCursor ?? undefined)}>Older comparisons</button>}
      {position.cursor && <button type="button" className="entry-action" onClick={() => load()}>Newest comparisons</button>}
    </div>
  </section>;
}

type ReadState = { state: 'loading' | 'unavailable' } | { state: 'failed'; run?: ReplayRun }
  | { state: 'loaded'; run: ReplayRun; reveal: boolean };

export function SavedReplay({ runId, request }: { runId: string; request: GateRequest }) {
  const read = useEffectEvent(request);
  const [view, setView] = useState<ReadState>({ state: 'loading' });
  const [reload, setReload] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState(false);
  const retry = useRef<AbortController>(null);
  const poll = useRef<AbortController>(null);
  const valid = isReplaySessionId(runId);
  const path = replayRunPath(runId);
  const cursor = replayHistoryCursor(useSearchParams().get('historyCursor'));

  useEffect(() => () => retry.current?.abort(), []);
  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    poll.current = controller;
    let timer: number;
    let loading = false;
    let lastState: ReplayRun['state'] | undefined;
    let announced = false;
    async function refresh() {
      if (loading || controller.signal.aborted || document.hidden) return;
      window.clearTimeout(timer);
      loading = true;
      let delay = 5000;
      try {
        let retryAt = 0;
        const run = parseReplayRun(await read(path, controller.signal, 'GET', undefined, {
          onRetryAfter: (header) => { retryAt = retryAfterTime(header); },
        }), runId);
        if (controller.signal.aborted) return;
        const pending = run.state === 'queued' || run.state === 'processing';
        if (pending) delay = Math.max(1000, Math.min(15000, retryAt ? retryAt - Date.now() : 2000));
        announced ||= run.state === 'ready' && (lastState === 'queued' || lastState === 'processing');
        lastState = run.state;
        setView({ state: 'loaded', run, reveal: run.state === 'ready' && announced });
      } catch (error) {
        if (controller.signal.aborted) return;
        setView((previous) => {
          if (unavailable(error)) return { state: 'unavailable' };
          const prior = previous.state === 'loaded' || previous.state === 'failed' ? previous.run : undefined;
          return { state: 'failed', run: prior?.input ? { ...prior, result: null } : undefined };
        });
      } finally {
        loading = false;
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, delay);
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
  }, [path, runId, reload, valid]);

  async function retrySimulation() {
    if (retry.current) return;
    poll.current?.abort();
    const controller = new AbortController();
    retry.current = controller;
    setRetryError(false);
    setRetrying(true);
    try {
      const run = parseReplayRun(await request(path + '/retry', controller.signal, 'POST'), runId);
      if (!controller.signal.aborted) setView({ state: 'loaded', run, reveal: false });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (unavailable(error)) setView({ state: 'unavailable' });
      else setRetryError(true);
    } finally {
      retry.current = null;
      if (!controller.signal.aborted) {
        setRetrying(false);
        setReload((value) => value + 1);
      }
    }
  }

  const run = view.state === 'loaded' || view.state === 'failed' ? view.run : undefined;
  const input = run?.input;
  const query = new URLSearchParams();
  if (cursor) query.set('historyCursor', cursor);
  if (input && run) {
    query.set('sessionId', input.source.sessionId);
    query.set('editRunId', run.jobId);
  }
  const configuration = privatePath('what-if') + (query.size ? '?' + query : '');
  const back = input && run ? configuration + '#run-' + run.jobId : configuration;
  return <>
    <p><Link href={back} prefetch={false}>Back to What-If</Link></p>
    {(!valid || view.state === 'unavailable' || run?.state === 'unavailable') &&
      <p role="status">This comparison is unavailable. Choose another eligible session to run a simulation.</p>}
    {valid && view.state === 'loading' && <p role="status">Loading result…</p>}
    {view.state === 'failed' && <>
      <p role="status">Could not load this comparison.</p>
      <button type="button" className="entry-action" onClick={() => {
        setReload((value) => value + 1);
      }}>Retry loading result</button>
    </>}
    {input && run && <section className={styles.panel} aria-labelledby="accepted-replay">
      <h2 id="accepted-replay">Simulation inputs</h2>
      <p role="status">{view.state === 'loaded' && view.reveal ? 'Simulation ready' : replayRunStates[run.state]}</p>
      <div className={styles.provenance}><dl>
        <dt>Session started</dt><dd>{date.format(new Date(input.source.startedAt))}</dd>
        <dt>Measurement version</dt><dd>{input.source.seriesVersion}</dd>
        <dt>Recorded policy version</dt><dd>{input.source.versions.policy}</dd>
        <dt>Replay method</dt><dd>{input.methodVersion}</dd>
        <dt>Analysis version</dt><dd>{input.analysisVersion}</dd>
        <dt>Thresholds</dt><dd><ul>
          {input.thresholds.map(({ behavior, score }, index) => <li key={behavior}>
            {replayBehaviorLabels[behavior]} {scoreNumber.format(input.baseline[index].score)} → {scoreNumber.format(score)}
          </li>)}
        </ul></dd>
      </dl></div>
      <details><summary>Source and scope details</summary>
        <div className={styles.provenance}><dl>
          <dt>Catalog</dt><dd>{input.source.versions.catalog}</dd>
          <dt>Model</dt><dd>{input.source.versions.model}</dd>
          <dt>Sampling interval</dt><dd>{input.cadenceMs} ms</dd>
          <dt>Source revision</dt><dd>{input.source.sourceRevision}</dd>
          <dt>Input revision</dt><dd>{input.inputRevision}</dd>
          <dt>Eligible samples</dt><dd>{input.scope.map((row) =>
            replayBehaviorLabels[row.behavior] + ': ' + row.sampleSize + ' samples over ' + row.observableMs + ' ms',
          ).join(', ')}</dd>
        </dl></div>
      </details>
      <p><Link href={configuration} prefetch={false}>Change inputs</Link></p>
      {run.state === 'invalid' && <p>The replay could not validate these inputs. Change inputs to start a new comparison.</p>}
      {view.state === 'loaded' && run.state === 'retryable' && <>
        <p>The simulation was interrupted. Retry with the saved inputs.</p>
        <button type="button" className="entry-action" disabled={retrying}
          onClick={() => void retrySimulation()}>{retrying ? 'Retrying…' : 'Retry simulation'}</button>
      </>}
      {retryError && <p role="status">The retry could not be confirmed. Check the saved status before trying again.</p>}
    </section>}
    {run?.result && <div className={view.state === 'loaded' && view.reveal ? styles.reveal : undefined}>
      <p>These counts and rates use the recorded thresholds and the proposed thresholds over the same retained scores.
        Episodes are continuous runs of threshold-positive samples. The rate uses observable time for each behavior.</p>
      <p><a href="#what-if-exact-values">View exact values</a></p>
      {run.result.map((row, index) => <Comparison key={row.behavior} row={row} first={index === 0} />)}
      {run.result.length > 1 && <EpisodeChart rows={run.result} />}
    </div>}
  </>;
}

function EpisodeChart({ rows }: { rows: ReplayComparison[] }) {
  const maximum = Math.max(1, ...rows.flatMap(row => [row.baseline.episodes, row.simulated.episodes]));
  return <section className={styles.panel} aria-labelledby="episode-chart">
    <h2 id="episode-chart">Threshold-positive episodes by behavior</h2>
    {rows.map(row => <div key={row.behavior} className={styles.barGroup}>
      <h3>{replayBehaviorLabels[row.behavior]}</h3>
      {(['baseline', 'simulated'] as const).map(side => {
        const count = row[side].episodes;
        return <div className={styles.barRow} key={side}>
          <span>{side === 'baseline' ? 'Recorded baseline' : 'Simulated result'}</span>
          <div className={styles.barTrack} aria-hidden="true">
            <div className={side === 'baseline' ? styles.baselineBar : styles.simulatedBar}
              style={{ inlineSize: count ? (count / maximum * 100) + '%' : '2px' }} />
          </div>
          <span>{exactNumber.format(count)}</span>
        </div>;
      })}
    </div>)}
  </section>;
}

function Comparison({ row, first }: { row: ReplayComparison; first: boolean }) {
  const quality = row.quality;
  const label = replayBehaviorLabels[row.behavior];
  return <section className={styles.panel} aria-labelledby={'comparison-' + row.behavior}>
    {first && <h2 id="what-if-exact-values" tabIndex={-1}>Exact values</h2>}
    <h3 id={'comparison-' + row.behavior}>{label}</h3>
    <p>{row.sampleSize} eligible samples over {exactNumber.format(row.observableMs)} ms of observable time.</p>
    <PairTable label={label + ' descriptive comparison'} rows={[
      ['Threshold-positive samples', row.baseline.positiveSamples, row.simulated.positiveSamples, 'samples'],
      ['Threshold-positive episodes', row.baseline.episodes, row.simulated.episodes, 'episodes'],
      ['Episode rate', row.baseline.episodesPerHour, row.simulated.episodesPerHour, 'episodes/hour'],
    ]} />
    {quality ? <>
      <p>{quality.sampleSize} of {row.sampleSize} samples have comparable reference labels. Quality scores use these labeled samples.</p>
      <PairTable label={label + ' reference-label comparison'} rows={[
        ['Precision', quality.baseline.precision, quality.simulated.precision, '%', 'No predicted positives'],
        ['Recall', quality.baseline.recall, quality.simulated.recall, '%', 'No positive reference labels'],
        ['Accuracy', quality.baseline.accuracy, quality.simulated.accuracy, '%'],
        ['False alarms', quality.baseline.falseAlarms, quality.simulated.falseAlarms, 'samples'],
        ['Missed detections', quality.baseline.missedDetections, quality.simulated.missedDetections, 'samples'],
      ]} />
    </> : <p>Reference labels are unavailable for this replay, so detection quality cannot be evaluated.</p>}
  </section>;
}

type MetricRow = [string, number | null, number | null, string, string?];

function PairTable({ label, rows }: { label: string; rows: MetricRow[] }) {
  const signed = new Intl.NumberFormat(undefined, { maximumFractionDigits: 9, signDisplay: 'always' });
  function valueText(value: number | null, unit: string, reason?: string) {
    if (value === null) return reason ?? 'Unavailable';
    return unit === '%' ? exactNumber.format(value * 100) + '%' : exactNumber.format(value) + ' ' + unit;
  }
  function difference(left: number | null, right: number | null, unit: string) {
    if (left === null || right === null) return 'Unavailable for this pair';
    if (left === right) return 'No difference';
    return unit === '%' ? signed.format((right - left) * 100) + ' pp' : signed.format(right - left) + ' ' + unit;
  }
  return <div className={styles.exactTable} role="region" aria-label={label} tabIndex={0}>
    <table>
      <caption>{label}</caption>
      <thead><tr><th scope="col">Measure</th><th scope="col">Recorded baseline</th>
        <th scope="col">Simulated result</th><th scope="col">Difference</th></tr></thead>
      <tbody>{rows.map(([name, left, right, unit, reason]) => <tr key={name}>
        <th scope="row">{name}</th><td>{valueText(left, unit, reason)}</td><td>{valueText(right, unit, reason)}</td>
        <td>{difference(left, right, unit)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}
