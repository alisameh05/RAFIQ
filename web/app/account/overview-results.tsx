
import Link from 'next/link';
import { useRef, useState, type KeyboardEvent } from 'react';
import { privatePath } from '../account-entry/return';
import { behaviorNames, rangeNames, sessionDate, sessionScopeLabel, trendMetrics, trendNames, type BehaviorRow, type Kpis,
  type ReadySnapshot, type Snapshot, type TrendMetric, type TrendPoint } from './overview-contract';
import { sessionHref } from './session-contract';

function exact(value: number) {
  return value.toLocaleString(undefined, { maximumSignificantDigits: 21 });
}

function quantity(value: number | null, unit: string) {
  return value === null ? 'Unavailable' : exact(value) + ' ' + unit;
}

function ratio(value: number | null) {
  return value === null ? 'Unavailable' : (value * 100).toLocaleString(undefined, { maximumFractionDigits: 3 }) + '% (' + exact(value) + ' ratio)';
}

function coverage(metric: Kpis) {
  return ratio(metric.coverage) + (metric.coverage !== null && metric.coverage < 0.9 ? ' · Low coverage' : '');
}

function availability(metric: Kpis) {
  return !metric.monitoredMs ? 'No monitored exposure' : !metric.observableSessions ? 'No usable observations' : '';
}

