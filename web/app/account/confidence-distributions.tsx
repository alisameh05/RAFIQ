'use client';

import type { ConfidenceCategory, ConfidenceDistribution } from './evaluation';
import styles from './session-behavior-analysis.module.css';

const CATEGORY_LABELS: Record<ConfidenceCategory, string> = {
  normal: 'Normal',
  drowsiness: 'Drowsy',
  distraction: 'Distracted',
  phoneUse: 'Using Phone',
  eating: 'Eating',
  drinking: 'Drinking',
};

const CONFIDENCE_BIN_LABELS = [
  '[0.0–0.2)',
  '[0.2–0.4)',
  '[0.4–0.6)',
  '[0.6–0.8)',
  '[0.8–1.0]',
];

function formatStat(value: number | null) {
  return value === null ? '—' : value.toFixed(3);
}

export function ConfidenceDistributionsSection({
  distributions,
  headingId,
  scopeLabel,
  tableContainerClassName,
}: {
  distributions: ConfidenceDistribution[] | null | undefined;
  headingId: string;
  scopeLabel: string;
  tableContainerClassName?: string;
}) {
  const unavailableAll = Boolean(distributions?.length)
    && distributions!.every((row) => row.status === 'unavailable');
  const zeroAll = Boolean(distributions?.length)
    && !unavailableAll
    && distributions!.every((row) => row.status === 'unavailable' || (row.count ?? 0) === 0);

  return <section aria-labelledby={headingId}>
    <h2 id={headingId}>Confidence score distributions</h2>
    <p>{scopeLabel}</p>
    {!distributions ? (
      <p>Validated confidence score distribution data is unavailable.</p>
    ) : distributions.length === 0 || unavailableAll ? (
      <p>Unavailable · No usable observations in this scope.</p>
    ) : (
      <>
        {zeroAll && <p>No confidence samples recorded during usable observation.</p>}
        <ul className={styles.breakdown} aria-label="Confidence score summary by behavior">
          {distributions.map((row) => {
            const available = row.status === 'available';
            const mean = row.mean ?? 0;
            return <li key={row.behavior}>
              <span>{CATEGORY_LABELS[row.behavior]}</span>
              {available && <span className={styles.track} aria-hidden="true">
                <span className={styles.bar} style={{ width: `${Math.max(0, Math.min(100, mean * 100))}%` }} />
              </span>}
              <strong>
                {!available
                  ? 'Unavailable'
                  : (row.count ?? 0) === 0
                    ? '0 samples'
                    : `${row.count} samples · mean ${formatStat(row.mean)}`}
              </strong>
            </li>;
          })}
        </ul>
        <div
          className={tableContainerClassName ?? styles.table}
          tabIndex={0}
          role="region"
          aria-label="Confidence score distributions table"
        >
          <table aria-label="Confidence score distribution statistics">
            <thead>
              <tr>
                <th scope="col">Behavior</th>
                <th scope="col">Count</th>
                <th scope="col">Min</th>
                <th scope="col">Q1</th>
                <th scope="col">Median</th>
                <th scope="col">Mean</th>
                <th scope="col">Q3</th>
                <th scope="col">Max</th>
                {CONFIDENCE_BIN_LABELS.map((label) => (
                  <th key={label} scope="col">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {distributions.map((row) => {
                const available = row.status === 'available';
                const bins = row.bins ?? [null, null, null, null, null];
                return <tr key={row.behavior}>
                  <th scope="row">{CATEGORY_LABELS[row.behavior]}</th>
                  <td>{available ? row.count : 'Unavailable'}</td>
                  <td>{formatStat(row.min)}</td>
                  <td>{formatStat(row.q1)}</td>
                  <td>{formatStat(row.median)}</td>
                  <td>{formatStat(row.mean)}</td>
                  <td>{formatStat(row.q3)}</td>
                  <td>{formatStat(row.max)}</td>
                  {bins.map((binCount, idx) => (
                    <td key={CONFIDENCE_BIN_LABELS[idx]}>{binCount === null ? '—' : binCount}</td>
                  ))}
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </>
    )}
  </section>;
}
