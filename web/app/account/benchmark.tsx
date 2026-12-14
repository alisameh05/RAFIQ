'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { privatePath } from '../account-entry/return';
import {
  AnimatedDisclosure, Badge, Banner, NumberTicker, ShimmerButton, Skeleton, SpotlightCard,
} from '../pen';
import type { GateRequest } from './session-contract';
import styles from './benchmark.module.css';

type Metric = { status: 'available'; value: number; unit: 'ratio' | 'ms' | 'perHour'; denominator?: number | null;
  sampleSize?: number | null } | { status: 'unavailable' | 'withheld'; reason: string };
type Count = number | 'missing' | 'withheld';
type Measure = 'precision' | 'recall' | 'f1' | 'accuracy' | 'coverage';
type Cell = 'tp' | 'fn' | 'fp' | 'tn';
type Behavior = Record<Measure, Metric> & Record<Cell | 'unusableFrameCount', Count> & { behavior: string };
type Snapshot = {
  releaseId: string;
  scope: string;
  sample: number;
  sampleUnit: string;
  datasetVersion: string;
  annotationVersion: string;
  scoringVersion: string;
  versions: Record<'catalog' | 'model' | 'policy' | 'runtime', string>;
  method: string;
  classes: Behavior[];
  overallCoverage: Metric;
  monitoredHours: number;
  falseWarningsPerHour: Metric;
  warningDelayP95Ms: Metric;
  warningDelay: { statistic: 'p50' | 'p95' | 'maximum'; metric: Metric }[];
  limitations: string[];
};
type Result = { state: 'approved'; result: Snapshot } | { state: 'loading' | 'pending' | 'withheld' | 'missing' | 'error' };

const labels: Record<Measure, string> = {
  precision: 'Precision', recall: 'Recall', f1: 'F1 score', accuracy: 'Accuracy', coverage: 'Coverage',
};
const cells: Record<Cell, [string, string]> = {
  tp: ['True positives', 'The reference and RAFIQ both detected the behavior.'],
  fn: ['False negatives', 'The reference marked the behavior present and RAFIQ did not detect it.'],
  fp: ['False positives', 'RAFIQ detected the behavior and the reference marked it absent.'],
  tn: ['True negatives', 'The reference and RAFIQ both marked the behavior absent.'],
};
const names: Record<string, string> = {
  drowsiness: 'Drowsiness', distraction: 'Distraction', phoneUse: 'Phone use', eating: 'Eating', drinking: 'Drinking',
};
const measures = Object.keys(labels) as Measure[];
const countLabels = [['tp', 'True positives'], ['fp', 'False positives'], ['tn', 'True negatives'],
  ['fn', 'False negatives'], ['unusableFrameCount', 'Unusable frames']] as const;
const modes = {
  detection: ['precision', 'recall'],
  f1: ['f1'],
  accuracy: ['accuracy'],
} as const;

function count(value: Count) {
  if (value === 'withheld') return 'Withheld';
  if (value === 'missing') return 'Unavailable';
  return String(value);
}

function metric(value: Metric) {
  if (value.status !== 'available') {
    return (value.status === 'withheld' ? 'Withheld' : 'Unavailable') + ' (' + value.reason + ')';
  }

  const units = { ratio: 'ratio', ms: 'ms', perHour: 'per monitored hour' };
  return String(value.value) + ' ' + units[value.unit];
}

function rateDecimals(value: number) {
  return Number.isInteger(value) ? 0 : 2;
}

function Bars({ values, behavior }: { values: readonly Measure[]; behavior: Behavior }) {
  return values.map((measure, index) => {
    const value = behavior[measure];
    const percent = value.status === 'available' ? Math.max(0, Math.min(100, value.value * 100)) : 0;
    return <div key={measure} className={styles.bar}>
      <span className={styles.barName}>{labels[measure]}</span>
      {value.status === 'available' ? <>
        <div className={styles.barTrack} aria-hidden="true">
          <span className={index === 0 ? styles.barFillPrimary : styles.barFillSecondary}
            style={{ width: percent + '%' }} />
        </div>
        <span className={styles.barValue}>
          <NumberTicker value={percent} decimals={1} />%
        </span>
      </> : <span className={styles.barUnavailable}>{metric(value)}</span>}
    </div>;
  });
}

