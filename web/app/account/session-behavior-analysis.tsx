'use client';

import { AnimatedTabs } from '../pen';
import { useState } from 'react';
import { clipBehaviors } from './clip-playback-contract';
import { ConfidenceDistributionsSection } from './confidence-distributions';
import type { BehaviorAnalysis } from './evaluation';
import styles from './session-behavior-analysis.module.css';

const binLabels = [
  '0–<2 s', '2–<5 s', '5–<10 s', '10–<30 s', '30 s or longer',
];

function name(behavior: string) {
  return clipBehaviors[behavior as keyof typeof clipBehaviors] ?? behavior;
}

function seconds(durationMs: number) {
  return `${(durationMs / 1000).toFixed(3)} s`;
}

function distributionDescription(analysis: BehaviorAnalysis | null) {
  if (!analysis) return 'Validated duration data is unavailable.';
  if (analysis.distribution.sampleSize > 0) return null;
  return analysis.breakdown.some((row) => row.count !== null)
    ? 'No detections recorded during usable observation.'
    : 'Unavailable · No usable behavior observations';
}

export function SessionBehaviorAnalysis({ analysis }: { analysis: BehaviorAnalysis | null }) {
  const [measure, setMeasure] = useState<'count' | 'durationMs'>('count');
  const maximum = Math.max(1, ...(analysis?.breakdown.map((row) => row[measure] ?? 0) ?? []));
  const distribution = analysis?.distribution;
  const distributionMessage = distributionDescription(analysis);

  return <div className={styles.panels}>
    <section aria-labelledby="session-breakdown-heading">
      <h2 id="session-breakdown-heading">Behavior breakdown</h2>
      <p>Full session</p>
      {!analysis ? <p>Validated behavior breakdown is unavailable.</p> : <>
        <fieldset className={styles.measure}>
          <legend>Breakdown measure</legend>
          <label><input type="radio" name="session-behavior-measure"
            checked={measure === 'count'} onChange={() => setMeasure('count')} /> Count</label>
          <label><input type="radio" name="session-behavior-measure"
            checked={measure === 'durationMs'} onChange={() => setMeasure('durationMs')} /> Duration</label>
        </fieldset>
        <AnimatedTabs label="Behavior breakdown view" tabs={[
          { label: 'Chart', content: <ul className={styles.breakdown} aria-label={measure === 'count' ? 'Detection counts' : 'Usable detection duration'}>
          {analysis.breakdown.map((row) => {
            const value = row[measure];
            return <li key={row.behavior}>
              <span>{name(row.behavior)}</span>
              {value !== null && <span className={styles.track} aria-hidden="true">
                <span className={styles.bar} data-width={100 * value / maximum} />
              </span>}
              <strong>{value === null ? 'Unavailable' : measure === 'count' ? value : seconds(value)}</strong>
            </li>;
          })}
          </ul> },
          { label: 'Exact behavior breakdown', content: <div className={styles.table} role="region" aria-label="Exact behavior counts and durations">
            <table>
              <thead><tr><th scope="col">Behavior</th><th scope="col">Count</th><th scope="col">Usable duration</th></tr></thead>
              <tbody>{analysis.breakdown.map((row) => <tr key={row.behavior}>
                <th scope="row">{name(row.behavior)}</th>
                <td>{row.count ?? 'Unavailable'}</td>
                <td>{row.durationMs === null ? 'Unavailable' : seconds(row.durationMs)}</td>
              </tr>)}</tbody>
            </table>
          </div> },
        ]} />
      </>}
    </section>
    <section aria-labelledby="session-distribution-heading">
      <h2 id="session-distribution-heading">Detection duration distribution</h2>
      <p>Full session{distribution && ` · n = ${distribution.sampleSize}`}</p>
      {distributionMessage && <p>{distributionMessage}</p>}
      {distribution?.kind === 'individual' && distribution.sampleSize > 0
        && <IndividualDurations samples={distribution.samples} />}
      {distribution?.kind === 'binned' && <BinnedDurations bins={distribution.bins} />}
    </section>
    <ConfidenceDistributionsSection
      distributions={analysis?.confidenceDistributions}
      headingId="session-confidence-heading"
      scopeLabel="Full session"
    />
  </div>;
}

function IndividualDurations({ samples }: {
  samples: Extract<BehaviorAnalysis['distribution'], { kind: 'individual' }>['samples'];
}) {
  const limit = Math.max(...samples.map((row) => row.durationMs), 1);
  const behaviors = [...new Set(samples.map((row) => row.behavior))];
  return <>
    <p>Recorded detection duration in seconds</p>
    <div className={styles.distributionScale} aria-hidden="true"><span>0 s</span><span>{seconds(limit)}</span></div>
    <ul className={styles.breakdown}>
      {behaviors.map((behavior) => {
        const counts = new Map<number, number>();
        for (const sample of samples.filter((row) => row.behavior === behavior)) {
          counts.set(sample.durationMs, (counts.get(sample.durationMs) ?? 0) + 1);
        }
        return <li key={behavior}>
          <span>{name(behavior)}</span>
          <span className={styles.dotTrack} aria-hidden="true">
            {[...counts].map(([duration, count]) => <span className={styles.dot} key={duration}
              title={`${seconds(duration)} · ${count} recorded`} data-position={100 * duration / limit}>
              {count > 1 ? count : '·'}
            </span>)}
          </span>
          <span>{[...counts.values()].reduce((total, count) => total + count, 0)} recorded</span>
        </li>;
      })}
    </ul>
    <details>
      <summary>Exact detection durations</summary>
      <div className={styles.table} role="region" aria-label="Exact recorded detection durations">
        <table>
          <thead><tr><th scope="col">Behavior</th><th scope="col">Duration</th></tr></thead>
          <tbody>{samples.map((sample, index) => <tr key={index}>
            <th scope="row">{name(sample.behavior)}</th><td>{seconds(sample.durationMs)}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </>;
}

function BinnedDurations({ bins }: {
  bins: Extract<BehaviorAnalysis['distribution'], { kind: 'binned' }>['bins'];
}) {
  const maximum = Math.max(1, ...bins.flatMap((row) => row.counts));
  return <>
    <p>Detections per duration range</p>
    <div className={styles.table} role="region" aria-label="Exact binned duration counts">
      <table className={styles.histogram}>
        <thead><tr><th scope="col">Behavior</th>{binLabels.map((label) =>
          <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{bins.map((row) => <tr key={row.behavior}>
          <th scope="row">{name(row.behavior)}</th>
          {row.counts.map((count, index) => <td key={binLabels[index]}>
            <span className={styles.binTrack} aria-hidden="true">
              <span className={styles.bar} data-height={100 * count / maximum} />
            </span>
            <span>{count}</span>
          </td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </>;
}
