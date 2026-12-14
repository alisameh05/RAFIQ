import Link from 'next/link';
import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, AnimatedTabs, Banner, DataTable, NumberTicker, SpotlightCard } from '../pen';
import { behaviorNames, rangeNames, sessionDate, sessionScopeLabel, trendMetrics, trendNames, type BehaviorRow, type Kpis,
  type ReadySnapshot, type SessionOption, type Snapshot, type TrendMetric, type TrendPoint } from './overview-contract';
import { sessionHref } from './session-contract';
import { availability, coverage, dayLabel, duration, durationLabel, exact, exposure, percent, periodLabel, quantity,
  trendValue } from './overview-format';
import { OverviewJump, OverviewPatterns } from './overview-patterns';

type Indicator = { name: string; value: number | null; unit?: string; summary: string; exact: string; low?: boolean };

function indicators(metric: Kpis): Indicator[] {
  const behavior = metric.behaviorMs === null ? null : duration(metric.behaviorMs);
  return [
    { name: 'Completed sessions', value: metric.sessions,
      summary: (metric.monitoredMs / 3_600_000).toLocaleString(undefined, { maximumFractionDigits: 3 }) + ' monitored hours',
      exact: quantity(metric.monitoredMs, 'monitored ms') },
    { name: 'Incidents', value: metric.incidents, summary: trendValue('incidentRate', metric), exact: quantity(metric.incidents, 'incidents') },
    { name: 'Time with detected behavior', value: behavior && behavior.value, unit: behavior?.unit,
      summary: metric.behaviorShare === null ? trendValue('behaviorShare', metric) : percent(metric.behaviorShare) + ' of monitored time',
      exact: quantity(metric.behaviorMs, 'ms') + (metric.behaviorShare === null ? '' : ' · ' + exact(metric.behaviorShare) + ' ratio') },
    { name: 'Observation coverage', value: metric.coverage === null ? null : metric.coverage * 100, unit: '%',
      summary: durationLabel(metric.usableMs) + ' of ' + durationLabel(metric.monitoredMs) + ' usable',
      exact: quantity(metric.usableMs, 'usable ms') + ' / ' + quantity(metric.monitoredMs, 'monitored ms'),
      low: metric.coverage !== null && metric.coverage < 0.9 },
    { name: 'Warnings', value: metric.warnings, summary: trendValue('warningRate', metric), exact: quantity(metric.warnings, 'warnings') },
  ];
}

function decimals(value: number, unit?: string) {
  const digits = unit === '%' ? 1 : 2;
  return Number.isInteger(value) ? 0 : Math.min(digits, (String(Number(value.toFixed(digits))).split('.')[1] ?? '').length);
}

export function AppliedScope({ snapshot, previous = false }: { snapshot: Snapshot; previous?: boolean }) {
  const { scope, periodFrom, periodThrough } = snapshot;
  return <section aria-label="Applied scope" className="overview-applied">
    <p>{periodFrom && periodThrough ? periodLabel(periodFrom, periodThrough, true) : 'No available dates'} · {scope.timeZone}</p>
    <p>{previous && <strong>Previous result · </strong>}{rangeNames[scope.range.kind]}
      {' · ' + sessionScopeLabel(scope.sessionIds, snapshot.options, scope.timeZone)}
      {' · ' + (scope.behaviors.length === Object.keys(behaviorNames).length ? 'All behaviors'
        : scope.behaviors.map(code => behaviorNames[code]).join(', '))}</p>
  </section>;
}

function bucketDates(point: TrendPoint) {
  return point.from === point.through ? point.from : point.from + ' through ' + point.through;
}

function partialWeek(point: TrendPoint, grouping: Snapshot['grouping']) {
  return grouping === 'week' && Date.parse(point.through) - Date.parse(point.from) < 6 * 86_400_000 ? ' (partial week)' : '';
}

type SourceVersion = { localDate: string; label: string };

function sourceVersions(snapshot: ReadySnapshot): SourceVersion[] {
  const ids = new Set(snapshot.sourceIds);
  const { periodFrom, periodThrough } = snapshot;
  if (!periodFrom || !periodThrough) return [];
  return snapshot.options
    .filter(option => ids.has(option.sessionId) && option.localDate >= periodFrom && option.localDate <= periodThrough)
    .map(({ localDate, versions }) => ({ localDate, label: versionLabel(versions) }));
}

