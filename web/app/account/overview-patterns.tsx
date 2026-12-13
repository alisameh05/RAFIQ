import { useState } from 'react';
import { ConfidenceDistributionsSection } from './confidence-distributions';
import { behaviorNames, findingReasons, trendNames, type Band, type BehaviorRow,
  type Overlap, type ReadySnapshot, type TimeOfDayBucket, type TrendMetric } from './overview-contract';
import { coverage, exact, exposure, quantity, ratio, trendValue } from './overview-format';
import type { Versions } from './session-contract';

const rankingMeasures = {
  count: 'Detection count',
  durationMs: 'Usable duration',
  sessionShare: 'Share of eligible sessions',
} as const;
type RankingMeasure = keyof typeof rankingMeasures;
const rankingKeys: RankingMeasure[] = ['count', 'durationMs', 'sessionShare'];

function rankValue(row: BehaviorRow, measure: RankingMeasure) {
  if (!row.eligibleSessions) return 'Unavailable · 0 observable sessions';
  const eligible = exact(row.eligibleSessions) + (row.eligibleSessions === 1 ? ' observable session' : ' observable sessions');
  if (measure === 'sessionShare') {
    return exact(row.detectedSessions) + ' of ' + eligible + ' (' + ratio(row.sessionShare) + ')';
  }
  return quantity(row[measure], measure === 'count' ? 'detections' : 'ms') + ' · ' + eligible;
}

function Bar({ value, max }: { value: number | null; max: number }) {
  return <span className="overview-bar-track" data-unavailable={value === null || undefined} aria-hidden="true">
    {value !== null && <span style={{ inlineSize: (max > 0 ? value / max * 100 : 0) + '%' }} />}
  </span>;
}