function exposure(metric: Kpis) {
  const hours = (metric.monitoredMs / 3_600_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
  return hours + ' monitored hours · ' + quantity(metric.monitoredMs, 'ms');
}

function trendValue(metric: TrendMetric, values: Kpis) {
  const value = values[metric];
  if (value === null) return 'Unavailable · ' + availability(values);
  if (metric === 'behaviorShare') return ratio(value);
  return quantity(value, trendNames[metric].toLowerCase());
}

function kpiRows(metric: Kpis) {
  return [
    { name: 'Completed sessions', primary: exact(metric.sessions), evidence: exposure(metric) },
    { name: 'Incidents', primary: quantity(metric.incidents, 'incidents'),
      evidence: trendValue('incidentRate', metric) },
    { name: 'Time with detected behavior', primary: quantity(metric.behaviorMs, 'ms'),
      evidence: trendValue('behaviorShare', metric) },
    { name: 'Observation coverage', primary: coverage(metric),
      evidence: quantity(metric.usableMs, 'usable ms') + ' / ' + quantity(metric.monitoredMs, 'monitored ms') },
    { name: 'Warnings', primary: quantity(metric.warnings, 'warnings'),
      evidence: trendValue('warningRate', metric) },
  ];
}

export function AppliedScope({ snapshot, previous = false }: { snapshot: Snapshot; previous?: boolean }) {
  const { scope, counts, periodFrom, periodThrough } = snapshot;
  return <section aria-label="Applied scope" className="overview-applied">
    <h2>{previous ? 'Previous result · applied scope' : 'Applied scope'}</h2>
    <p><strong>{rangeNames[scope.range.kind]}</strong>
      {periodFrom && periodThrough ? ' · ' + periodFrom + ' through ' + periodThrough + ' (inclusive)' : ' · No available dates'}
      {' · ' + scope.timeZone}</p>
    <p>{sessionScopeLabel(scope.sessionIds, snapshot.options, scope.timeZone)}
      {' · ' + scope.behaviors.map(code => behaviorNames[code]).join(', ')}</p>
    <p>{counts.ready} ready · {counts.syncing} syncing · {counts.unavailable} unavailable</p>
  </section>;
}

function bucketLabel(point: TrendPoint, grouping: Snapshot['grouping']) {
  const dates = point.from === point.through ? point.from : point.from + ' through ' + point.through;
  const interval = Date.parse(point.through) - Date.parse(point.from);
  return grouping === 'week' && interval < 6 * 86_400_000 ? dates + ' (partial week)' : dates;
}

function sourceVersions(snapshot: ReadySnapshot) {
  const ids = new Set(snapshot.sourceIds);
  return snapshot.options.filter(option => ids.has(option.sessionId)).map(({ localDate, versions }) => ({
    localDate, label: 'Catalog ' + versions.catalog + ' · Model ' + versions.model + ' · Policy ' + versions.policy,
  }));
}

function PeriodTrend({ snapshot }: { snapshot: ReadySnapshot }) {
  const [metric, setMetric] = useState<TrendMetric>('incidentRate');
  const [inspected, setInspected] = useState(0);
  const [pinned, setPinned] = useState<number | null>(null);
  const points = snapshot.result.trend;
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const selected = points[Math.min(pinned ?? inspected, points.length - 1)];
  const width = Math.max(540, 42 * points.length + 32);
  const x = (index: number) => 22 + (width - 44) * (points.length === 1 ? 0.5 : index / (points.length - 1));
  const max = Math.max(0, ...points.map(point => point[metric] ?? 0));
  const y = (value: number | null) => value === null ? 146 : 124 - (max > 0 ? value / max * 101 : 0);
  const versions = sourceVersions(snapshot);
  const bucketVersions = points.map(point => new Set(versions
    .filter(version => point.from <= version.localDate && version.localDate <= point.through)
    .map(version => version.label)));
  const path = points.map((point, index) => {
    if (point[metric] === null) return '';
    const current = bucketVersions[index];
    const prior = bucketVersions[index - 1];
    const comparable = index > 0 && points[index - 1][metric] !== null && current.size === 1
      && prior.size === 1 && prior.has([...current][0]);
    return (comparable ? 'L' : 'M') + x(index) + ' ' + y(point[metric]);
  }).join(' ');
  const onPointKey = (event: KeyboardEvent, index: number) => {
    const target = event.key === 'ArrowLeft' ? index - 1 : event.key === 'ArrowRight' ? index + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : null;
    if (target === null) return;
    event.preventDefault();
    buttons.current.get(Math.max(0, Math.min(points.length - 1, target)))?.focus();
  };
  return <section aria-labelledby="overview-trend">
    <div className="overview-section-header">
      <h2 id="overview-trend">Period trend</h2>
      <a href="#overview-compare">Compare sessions</a>
    </div>
    <fieldset className="overview-controls">
      <legend>Measure</legend>
      {trendMetrics.map(name => <label key={name}>
        <input type="radio" name="overview-measure" checked={metric === name} onChange={() => setMetric(name)} />
        {trendNames[name]}
      </label>)}
    </fieldset>
    <p>{snapshot.grouping === 'day' ? 'Daily buckets' : 'Monday-starting weeks · boundary weeks may be partial'}
      {' · ' + snapshot.scope.timeZone}</p>
    {new Set(versions.map(version => version.label)).size > 1 &&
      <p>Versions differ in this scope. Trend lines pause where comparability is unverified.</p>}
    {points.length > 0 && <div className="overview-plot-scroll">
      <div className="overview-plot" style={{ minInlineSize: width, aspectRatio: width + ' / 168' }}>
        <svg viewBox={'0 0 ' + width + ' 168'} preserveAspectRatio="none" aria-hidden="true">
          <line x1={16} x2={width - 16} y1={124} y2={124} />
          <path d={path} />
        </svg>
        {points.map((point, index) => <button key={point.from} type="button"
          ref={node => { if (node) buttons.current.set(index, node); else buttons.current.delete(index); }}
          className="overview-plot-point" data-gap={point[metric] === null || undefined}
          style={{ insetInlineStart: (x(index) / width * 100) + '%', insetBlockStart: (y(point[metric]) / 168 * 100) + '%' }}
          tabIndex={index === Math.min(inspected, points.length - 1) ? 0 : -1}
          aria-pressed={pinned === index} aria-label={bucketLabel(point, snapshot.grouping) + ' · ' + trendValue(metric, point)}
          onKeyDown={event => onPointKey(event, index)}
          onFocus={() => { setInspected(index); setPinned(null); }} onPointerEnter={() => setInspected(index)}
          onClick={() => setPinned(pinned === index ? null : index)}><span /></button>)}
        <span className="overview-axis-first">{points[0].from}</span>
        {points.length > 1 && <span className="overview-axis-last">{points[points.length - 1].through}</span>}
      </div>
    </div>}
    {selected && <p className="overview-readout" role="status">
      <strong>{bucketLabel(selected, snapshot.grouping)} · {trendValue(metric, selected)}</strong>
      {' · ' + exposure(selected) + ' · Coverage ' + coverage(selected)}
      {' · ' + selected.observableSessions + ' observable of ' + selected.sessions + ' ready sessions'}
      {pinned !== null && ' · Pinned'}
    </p>}
    <details>
      <summary>View trend data</summary>
      <div className="overview-table-scroll" tabIndex={0} role="region" aria-label="Trend data table">
        <table aria-label="Trend exact values">
          <thead><tr><th scope="col">Period</th><th scope="col">{trendNames[metric]}</th>
            <th scope="col">Exposure</th><th scope="col">Coverage</th><th scope="col">Observable / ready sessions</th></tr></thead>
          <tbody>{points.map(point => <tr key={point.from}>
            <th scope="row">{bucketLabel(point, snapshot.grouping)}</th><td>{trendValue(metric, point)}</td>
            <td>{exposure(point)}</td><td>{coverage(point)}</td>
            <td>{point.observableSessions} / {point.sessions}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </details>
  </section>;
}

function behaviorCell(row: BehaviorRow | undefined) {
  if (!row?.eligibleSessions) return 'Unavailable · 0 observable sessions';
  return quantity(row.count, 'detections') + ' · ' + quantity(row.durationMs, 'ms') + ' · '
    + row.detectedSessions + ' of ' + row.eligibleSessions + ' observable sessions (' + ratio(row.sessionShare) + ')';
}

function SessionComparison({ snapshot, onOpenSession }: {
  snapshot: ReadySnapshot; onOpenSession: (sessionId: string) => void;
}) {
  const { result, scope } = snapshot;
  const columns = result.comparison.flatMap(result => {
    const option = snapshot.options.find(option => option.sessionId === result.sessionId);
    return option ? [{ ...result, option, rows: kpiRows(result.kpis) }] : [];
  });
  return <section aria-labelledby="overview-compare">
    <div className="overview-section-header">
      <h2 id="overview-compare">Compare sessions</h2>
      <Link href={privatePath('sessions')} prefetch={false}>Back to Sessions</Link>
    </div>
    {columns.length < 2 ? <p>Choose two to four ready sessions in the Sessions filter to compare.</p>
      : <div className="overview-table-scroll" tabIndex={0} role="region" aria-label="Comparison table">
        <table aria-label="Selected session metrics">
          <thead><tr><th scope="col">Metric</th>{columns.map(({ sessionId, option, kpis }) => <th scope="col" key={sessionId}>
            <time dateTime={option.startedAt}>{sessionDate(option, scope.timeZone)}</time>
            <small>{exposure(kpis)} · Coverage {coverage(kpis)}</small>
            <small>Catalog {option.versions.catalog} · Model {option.versions.model} · Policy {option.versions.policy}</small>
            <Link id={'compare-link-' + sessionId} href={sessionHref('detail', sessionId)} prefetch={false}
              onNavigate={() => onOpenSession(sessionId)}>Open session detail</Link>
          </th>)}</tr></thead>
          <tbody>
            {columns[0].rows.map(({ name }, index) => <tr key={name}><th scope="row">{name}</th>
              {columns.map(({ sessionId, rows }) => {
                const { primary, evidence } = rows[index];
                return <td key={sessionId}><strong>{primary}</strong><small>{evidence}</small></td>;
              })}
            </tr>)}
            {scope.behaviors.map(code => <tr key={code}><th scope="row">{behaviorNames[code]}</th>
              {columns.map(({ sessionId, behaviors }) =>
                <td key={sessionId}>{behaviorCell(behaviors.find(row => row.behavior === code))}
                  <small>Coverage {ratio(behaviors.find(row => row.behavior === code)?.coverage ?? null)}</small></td>)}</tr>)}
          </tbody>
        </table>
      </div>}
  </section>;
}

export function OverviewResults({ snapshot, onOpenSession }: {
  snapshot: ReadySnapshot; onOpenSession: (sessionId: string) => void;
}) {
  const { kpis, behaviors, provenance } = snapshot.result;
  return <>
    <section aria-label="Overview metrics" className="session-kpis">
      {kpiRows(kpis).map(row => <article key={row.name}>
        <h3>{row.name}</h3><strong>{row.primary}</strong><small>{row.evidence}</small>
      </article>)}
    </section>
    <PeriodTrend snapshot={snapshot} />
    <SessionComparison snapshot={snapshot} onOpenSession={onOpenSession} />
    <section aria-labelledby="overview-behavior">
      <h2 id="overview-behavior">Behavior eligibility</h2>
      <div className="overview-table-scroll" tabIndex={0} role="region" aria-label="Behavior eligibility table">
        <table aria-label="Behavior breakdown">
          <thead><tr><th scope="col">Behavior</th><th scope="col">Observation coverage</th>
            <th scope="col">Detections, duration and eligible sessions</th></tr></thead>
          <tbody>{behaviors.map(row => <tr key={row.behavior}>
            <th scope="row">{behaviorNames[row.behavior]}</th>
            <td>{ratio(row.coverage)} · {quantity(row.usableMs, 'usable ms')}</td>
            <td>{behaviorCell(row)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <details><summary>Analysis method</summary>
        <p>Validated R method {provenance.methodVersion} · Observation unit per session</p>
        <p>Input revision {provenance.inputRevision}</p>
        <ul>{[...new Set(sourceVersions(snapshot).map(version => version.label))]
          .map(label => <li key={label}>{label}</li>)}</ul>
      </details>
    </section>
  </>;
}