function versionLabel(versions: SessionOption['versions']) {
  return 'Catalog ' + versions.catalog + ' · Model ' + versions.model + ' · Policy ' + versions.policy;
}

/** Rounds the axis to a step that keeps two even gridlines above a common zero. */
function axisStep(max: number) {
  if (!max) return 1;
  const size = 10 ** Math.floor(Math.log10(max / 2));
  return [1, 2, 3, 5, 10].map(step => step * size).find(step => step * 2 >= max) ?? max / 2;
}

const trendCounts: Record<TrendMetric, { label: string; value: (point: TrendPoint) => string }> = {
  incidentRate: { label: 'Incidents', value: point => point.incidents === null ? '—' : exact(point.incidents) },
  warningRate: { label: 'Warnings', value: point => point.warnings === null ? '—' : exact(point.warnings) },
  behaviorShare: { label: 'Detected time', value: point => point.behaviorMs === null ? '—'
    : durationLabel(point.behaviorMs) + ' · ' + quantity(point.behaviorMs, 'ms') },
};

const plot = { height: 160, top: 15, floor: 125 };

function PeriodTrend({ snapshot }: { snapshot: ReadySnapshot }) {
  const [metric, setMetric] = useState<TrendMetric>('incidentRate');
  const [inspected, setInspected] = useState(0);
  const [pinned, setPinned] = useState<number | null>(null);
  const { grouping, result: { trend: points } } = snapshot;
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const at = Math.min(pinned ?? inspected, points.length - 1);
  const selected = points[at];
  const step = axisStep(Math.max(0, ...points.map(point => point[metric] ?? 0)));
  const x = (index: number) => points.length === 1 ? 50 : index / (points.length - 1) * 100;
  const y = (value: number | null) => plot.floor - (value ?? 0) / (step * 2) * (plot.floor - plot.top);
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
  const label = (point: TrendPoint) => periodLabel(point.from, point.through) + partialWeek(point, grouping);
  const zeros = points.filter(point => point[metric] === 0).map(label);
  const gaps = points.some(point => point[metric] === null);
  const tick = (value: number) => metric === 'behaviorShare' ? percent(value) : value.toLocaleString(undefined, { maximumFractionDigits: 2 });

  const onPointKey = (event: KeyboardEvent, index: number) => {
    const target = event.key === 'ArrowLeft' ? index - 1 : event.key === 'ArrowRight' ? index + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : null;
    if (target === null) return;
    event.preventDefault();
    buttons.current.get(Math.max(0, Math.min(points.length - 1, target)))?.focus();
  };
  // Thirty daily points sit closer than a finger, so the pointer inspects the nearest one.
  const nearest = (event: PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = box.width ? (event.clientX - box.left) / box.width : 0;
    return Math.max(0, Math.min(points.length - 1, Math.round(share * (points.length - 1))));
  };

  return <section aria-labelledby="overview-trend">
    <h2 id="overview-trend">Period trend</h2>
    <p>{grouping === 'day' ? 'Daily buckets' : 'Monday-starting weeks · boundary weeks may be partial'}
      {snapshot.periodFrom && snapshot.periodThrough && ' · ' + periodLabel(snapshot.periodFrom, snapshot.periodThrough)}
      {' · ' + snapshot.scope.timeZone}</p>
    <fieldset>
      <legend className="sr-only">Measure</legend>
      <AnimatedTabs label="Measure" choices={trendMetrics.map(name => ({
        value: name, label: trendNames[name], selected: metric === name, onSelect: () => setMetric(name),
      }))} />
    </fieldset>
    {new Set(versions.map(version => version.label)).size > 1 && <Banner tone="warning" role="note" className="overview-withheld">
      Versions differ in this scope. Trend lines pause where comparability is unverified.</Banner>}
    {points.length > 0 && <div className="overview-plot" onPointerMove={event => setInspected(nearest(event))}
      onClick={event => {
        if (event.target instanceof Element && event.target.closest('button')) return;
        const index = nearest(event);
        setPinned(pinned === index ? null : index);
      }}>
      <svg viewBox={'0 0 100 ' + plot.height} preserveAspectRatio="none" aria-hidden="true">
        {[0, 1, 2].map(line => <line key={line} x1={0} x2={100} y1={y(step * line)} y2={y(step * line)} />)}
        <path d={path} />
      </svg>
      {[0, 1, 2].map(line => <span key={line} className="overview-axis-value" aria-hidden="true"
        style={{ insetBlockStart: y(step * line) }}>{tick(step * line)}</span>)}
      {points.map((point, index) => <button key={point.from} type="button"
        ref={node => { if (node) buttons.current.set(index, node); else buttons.current.delete(index); }}
        className="overview-plot-point" data-gap={point[metric] === null || undefined} data-inspected={at === index || undefined}
        style={{ insetInlineStart: x(index) + '%', insetBlockStart: y(point[metric]) }}
        tabIndex={index === Math.min(inspected, points.length - 1) ? 0 : -1} aria-pressed={pinned === index}
        aria-label={bucketDates(point) + partialWeek(point, grouping) + ' · ' + trendValue(metric, point)}
        onKeyDown={event => onPointKey(event, index)}
        onFocus={() => { setInspected(index); setPinned(null); }}
        onClick={() => setPinned(pinned === index ? null : index)}><span /></button>)}
      <span className="overview-axis-date" data-edge="start">{dayLabel(points[0].from)}</span>
      {points.length > 4 && <span className="overview-axis-date" style={{ insetInlineStart: x(Math.floor((points.length - 1) / 2)) + '%' }}>
        {dayLabel(points[Math.floor((points.length - 1) / 2)].from)}</span>}
      {points.length > 1 && <span className="overview-axis-date" data-edge="end">{dayLabel(points[points.length - 1].through)}</span>}
    </div>}
    {selected && <p className="overview-readout" role="status">
      <strong>{label(selected)} · {trendValue(metric, selected)}{pinned !== null && ' · Pinned'}</strong>
      <span>{exposure(selected)} · {durationLabel(selected.usableMs)} usable, coverage {coverage(selected)}
        {' · ' + selected.observableSessions + ' observable of ' + selected.sessions + ' ready sessions'}</span>
    </p>}
    {(zeros.length > 0 || gaps) && <p className="overview-note">
      {zeros.length > 0 && (zeros.length > 3 ? zeros.length + ' periods' : zeros.join(', ')) + ' recorded zero. '}
      {gaps && 'Gaps indicate ' + (grouping === 'day' ? 'days' : 'weeks') + ' without monitored exposure or usable observation.'}</p>}
    <p className="overview-note">Arrow keys inspect dates. Enter pins the readout.</p>
    <div className="overview-links">
      <AnimatedDisclosure native label="View trend data" triggerClassName="overview-button">
        <DataTable className="overview-table-scroll" caption="Trend exact values" regionLabel="Trend data table"
          columns={[grouping === 'day' ? 'Local day' : 'Dates in scope', trendNames[metric], trendCounts[metric].label,
            'Monitored', 'Usable time · coverage', 'Observable / ready sessions']}>
          {points.map(point => <tr key={point.from}>
            <th scope="row">{bucketDates(point)}{partialWeek(point, grouping)}</th><td>{trendValue(metric, point)}</td>
            <td>{trendCounts[metric].value(point)}</td><td>{exposure(point)}</td>
            <td>{durationLabel(point.usableMs)} · {coverage(point)}</td>
            <td>{point.observableSessions} / {point.sessions}</td>
          </tr>)}
        </DataTable>
      </AnimatedDisclosure>
      <nav aria-label="Analysis sections">
        <OverviewJump target="overview-compare" label="Compare sessions" />
        <OverviewJump target="overview-findings" label="Findings" />
      </nav>
    </div>
  </section>;
}