function Matrix({ behavior, selected, select }: { behavior: Behavior; selected: Cell; select: (cell: Cell) => void }) {
  const matrixCell = (cell: Cell) => <td><button type="button" className={styles.matrixCellBtn}
    aria-pressed={selected === cell}
    aria-label={cells[cell][0] + ' ' + count(behavior[cell])} onClick={() => select(cell)}>
    {count(behavior[cell])}
  </button></td>;

  return <SpotlightCard className={styles.panelCard}>
    <h2 className={styles.sectionHeading}>Confusion counts</h2>
    <table className={styles.matrix}>
      <caption>{names[behavior.behavior]} · RAFIQ prediction by reference label</caption>
      <thead><tr><td>Reference label</td><th scope="col">Present</th><th scope="col">Absent</th></tr></thead>
      <tbody>
        <tr><th scope="row">Present</th>{matrixCell('tp')}{matrixCell('fn')}</tr>
        <tr><th scope="row">Absent</th>{matrixCell('fp')}{matrixCell('tn')}</tr>
      </tbody>
    </table>
    <div className={styles.selectedCountBox}>
      <p role="status">{cells[selected][0]} · {count(behavior[selected])}. {cells[selected][1]}</p>
    </div>
    <div className={styles.matrixMeta}>
      <p>Scored frames · {behavior.accuracy.status === 'available' && behavior.accuracy.denominator != null
        ? behavior.accuracy.denominator : 'Unavailable'}</p>
      <p>Unusable frames · {count(behavior.unusableFrameCount)}</p>
      <p>Class coverage · {metric(behavior.coverage)}</p>
    </div>
  </SpotlightCard>;
}