function BehaviorRanking({ rows }: { rows: BehaviorRow[] }) {
  const [measure, setMeasure] = useState<RankingMeasure>('count');
  const ranked = [...rows].sort((left, right) => (right[measure] ?? -1) - (left[measure] ?? -1));
  const max = ranked[0]?.[measure] ?? 0;
  return <section aria-labelledby="overview-ranking">
    <h2 id="overview-ranking">Behavior ranking</h2>
    <fieldset className="overview-controls">
      <legend>Rank by</legend>
      {rankingKeys.map(key => <label key={key}>
        <input type="radio" name="overview-ranking-measure" checked={measure === key} onChange={() => setMeasure(key)} />
        {rankingMeasures[key]}
      </label>)}
    </fieldset>
    <ol className="overview-bars" aria-label={rankingMeasures[measure] + ' ranking'}>
      {ranked.map(row => <li key={row.behavior}>
        <strong>{behaviorNames[row.behavior]}</strong>
        <span>{rankValue(row, measure)}</span>
        <Bar value={row[measure]} max={max} />
      </li>)}
    </ol>
    <details><summary>View ranking data</summary>
      <div className="overview-table-scroll" tabIndex={0} role="region" aria-label="Ranking data table">
        <table aria-label="Ranking exact values">
          <thead><tr><th scope="col">Behavior</th>
            {rankingKeys.map(key => <th scope="col" key={key}>{rankingMeasures[key]}</th>)}
            <th scope="col">Observation coverage</th></tr></thead>
          <tbody>{ranked.map(row => <tr key={row.behavior}>
            <th scope="row">{behaviorNames[row.behavior]}</th>
            {rankingKeys.map(key => <td key={key}>{rankValue(row, key)}</td>)}
            <td>{ratio(row.coverage)} · {quantity(row.usableMs, 'usable ms')}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </section>;
}

function overlapValue(pair: Overlap) {
  const incidents = pair.incidents === null ? 'Unavailable' : exact(pair.incidents) + (pair.incidents === 1 ? ' overlap' : ' overlaps');
  return incidents + ' · ' + exact(pair.jointSessions)
    + (pair.jointSessions === 1 ? ' jointly observable session' : ' jointly observable sessions');
}

export function OverviewJump({ target, label }: { target: string; label: string }) {
  return <a href={'#' + target} onClick={event => {
    const destination = document.getElementById(target);
    if (!destination) return;
    event.preventDefault();
    destination.focus({ preventScroll: true });
    destination.scrollIntoView({ block: 'start' });
  }}>{label}</a>;
}

function BehaviorOverlap({ snapshot }: { snapshot: ReadySnapshot }) {
  const behaviors = snapshot.scope.behaviors;
  const pairs = snapshot.result.overlaps;
  return <section aria-labelledby="overview-overlap">
    <h2 id="overview-overlap">Behavior overlap</h2>
    {behaviors.length < 2 ? <p>Apply at least two behaviors to inspect overlaps.{' '}
      <OverviewJump target="overview-behavior-filter" label="Adjust behavior filters" /></p> : <>
      <p>Each count shows incidents with simultaneous detections while both behaviors were observable.</p>
      <div className="overview-overlap-matrix overview-table-scroll" tabIndex={0} role="region" aria-label="Overlap matrix">
        <table aria-label="Behavior overlap matrix">
          <thead><tr><th scope="col">Behavior pair</th>
            {behaviors.map(code => <th key={code} scope="col">{behaviorNames[code]}</th>)}
          </tr></thead>
          <tbody>{behaviors.map((left, index) => <tr key={left}>
            <th scope="row">{behaviorNames[left]}</th>
            {behaviors.map((right, rightIndex) => {
              const pair = pairs.find(row => row.left === left && row.right === right);
              return <td key={right} data-unavailable={pair?.incidents === null || undefined}>
                {pair ? overlapValue(pair) : rightIndex === index ? 'Same behavior' : ''}
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
      <dl className="overview-overlap-list">
        {pairs.map(pair => <div key={pair.left + '-' + pair.right}>
          <dt>{behaviorNames[pair.left]} and {behaviorNames[pair.right]}</dt>
          <dd>{overlapValue(pair)}</dd>
        </div>)}
      </dl>
    </>}
  </section>;
}

function bandLabel(band: Band) {
  const from = band.fromMs / 60_000;
  return (band.throughMs === null ? from + '+' : from + '–<' + band.throughMs / 60_000) + ' monitored minutes';
}

function bandValue(band: Band) {
  if (band.incidentRate !== null) return quantity(band.incidentRate, 'incidents per monitored hour');
  return band.monitoredMs ? 'Unavailable · No usable observations for the selected behaviors'
    : 'Unavailable · No monitored exposure';
}

function bandEvidence(band: Band) {
  return quantity(band.monitoredMs / 60_000, 'monitored minutes') + ' · ' + quantity(band.monitoredMs, 'ms')
    + ' · Coverage ' + coverage(band) + ' · ' + band.sessions + ' contributing sessions'
    + ' · ' + band.observableSessions + ' with usable observations · ' + band.incidents + ' recorded incidents';
}

function ElapsedRates({ bands }: { bands: Band[] }) {
  const max = Math.max(...bands.map(band => band.incidentRate ?? 0));
  return <section aria-labelledby="overview-elapsed">
    <h2 id="overview-elapsed">Time since monitoring began</h2>
    <p>Deliberate pauses stop the clock. Observation-loss pauses count toward monitored time.</p>
    <ol className="overview-bars" aria-label="Elapsed monitoring rates">
      {bands.map(band => <li key={band.fromMs}>
        <strong>{bandLabel(band)}</strong><span>{bandValue(band)}</span>
        <Bar value={band.incidentRate} max={max} />
        <small>{bandEvidence(band)}</small>
      </li>)}
    </ol>
    <details><summary>View elapsed-time data</summary>
      <div className="overview-table-scroll" tabIndex={0} role="region" aria-label="Elapsed rates data table">
        <table aria-label="Elapsed rate exact values">
          <thead><tr><th scope="col">Band</th><th scope="col">Rate</th><th scope="col">Exposure and coverage</th></tr></thead>
          <tbody>{bands.map(band => <tr key={band.fromMs}><th scope="row">{bandLabel(band)}</th>
            <td>{bandValue(band)}</td><td>{bandEvidence(band)}</td></tr>)}</tbody>
        </table>
      </div>
    </details>
  </section>;
}

function clockLabel(hour: number) {
  return String(hour).padStart(2, '0') + ':00';
}

function timeOfDayLabel(bucket: TimeOfDayBucket) {
  return clockLabel(bucket.fromHour) + '–' + clockLabel(bucket.throughHour);
}

function timeOfDayValue(bucket: TimeOfDayBucket) {
  if (bucket.incidentRate !== null) return quantity(bucket.incidentRate, 'incidents per monitored hour');
  return bucket.monitoredMs ? 'Unavailable · No usable observations for the selected behaviors'
    : 'Unavailable · No monitored exposure';
}

function timeOfDayEvidence(bucket: TimeOfDayBucket) {
  return quantity(bucket.monitoredMs / 60_000, 'monitored minutes') + ' · ' + quantity(bucket.monitoredMs, 'ms')
    + ' · Coverage ' + coverage(bucket) + ' · ' + bucket.sessions + ' contributing sessions'
    + ' · ' + bucket.observableSessions + ' with usable observations · ' + bucket.incidents + ' recorded incidents';
}

function TimeOfDayRates({ buckets, timeZone }: { buckets?: TimeOfDayBucket[]; timeZone: string }) {
  const max = Math.max(0, ...(buckets ?? []).map(bucket => bucket.incidentRate ?? 0));
  return <section aria-labelledby="overview-time-of-day">
    <h2 id="overview-time-of-day">Time of day</h2>
    {!buckets ? <p role="status">Time-of-day patterns are unavailable for this result. Reload the overview to recalculate it.</p> : <>
      <p>Local clock time in {timeZone}. Monitored time is split where a session crosses a boundary. Each incident counts in the
        period where it started. Deliberate pauses are excluded.</p>
      <ol className="overview-bars" aria-label="Time-of-day rates">
        {buckets.map(bucket => <li key={bucket.fromHour}>
          <strong>{timeOfDayLabel(bucket)}</strong><span>{timeOfDayValue(bucket)}</span>
          <Bar value={bucket.incidentRate} max={max} />
          <small>{timeOfDayEvidence(bucket)}</small>
        </li>)}
      </ol>
      <details><summary>View time-of-day data</summary>
        <div className="overview-table-scroll" tabIndex={0} role="region" aria-label="Time-of-day data table">
          <table aria-label="Time-of-day exact values">
            <thead><tr><th scope="col">Local time</th><th scope="col">Rate</th><th scope="col">Exposure and coverage</th></tr></thead>
            <tbody>{buckets.map(bucket => <tr key={bucket.fromHour}><th scope="row">{timeOfDayLabel(bucket)}</th>
              <td>{timeOfDayValue(bucket)}</td><td>{timeOfDayEvidence(bucket)}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </>}
  </section>;
}

const findingLabels: Record<TrendMetric, string> = {
  incidentRate: 'Recorded incident rate', warningRate: 'Recorded warning rate', behaviorShare: trendNames.behaviorShare,
};

function versionLabel(versions: Versions) {
  return 'Catalog ' + versions.catalog + ' · Model ' + versions.model + ' · Policy ' + versions.policy;
}

function changeLabel(value: number, unit: string) {
  return (value > 0 ? '+' : '') + exact(value) + unit;
}

function PeriodFindings({ snapshot }: { snapshot: ReadySnapshot }) {
  const { kpis, behaviors, periodComparison } = snapshot.result;
  const { prior, currentVersions, priorVersions, findings } = periodComparison;
  const recurring = behaviors.filter(row => row.detectedSessions >= 2);
  return <section id="overview-findings" tabIndex={-1} aria-labelledby="overview-findings-title">
    <h2 id="overview-findings-title">Findings</h2>
    {recurring.length > 0 && <ul aria-label="Behaviors recorded in multiple sessions">
      {recurring.map(row => <li key={row.behavior}><strong>{behaviorNames[row.behavior]}</strong>
        {' · ' + rankValue(row, 'sessionShare')}</li>)}
    </ul>}
    <p>{snapshot.scope.timeZone} · Same session and behavior filters in both windows</p>
    <div className="overview-finding-windows">
      <div><h3>Selected period</h3>
        <p>{snapshot.periodFrom} through {snapshot.periodThrough}</p>
        <p>{kpis.sessions} eligible sessions · {exposure(kpis)} · Coverage {coverage(kpis)}</p>
        {currentVersions.map(version => <p key={versionLabel(version)}>{versionLabel(version)}</p>)}
      </div>
      {prior && <div><h3>Prior period</h3>
        <p>{prior.from} through {prior.through}</p>
        <p>{prior.kpis.sessions} eligible sessions · {exposure(prior.kpis)} · Coverage {coverage(prior.kpis)}</p>
        {priorVersions.map(version => <p key={versionLabel(version)}>{versionLabel(version)}</p>)}
      </div>}
    </div>
    <dl className="overview-findings">
      {findings.map(({ metric, reason, absoluteChange, relativeChange }) => <div key={metric}>
        <dt>{findingLabels[metric]}</dt>
        <dd>Selected period · {trendValue(metric, kpis)}</dd>
        {prior && <dd>Prior period · {trendValue(metric, prior.kpis)}</dd>}
        {reason ? <dd>Change unavailable · {findingReasons[reason]}</dd> : absoluteChange !== null && <dd>
          Absolute change · {metric === 'behaviorShare' ? changeLabel(absoluteChange * 100, ' percentage points')
            : changeLabel(absoluteChange, metric === 'incidentRate' ? ' incidents per monitored hour' : ' warnings per monitored hour')}
          {relativeChange !== null && ' · Relative change ' + changeLabel(relativeChange * 100, '%')}
        </dd>}
      </div>)}
    </dl>
  </section>;
}

export function OverviewPatterns({ snapshot }: { snapshot: ReadySnapshot }) {
  return <>
    <BehaviorRanking rows={snapshot.result.behaviors} />
    <BehaviorOverlap snapshot={snapshot} />
    <ElapsedRates bands={snapshot.result.bands} />
    <TimeOfDayRates buckets={snapshot.result.timeOfDay} timeZone={snapshot.scope.timeZone} />
    <ConfidenceDistributionsSection
      distributions={snapshot.result.confidenceDistributions}
      headingId="overview-confidence"
      scopeLabel="Selected period · pooled across eligible sessions"
      tableContainerClassName="overview-table-scroll"
    />
    <PeriodFindings snapshot={snapshot} />
  </>;
}