type Column = { sessionId: string; kpis: Kpis; behaviors: BehaviorRow[]; option: SessionOption };
const unavailable = (column: Column) => 'Unavailable · ' + availability(column.kpis);

function Cell({ value, children }: { value: string; children?: ReactNode }) {
  return <td><strong>{value}</strong>{children && <small>{children}</small>}</td>;
}

function behaviorRow(column: Column, code: BehaviorRow['behavior']) {
  const row = column.behaviors.find(item => item.behavior === code);
  return row?.eligibleSessions ? row : undefined;
}

function SessionComparison({ snapshot, onOpenSession }: {
  snapshot: ReadySnapshot; onOpenSession: (sessionId: string) => void;
}) {
  const { result, scope } = snapshot;
  const table = useRef<HTMLDivElement>(null);
  const [first, setFirst] = useState(0);
  const columns = result.comparison.flatMap((item): Column[] => {
    const option = snapshot.options.find(candidate => candidate.sessionId === item.sessionId);
    return option ? [{ ...item, option }] : [];
  });
  const versions = [...new Set(columns.map(column => versionLabel(column.option.versions)))];
  const headers = () => [...(table.current?.querySelectorAll<HTMLElement>('thead th') ?? [])];

  function showColumns(index: number) {
    const [label, ...sessions] = headers();
    if (!label || !sessions[index]) return;
    table.current?.scrollTo({ left: sessions[index].offsetLeft - label.offsetWidth });
    setFirst(index);
  }

  return <section aria-labelledby="overview-compare-title" id="overview-compare" tabIndex={-1}>
    <h2 id="overview-compare-title">Compare sessions</h2>
    {columns.length > 1 && <>
      <p>{versions.length === 1 ? 'Version context for every selected session: ' + versions[0]
        : 'Versions differ between these sessions. Compare their figures with each version in view.'}</p>
      <p>{columns.length} of 4 selected · {scope.timeZone}</p>
    </>}
    <Link className="overview-button" href={privatePath('sessions')} prefetch={false}>Back to Sessions</Link>
    {columns.length < 2 ? <p>All eligible sessions contribute to the overview. Choose two to four ready sessions in the Sessions
      filter to compare.</p> : <>
      {columns.length > 2 && <p className="overview-pair">Session comparison · columns {first + 1}–{Math.min(first + 2, columns.length)} of {columns.length}</p>}
      <div className="overview-table-scroll overview-compare-table" ref={table} tabIndex={0} role="region" aria-label="Comparison table"
        onScroll={event => {
          const [label, ...sessions] = headers();
          if (!label) return;
          const left = event.currentTarget.scrollLeft + label.offsetWidth;
          setFirst(Math.max(0, sessions.findIndex(header => header.offsetLeft + header.offsetWidth / 2 > left)));
        }}>
        <table aria-label="Selected session metrics">
          <thead><tr><th scope="col">Metric</th>{columns.map(({ sessionId, option }) => <th scope="col" key={sessionId}>
            <time dateTime={option.startedAt}>{sessionDate(option, scope.timeZone)}</time></th>)}</tr></thead>
          <tbody>
            <tr><th scope="row">Monitored time</th>{columns.map(({ sessionId, kpis }) =>
              <Cell key={sessionId} value={durationLabel(kpis.monitoredMs)}>{quantity(kpis.monitoredMs, 'ms')}</Cell>)}</tr>
            <tr><th scope="row">Usable observation</th>{columns.map(({ sessionId, kpis }) =>
              <Cell key={sessionId} value={durationLabel(kpis.usableMs) + ' · ' + percent(kpis.coverage)}>
                {quantity(kpis.usableMs, 'ms')}{kpis.coverage !== null && kpis.coverage < 0.9 && ' · Low coverage'}</Cell>)}</tr>
            <tr><th scope="row">Completed sessions</th>{columns.map(({ sessionId, kpis }) =>
              <Cell key={sessionId} value={exact(kpis.sessions)} />)}</tr>
            <tr><th scope="row">Incidents / rate</th>{columns.map(column => column.kpis.incidents === null
              ? <Cell key={column.sessionId} value={unavailable(column)} />
              : <Cell key={column.sessionId} value={exact(column.kpis.incidents)}>{trendValue('incidentRate', column.kpis)}</Cell>)}</tr>
            <tr><th scope="row">Detected time / share</th>{columns.map(column => column.kpis.behaviorMs === null
              ? <Cell key={column.sessionId} value={unavailable(column)} />
              : <Cell key={column.sessionId} value={durationLabel(column.kpis.behaviorMs) + ' · ' + percent(column.kpis.behaviorShare)}>
                {quantity(column.kpis.behaviorMs, 'ms')}</Cell>)}</tr>
            <tr><th scope="row">Issued warnings / rate</th>{columns.map(column => column.kpis.warnings === null
              ? <Cell key={column.sessionId} value={unavailable(column)} />
              : <Cell key={column.sessionId} value={exact(column.kpis.warnings)}>{trendValue('warningRate', column.kpis)}</Cell>)}</tr>
            {scope.behaviors.map(code => <tr key={code}><th scope="row">{behaviorNames[code]} · detections / duration</th>
              {columns.map(column => {
                const row = behaviorRow(column, code);
                return row ? <Cell key={column.sessionId} value={quantity(row.count, 'detections') + ' · ' + durationLabel(row.durationMs)}>
                  {quantity(row.durationMs, 'ms')}</Cell> : <Cell key={column.sessionId} value="Unavailable">0 observable sessions</Cell>;
              })}</tr>)}
            {scope.behaviors.map(code => <tr key={code}><th scope="row">{behaviorNames[code]} · observable share</th>
              {columns.map(column => {
                const row = behaviorRow(column, code);
                return row ? <Cell key={column.sessionId} value={row.detectedSessions + '/' + row.eligibleSessions}>
                  Coverage {percent(row.coverage)}</Cell>
                  : <Cell key={column.sessionId} value="Unavailable">0 observable sessions</Cell>;
              })}</tr>)}
            <tr><th scope="row">Version context</th>{columns.map(({ sessionId, option }) =>
              <td key={sessionId}>{versionLabel(option.versions)}</td>)}</tr>
            <tr><th scope="row">Session detail</th>{columns.map(({ sessionId }) => <td key={sessionId}>
              <Link id={'compare-link-' + sessionId} href={sessionHref('detail', sessionId)} prefetch={false}
                onNavigate={() => onOpenSession(sessionId)}>Open session detail</Link></td>)}</tr>
          </tbody>
        </table>
      </div>
      {columns.length > 2 && <div className="overview-pair">
        {first > 0 && <button type="button" className="overview-button" onClick={() => showColumns(Math.max(0, first - 2))}>Previous two sessions</button>}
        {first + 2 < columns.length && <button type="button" className="overview-button"
          onClick={() => showColumns(Math.min(first + 2, columns.length - 2))}>Next two sessions</button>}
      </div>}
    </>}
  </section>;
}