function Evidence({ snapshot }: { snapshot: Snapshot }) {
  const [mode, setMode] = useState<keyof typeof modes>('detection');
  const [chosen, setChosen] = useState(snapshot.classes[0].behavior);
  const [cell, setCell] = useState<Cell>('fn');
  const behavior = snapshot.classes.find(item => item.behavior === chosen) ?? snapshot.classes[0];
  const delays = { p50: 'Median', p95: 'p95', maximum: 'Maximum' };
  const falseWarnings = snapshot.falseWarningsPerHour;
  const warningExposure = falseWarnings.status === 'available' && falseWarnings.sampleSize != null
    ? falseWarnings.sampleSize + (falseWarnings.sampleSize === 1 ? ' warning over ' : ' warnings over ')
      + snapshot.monitoredHours + ' monitored hours'
    : 'Unavailable';

  return <div className={styles.evidence}>
    <SpotlightCard className={styles.scopeCard}>
      <p className={styles.scopeTitle}>{snapshot.scope}</p>
      <p className={styles.scopeMeta}>{snapshot.monitoredHours} monitored hours · {snapshot.sample} {snapshot.sampleUnit}</p>
      <p className={styles.scopeNotice}>Published results summarize aggregate held-out evaluation figures only. Private driver sessions and raw recordings stay outside the benchmark.</p>
      <hr className={styles.divider} />
      <AnimatedDisclosure label="Evaluation details" chevron panelClassName={styles.disclosurePanel}>
        <dl className={styles.details}>
          {Object.entries({ Release: snapshot.releaseId, Approval: 'Approved', Dataset: snapshot.datasetVersion,
            Annotation: snapshot.annotationVersion, Scoring: snapshot.scoringVersion, Catalog: snapshot.versions.catalog,
            Model: snapshot.versions.model, Runtime: snapshot.versions.runtime, Policy: snapshot.versions.policy,
            Method: snapshot.method }).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
        </dl>
      </AnimatedDisclosure>
    </SpotlightCard>

    <div className={styles.comparison}>
      <section aria-labelledby="benchmark-detection">
        <SpotlightCard className={styles.panelCard}>
          <div className={styles.comparisonControls}>
            <h2 id="benchmark-detection" className={styles.sectionHeading}>Detection by behavior</h2>
            <label className={styles.measureLabel}>Measure
              <span className={styles.selectWrap}>
                <select className={styles.measureSelect} value={mode} onChange={event => setMode(event.target.value as keyof typeof modes)}>
                  <option value="detection">Precision and recall</option>
                  <option value="f1">F1 score</option>
                  <option value="accuracy">Accuracy</option>
                </select>
                <svg className={styles.selectChevron} aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"
                  fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </span>
            </label>
          </div>
          <p className={styles.scaleNote}>Scale 0–100%</p>
          <ul className={styles.behaviors}>
            {snapshot.classes.map(item => <li key={item.behavior}>
              <button type="button" className={styles.behaviorButton} aria-pressed={behavior.behavior === item.behavior}
                onClick={() => { setChosen(item.behavior); setCell('fn'); }}>{names[item.behavior]}</button>
              <Bars values={modes[mode]} behavior={item} />
              <p className={styles.coverageNote}>Coverage · {metric(item.coverage)}</p>
            </li>)}
          </ul>
        </SpotlightCard>
      </section>
      <section aria-label="Selected behavior"><Matrix behavior={behavior} selected={cell} select={setCell} /></section>
    </div>

    <section aria-labelledby="benchmark-warnings">
      <h2 id="benchmark-warnings" className={styles.sectionHeading}>Coverage and warnings</h2>
      <dl className={styles.kpiGrid}>
        <SpotlightCard className={styles.kpiCard}>
          <dt>Overall observation coverage</dt>
          <dd className={styles.kpiValue}>
            {snapshot.overallCoverage.status === 'available'
              ? <><NumberTicker value={snapshot.overallCoverage.value * 100} decimals={1} />%</>
              : metric(snapshot.overallCoverage)}
          </dd>
          {snapshot.overallCoverage.status === 'available' && snapshot.overallCoverage.denominator != null &&
            <dd className={styles.kpiContext}>{snapshot.overallCoverage.denominator} frame base</dd>}
        </SpotlightCard>
        <SpotlightCard className={styles.kpiCard}>
          <dt>False warnings</dt>
          <dd className={styles.kpiValue}>
            {falseWarnings.status === 'available'
              ? <><NumberTicker value={falseWarnings.value} decimals={rateDecimals(falseWarnings.value)} /> per monitored hour</>
              : metric(falseWarnings)}
          </dd>
          {falseWarnings.status === 'available' && <dd className={styles.kpiContext}>{warningExposure}</dd>}
          <dd className={styles.kpiContext}>Combined warning counted once</dd>
        </SpotlightCard>
        <SpotlightCard className={styles.kpiCard}>
          <dt>Warning delay · p95</dt>
          <dd className={styles.kpiValue}>
            {snapshot.warningDelayP95Ms.status === 'available'
              ? <><NumberTicker value={snapshot.warningDelayP95Ms.value} decimals={0} /> ms</>
              : metric(snapshot.warningDelayP95Ms)}
          </dd>
          {snapshot.warningDelayP95Ms.status === 'available' && snapshot.warningDelayP95Ms.sampleSize != null
            && <dd className={styles.kpiContext}>{snapshot.warningDelayP95Ms.sampleSize} matched delays</dd>}
          {snapshot.warningDelay.filter(delay => delay.statistic !== 'p95').map(delay =>
            <dd key={delay.statistic} className={styles.kpiContext}>{delays[delay.statistic]} · {metric(delay.metric)}</dd>)}
        </SpotlightCard>
      </dl>
    </section>

    <div className={styles.disclosureSection}>
      <div className={styles.disclosureItem}>
        <AnimatedDisclosure label="Metric definitions and methods" chevron panelClassName={styles.disclosurePanel}>
          <p>Predictions and reference labels are matched at 10 Hz. Class-unusable frames are excluded from that class’s
            confusion counts. Coverage uses elapsed time excluding deliberate pauses and including observation-loss pauses.</p>
          <p>Precision is the share of detections that match the reference. Recall is the share of reference positives
            detected. F1 is the harmonic mean of precision and recall. Accuracy is the share of correct scored frames
            and can be influenced by a large number of negative frames.</p>
          <p>A combined warning counts once as false if none of its behaviors matches a qualifying labeled episode.
            Warning delay starts when the labeled cue meets its configured dwell and ends when the warning becomes visible.</p>
          <ul>{snapshot.limitations.map(limit => <li key={limit}>{limit}</li>)}</ul>
        </AnimatedDisclosure>
      </div>
      <div className={styles.disclosureItem}>
        <AnimatedDisclosure label="View data" chevron panelClassName={styles.disclosurePanel}>
          <div className={styles.tableRegion} role="region" aria-label="Benchmark exact values" tabIndex={0}>
            <table>
              <caption>Exact benchmark figures by behavior</caption>
              <thead><tr><th scope="col">Measure</th>{snapshot.classes.map(item =>
                <th key={item.behavior} scope="col">{names[item.behavior]}</th>)}</tr></thead>
              <tbody>
                {measures.map(measure => <tr key={measure}><th scope="row">{labels[measure]}</th>
                  {snapshot.classes.map(item => <td key={item.behavior}>{metric(item[measure])}
                    {item[measure].status === 'available' && item[measure].denominator != null
                      && <small>Denominator {item[measure].denominator}</small>}</td>)}</tr>)}
                {countLabels.map(([field, label]) => <tr key={field}><th scope="row">{label}</th>
                  {snapshot.classes.map(item => <td key={item.behavior}>{count(item[field])}</td>)}</tr>)}
              </tbody>
            </table>
            <table>
              <caption>Exact coverage and warning figures</caption>
              <thead><tr><th scope="col">Measure</th><th scope="col">Result</th><th scope="col">Sample or exposure</th></tr></thead>
              <tbody>
                <tr><th scope="row">Overall observation coverage</th><td>{metric(snapshot.overallCoverage)}</td>
                  <td>{snapshot.overallCoverage.status === 'available' && snapshot.overallCoverage.denominator != null
                    ? snapshot.overallCoverage.denominator + ' frame base' : 'Unavailable'}</td></tr>
                <tr><th scope="row">False warnings</th><td>{metric(snapshot.falseWarningsPerHour)}</td>
                  <td>{warningExposure}</td></tr>
                {snapshot.warningDelay.map(delay => <tr key={delay.statistic}>
                  <th scope="row">Warning delay · {delays[delay.statistic]}</th><td>{metric(delay.metric)}</td>
                  <td>{delay.metric.status === 'available' && delay.metric.sampleSize != null
                    ? delay.metric.sampleSize + ' matched delays' : 'Unavailable'}</td>
                </tr>)}
              </tbody>
            </table>
          </div>
        </AnimatedDisclosure>
      </div>
    </div>
  </div>;
}

export function Benchmark({ active, generation, releaseId, request }: {
  active: boolean;
  generation: number;
  releaseId?: string;
  request: GateRequest;
}) {
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<{ generation: number; releaseId?: string; retry: number; data: Result }>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const path = '/analysis/benchmark' + (releaseId ? '?' + new URLSearchParams({ releaseId }) : '');
    function show(data: Result) {
      if (!controller.signal.aborted) setView({ generation, releaseId, retry, data });
    }
    void request(path, controller.signal).then(value => {
      if (value.state === 'approved' && value.result && typeof value.result === 'object'
        && 'classes' in value.result && Array.isArray(value.result.classes) && value.result.classes.length
        && (!releaseId || ('releaseId' in value.result && value.result.releaseId === releaseId))) {
        show({ state: 'approved', result: value.result as Snapshot });
      } else if (value.state === 'pending' || value.state === 'withheld' || value.state === 'missing') {
        show({ state: value.state });
      } else {
        show({ state: 'error' });
      }
    }, () => show({ state: 'error' }));
    return () => controller.abort();
    // AccountGate supplies a fresh request closure. The generation gates reuse and cleanup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, generation, releaseId, retry]);

  if (!active) return null;
  const data: Result = view?.generation === generation && view.releaseId === releaseId && view.retry === retry
    ? view.data : { state: 'loading' };
  const statusMessages = {
    pending: 'Benchmark results are awaiting approval.',
    withheld: 'This benchmark release is withheld.',
    missing: 'This benchmark release is unavailable.',
  } as const;

  return <div className={styles.shell}>
    <div className={styles.topBar}>
      <Link href={privatePath('analysis')} className={styles.backLink}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="m12 19-7-7 7-7M19 12H5" />
        </svg>Back to Analysis
      </Link>
      <Badge tone="neutral">Aggregate-only held-out evidence</Badge>
    </div>

    {data.state !== 'approved' && <SpotlightCard className={styles.stateCard}>
      <p className={styles.scopeTitle}>Controlled held-out evaluation</p>
      <p className={styles.scopeNotice}>Published results summarize how RAFIQ detected behaviors in a controlled, driver-disjoint holdout. Private driver sessions stay outside the benchmark.</p>
      <hr className={styles.divider} />
      {data.state === 'loading' && <>
        <p role="status" className={styles.stateStatus}>Loading benchmark results…</p>
        <Skeleton className={styles.loadingBar} />
      </>}
      {(data.state === 'pending' || data.state === 'withheld' || data.state === 'missing') &&
        <p role="status" className={styles.stateStatus}>{statusMessages[data.state]}</p>}
      {data.state === 'error' && <>
        <Banner warning>Benchmark results could not be loaded.</Banner>
        <ShimmerButton className={styles.retryAction} onClick={() => setRetry(value => value + 1)}>Retry</ShimmerButton>
      </>}
    </SpotlightCard>}

    {data.state === 'approved' && <Evidence key={data.result.releaseId} snapshot={data.result} />}
  </div>;
}