export function OverviewResults({ snapshot, onOpenSession }: {
  snapshot: ReadySnapshot; onOpenSession: (sessionId: string) => void;
}) {
  const { kpis, provenance } = snapshot.result;
  return <div id="overview-results" className="overview-results" tabIndex={-1}>
    <section aria-label="Overview metrics" className="overview-kpis">
      {indicators(kpis).map(({ name, value, unit, summary, exact: figure, low }) => <SpotlightCard key={name}>
        <h3>{name}</h3>
        <strong data-unavailable={value === null || undefined}>{value === null ? 'Unavailable'
          : <><NumberTicker value={value} decimals={decimals(value, unit)} />{unit}</>}</strong>
        <p>{summary}</p>
        <small>{figure}</small>
        {low && <small className="overview-low">Low coverage</small>}
      </SpotlightCard>)}
    </section>
    <PeriodTrend snapshot={snapshot} />
    <SessionComparison snapshot={snapshot} onOpenSession={onOpenSession} />
    <OverviewPatterns snapshot={snapshot} />
    <section aria-label="Analysis method">
      <AnimatedDisclosure native label="Analysis method" triggerClassName="overview-button">
        <p>Validated R method {provenance.methodVersion} · Observation unit per session</p>
        <p>Input revision {provenance.inputRevision}</p>
        <ul>{[...new Set(sourceVersions(snapshot).map(version => version.label))].map(label => <li key={label}>{label}</li>)}</ul>
      </AnimatedDisclosure>
    </section>
  </div>;
}
