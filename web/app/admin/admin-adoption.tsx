'use client';

import { Skeleton, NumberTicker, SpotlightCard, StaggerList } from '../pen';

import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  type Adoption,
  type AdoptionMetric,
  type AdoptionPoint,
  type AdoptionRange,
  type AdminRequest,
  AdminProblem,
} from './admin-contract';

const SUPPRESSED_TEXT = 'Hidden to protect participant privacy';
const EXACT_TOTAL_UNAVAILABLE_TEXT = 'Exact total unavailable';

type PresetKind = AdoptionRange['kind'];

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function formatCount(value: number): string {
  return new Intl.NumberFormat().format(value);
}

function formatMetricText(
  metric: AdoptionMetric,
  { isActiveTotal = false }: { isActiveTotal?: boolean } = {},
): string {
  if (metric.status === 'available' && metric.value !== null) {
    return formatCount(metric.value);
  }
  if (metric.status === 'suppressed') {
    return SUPPRESSED_TEXT;
  }
  if (metric.status === 'incomplete') {
    return 'Incomplete data — awaiting durable sync or cohort completion.';
  }
  if (isActiveTotal && (metric.reason === 'expired' || metric.reason === 'deleted' || metric.reason === 'sourceUnavailable')) {
    return EXACT_TOTAL_UNAVAILABLE_TEXT;
  }
  return 'Data unavailable';
}

function formatConversion(metric: AdoptionMetric, denominatorLabel: string): string {
  if (metric.status === 'suppressed') return SUPPRESSED_TEXT;
  if (metric.status === 'incomplete') return 'Incomplete data';
  if (metric.status !== 'available' || metric.value === null) return 'Rate unavailable';
  const pct = `${Math.round(metric.value * 1000) / 10}%`;
  if (metric.denominator !== null && metric.denominator > 0) {
    return `${pct} (${formatCount(Math.round(metric.value * metric.denominator))} of ${formatCount(metric.denominator)} ${denominatorLabel})`;
  }
  return pct;
}

function formatTimestamp(iso: string | null, timeZone: string): string {
  if (!iso) return 'Coverage unknown';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

function bucketLabel(point: AdoptionPoint): string {
  return point.from === point.through ? point.from : `${point.from} to ${point.through}`;
}

function rangeSummaryLabel(range: AdoptionRange, data: Adoption | null): string {
  const base =
    range.kind === 'last7Days'
      ? 'Last 7 days'
      : range.kind === 'last30Days'
        ? 'Last 30 days'
        : range.kind === 'allHistory'
          ? 'All history'
          : 'Custom dates';
  if (data?.from && data?.through) {
    return `${base} (${data.from} to ${data.through})`;
  }
  if (range.kind === 'custom') {
    return `${base} (${range.from} to ${range.through})`;
  }
  return base;
}

function TrendLineChart({
  title,
  metricKey,
  trend,
  inspectedIndex,
  onInspect,
}: {
  title: string;
  metricKey: 'activeDrivers' | 'completedSessions';
  trend: AdoptionPoint[];
  inspectedIndex: number | null;
  onInspect: (idx: number | null) => void;
}) {
  const width = 520;
  const height = 160;
  const padLeft = 40;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const availableValues = trend
    .map((p) => p[metricKey])
    .filter((m) => m.status === 'available' && m.value !== null)
    .map((m) => m.value as number);
  const maxVal = availableValues.length > 0 ? Math.max(...availableValues, 1) : 1;

  const xFor = (idx: number) =>
    trend.length <= 1 ? padLeft + plotW / 2 : padLeft + (idx / (trend.length - 1)) * plotW;
  const yFor = (val: number) => padTop + plotH - (val / maxVal) * plotH;

  // Build straight segments ONLY between adjacent available points; never bridge suppressed/unavailable gaps.
  const segments: Array<{ x1: number; y1: number; x2: number; y2: number; key: string }> = [];
  for (let i = 0; i < trend.length - 1; i++) {
    const cur = trend[i][metricKey];
    const nxt = trend[i + 1][metricKey];
    if (cur.status === 'available' && cur.value !== null && nxt.status === 'available' && nxt.value !== null) {
      segments.push({
        x1: xFor(i),
        y1: yFor(cur.value),
        x2: xFor(i + 1),
        y2: yFor(nxt.value),
        key: `${i}-${i + 1}`,
      });
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (trend.length === 0) return;
    const current = inspectedIndex ?? 0;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      onInspect(Math.min(trend.length - 1, current + 1));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onInspect(Math.max(0, current - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      onInspect(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      onInspect(trend.length - 1);
    }
  };

  return (
    <div className="admin-adoption-chart-card">
      <h3>{title}</h3>
      <div
        className="admin-adoption-chart-focus"
        tabIndex={0}
        role="group"
        aria-label={`${title} trend chart. Use Left and Right arrow keys to inspect buckets.`}
        onFocus={() => {
          if (inspectedIndex === null && trend.length > 0) onInspect(0);
        }}
        onKeyDown={handleKeyDown}
      >
        <svg viewBox={`0 0 ${width} ${height}`} className="admin-adoption-svg" aria-hidden="true">
          <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotH} className="admin-chart-axis" />
          <line x1={padLeft} y1={padTop + plotH} x2={padLeft + plotW} y2={padTop + plotH} className="admin-chart-axis" />
          <text x={padLeft - 6} y={padTop + 4} textAnchor="end" className="admin-chart-tick">
            {formatCount(maxVal)}
          </text>
          <text x={padLeft - 6} y={padTop + plotH} textAnchor="end" className="admin-chart-tick">
            0
          </text>
          {segments.map((seg) => (
            <line key={seg.key} x1={seg.x1} y1={seg.y1} x2={seg.x2} y2={seg.y2} className="admin-chart-line" />
          ))}
          {trend.map((point, idx) => {
            const metric = point[metricKey];
            const cx = xFor(idx);
            const isActive = inspectedIndex === idx;
            return (
              <g key={`${point.from}-${point.through}`}>
                <rect
                  x={cx - Math.max(8, plotW / Math.max(trend.length * 2, 2))}
                  y={padTop}
                  width={Math.max(16, plotW / Math.max(trend.length, 1))}
                  height={plotH}
                  fill="transparent"
                  onMouseEnter={() => onInspect(idx)}
                  onClick={() => onInspect(idx)}
                />
                {metric.status === 'available' && metric.value !== null && (
                  <circle
                    cx={cx}
                    cy={yFor(metric.value)}
                    r={isActive ? 5 : 3.5}
                    className={isActive ? 'admin-chart-dot active' : 'admin-chart-dot'}
                  />
                )}
              </g>
            );
          })}
          {trend.length > 0 && (
            <>
              <text x={padLeft} y={height - 6} textAnchor="start" className="admin-chart-tick">
                {trend[0].from}
              </text>
              <text x={padLeft + plotW} y={height - 6} textAnchor="end" className="admin-chart-tick">
                {trend[trend.length - 1].through}
              </text>
            </>
          )}
        </svg>
      </div>
    </div>
  );
}

export function AdminAdoptionPanel({
  request,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const [timeZone] = useState<string>(() => defaultTimeZone());
  const [range, setRange] = useState<AdoptionRange>({ kind: 'last30Days' });
  const [appliedRange, setAppliedRange] = useState<AdoptionRange>({ kind: 'last30Days' });
  const [data, setData] = useState<Adoption | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [liveMessage, setLiveMessage] = useState<string>('Loading adoption metrics.');
  const [reloadTick, setReloadTick] = useState<number>(0);

  const [customOpen, setCustomOpen] = useState<boolean>(false);
  const [draftFrom, setDraftFrom] = useState<string>('');
  const [draftThrough, setDraftThrough] = useState<string>('');
  const [customError, setCustomError] = useState<string | null>(null);

  const [inspectedIndex, setInspectedIndex] = useState<number | null>(null);
  const [showTrendTable, setShowTrendTable] = useState<boolean>(false);

  const customBtnRef = useRef<HTMLButtonElement>(null);
  const fromInputRef = useRef<HTMLInputElement>(null);
  const requestSeqRef = useRef<number>(0);
  const customErrorId = useId();

  const clearProtectedAdoptionState = useCallback(() => {
    requestSeqRef.current += 1;
    setData(null);
    setInspectedIndex(null);
    setCustomOpen(false);
    setShowTrendTable(false);
    setError(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const controller = new AbortController();

    request<Adoption>('/adoption', controller.signal, 'POST', {
      timeZone,
      range,
    })
      .then(({ data: payload }) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setData(payload);
        setAppliedRange(range);
        setInspectedIndex(payload.trend.length > 0 ? payload.trend.length - 1 : null);
        setLoading(false);
        setLiveMessage('Adoption metrics updated.');
      })
      .catch((err) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        if (err instanceof AdminProblem) {
          if (err.status === 401 || err.code === 'staff_access_revoked') {
            clearProtectedAdoptionState();
            onRevoked();
            return;
          }
          if (err.status === 403) {
            clearProtectedAdoptionState();
            onAuthorityLost();
            return;
          }
          setError(err.title || 'Unable to load adoption metrics.');
        } else {
          setError('Unable to load adoption metrics.');
        }
        setLoading(false);
        setLiveMessage('Adoption metrics request failed.');
      });

    return () => controller.abort();
  }, [clearProtectedAdoptionState, onAuthorityLost, onRevoked, range, reloadTick, request, timeZone]);

  const selectPreset = (kind: Exclude<PresetKind, 'custom'>) => {
    setCustomOpen(false);
    setCustomError(null);
    setLoading(true);
    setError(null);
    setLiveMessage('Loading adoption metrics.');
    setRange({ kind });
  };

  const openCustomEditor = () => {
    if (!customOpen) {
      setDraftFrom(range.kind === 'custom' ? range.from : data?.from ?? '');
      setDraftThrough(range.kind === 'custom' ? range.through : data?.through ?? '');
      setCustomError(null);
      setCustomOpen(true);
      setTimeout(() => fromInputRef.current?.focus(), 0);
    } else {
      setCustomOpen(false);
    }
  };

  const closeCustomEditor = () => {
    setCustomOpen(false);
    setCustomError(null);
    setTimeout(() => customBtnRef.current?.focus(), 0);
  };

  const applyCustomRange = (event: React.FormEvent) => {
    event.preventDefault();
    if (!draftFrom || !draftThrough) {
      setCustomError('Enter both From and Through dates.');
      return;
    }
    if (draftFrom > draftThrough) {
      setCustomError('From date must be on or before Through date.');
      return;
    }
    setCustomError(null);
    setCustomOpen(false);
    setLoading(true);
    setError(null);
    setLiveMessage('Loading adoption metrics.');
    setRange({ kind: 'custom', from: draftFrom, through: draftThrough });
    setTimeout(() => customBtnRef.current?.focus(), 0);
  };

  // The server publishes daily buckets up to 30 days and weekly buckets beyond.
  // Preview the nearest compatible range and require Apply before changing scope.
  const dayMs = 86_400_000;
  const weekly = data?.from && data.through && Date.parse(data.through) - Date.parse(data.from) >= 30 * dayMs;
  const previewGrouping = (group: string) => {
    if (!data?.through) return;
    const start = Date.parse(data.through) - (group === 'Week' ? 30 : 29) * dayMs;
    setDraftFrom(new Date(start).toISOString().slice(0, 10));
    setDraftThrough(data.through);
    setCustomError(null);
    setCustomOpen(true);
    requestAnimationFrame(() => fromInputRef.current?.focus());
  };
  const inspectedPoint =
    data && inspectedIndex !== null && inspectedIndex >= 0 && inspectedIndex < data.trend.length
      ? data.trend[inspectedIndex]
      : null;

  return (
    <div className="admin-adoption">
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveMessage}
      </div>

      <section className="admin-panel admin-adoption-scope" aria-label="Adoption scope and date controls">
        <div className="admin-adoption-meta">
          <p className="admin-adoption-range-label">
            <strong>Applied scope:</strong> {rangeSummaryLabel(data ? appliedRange : range, data)}
          </p>
          <p className="admin-adoption-tz">
            <span>Display time zone: {data?.timeZone ?? timeZone}</span>
            {' · '}
            <span>Data through: {formatTimestamp(data?.coverageThrough ?? null, data?.timeZone ?? timeZone)}</span>
          </p>
          {data && !data.coverageThrough && (
            <p className="entry-status" role="status">
              Freshness state: coverage timestamp is currently unknown.
            </p>
          )}
        </div>

        <div className="admin-adoption-presets" role="group" aria-label="Date range presets">
          <button
            type="button"
            className={range.kind === 'last7Days' ? 'admin-btn' : 'admin-btn admin-btn-secondary'}
            aria-pressed={range.kind === 'last7Days'}
            onClick={() => selectPreset('last7Days')}
          >
            Last 7 days
          </button>
          <button
            type="button"
            className={range.kind === 'last30Days' ? 'admin-btn' : 'admin-btn admin-btn-secondary'}
            aria-pressed={range.kind === 'last30Days'}
            onClick={() => selectPreset('last30Days')}
          >
            Last 30 days
          </button>
          <button
            type="button"
            className={range.kind === 'allHistory' ? 'admin-btn' : 'admin-btn admin-btn-secondary'}
            aria-pressed={range.kind === 'allHistory'}
            onClick={() => selectPreset('allHistory')}
          >
            All history
          </button>
          <button
            ref={customBtnRef}
            type="button"
            className={range.kind === 'custom' || customOpen ? 'admin-btn' : 'admin-btn admin-btn-secondary'}
            aria-expanded={customOpen}
            onClick={openCustomEditor}
          >
            Custom dates
          </button>
        </div>

        {customOpen && (
          <form
            className="admin-adoption-custom-form"
            onSubmit={applyCustomRange}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                closeCustomEditor();
              }
            }}
            noValidate
          >
            <p className="admin-muted">Ranges up to 30 days show daily trends. Longer ranges show weekly trends.</p>
            <div className="admin-adoption-custom-fields">
              <div className="admin-field">
                <label htmlFor="adoption-custom-from">From</label>
                <input
                  ref={fromInputRef}
                  id="adoption-custom-from"
                  type="date"
                  value={draftFrom}
                  onChange={(e) => setDraftFrom(e.target.value)}
                  aria-describedby={customError ? customErrorId : undefined}
                />
              </div>
              <div className="admin-field">
                <label htmlFor="adoption-custom-through">Through</label>
                <input
                  id="adoption-custom-through"
                  type="date"
                  value={draftThrough}
                  onChange={(e) => setDraftThrough(e.target.value)}
                  aria-describedby={customError ? customErrorId : undefined}
                />
              </div>
            </div>
            {customError && (
              <p id={customErrorId} className="entry-error" role="alert">
                {customError}
              </p>
            )}
            <div className="admin-actions">
              <button type="submit" className="admin-btn">
                Apply
              </button>
              <button type="button" className="admin-btn admin-btn-secondary" onClick={closeCustomEditor}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </section>

      {error && (
        <section className="admin-panel" role="alert" aria-label="Adoption read error">
          <p className="entry-error">{error}</p>
          <button
            type="button"
            className="admin-btn"
            onClick={() => {
              setLoading(true);
              setError(null);
              setLiveMessage('Loading adoption metrics.');
              setReloadTick((n) => n + 1);
            }}
          >
            Retry
          </button>
        </section>
      )}

      {loading && !data && (
        <section className="admin-panel" aria-label="Loading adoption metrics">
          <Skeleton />
          <p className="entry-status">Loading adoption metrics…</p>
        </section>
      )}

      {data && (
        <>
          <div className="admin-adoption-groups">
            <section className="admin-panel" aria-labelledby="adoption-cohort-heading">
              <div className="admin-adoption-group-header">
                <h2 id="adoption-cohort-heading">Signup cohort</h2>
                {!data.cohortComplete && (
                  <span className="admin-badge">Cohort in progress</span>
                )}
              </div>
              <div className="admin-adoption-cards">
                <AdoptionCard title="Signups" metric={data.cards.signups} />
                <AdoptionCard title="Verified accounts" metric={data.cards.verified} />
                <AdoptionCard title="Drivers completing a first session" metric={data.cards.firstSession} />
              </div>
            </section>

            <section className="admin-panel" aria-labelledby="adoption-usage-heading">
              <h2 id="adoption-usage-heading">Usage</h2>
              <div className="admin-adoption-cards">
                <AdoptionCard title="Active drivers" metric={data.cards.activeDrivers} activeTotal />
                <AdoptionCard title="Completed sessions" metric={data.cards.completedSessions} />
              </div>
            </section>
          </div>

          <div className="admin-adoption-analytics">
            <section className="admin-panel" aria-labelledby="adoption-funnel-heading">
              <div className="admin-adoption-group-header">
                <h2 id="adoption-funnel-heading">Seven-day signup funnel</h2>
                {!data.cohortComplete && <span className="admin-badge">Cohort in progress</span>}
              </div>
              <ol className="admin-funnel-list">
                <li className="admin-funnel-row">
                  <div className="admin-funnel-row-head">
                    <span className="admin-funnel-label">Signups</span>
                    <span className="admin-funnel-value">{formatMetricText(data.cards.signups)}</span>
                  </div>
                  <FunnelBar metric={data.cards.signups} total={data.cards.signups} />
                </li>
                <li className="admin-funnel-row">
                  <div className="admin-funnel-row-head">
                    <span className="admin-funnel-label">Verified accounts</span>
                    <span className="admin-funnel-value">{formatMetricText(data.cards.verified)}</span>
                  </div>
                  <FunnelBar metric={data.cards.verified} total={data.cards.signups} rate={data.funnel.verificationConversion} />
                  <p className="admin-funnel-conv">
                    {formatConversion(data.funnel.verificationConversion, 'signups')}
                  </p>
                </li>
                <li className="admin-funnel-row">
                  <div className="admin-funnel-row-head">
                    <span className="admin-funnel-label">Drivers completing a first session</span>
                    <span className="admin-funnel-value">{formatMetricText(data.cards.firstSession)}</span>
                  </div>
                  <FunnelBar metric={data.cards.firstSession} total={data.cards.signups} rate={data.funnel.firstSessionConversion} />
                  <p className="admin-funnel-conv">
                    {formatConversion(data.funnel.firstSessionConversion, 'verified accounts')}
                  </p>
                </li>
              </ol>
            </section>

            <section className="admin-panel" aria-labelledby="adoption-trends-heading">
              <div className="admin-adoption-group-header">
                <h2 id="adoption-trends-heading">Usage trends</h2>
                <div className="admin-grouping" role="group" aria-label="Published grouping">
                  {['Day', 'Week'].map(group => {
                    const selected = group === (weekly ? 'Week' : 'Day');
                    return (
                      <button type="button" key={group} aria-pressed={selected} disabled={selected || loading || !data.through}
                        className={selected ? 'admin-btn' : 'admin-btn admin-btn-secondary'}
                        onClick={() => previewGrouping(group)}>
                        {group}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="admin-btn admin-btn-secondary"
                  aria-expanded={showTrendTable}
                  onClick={() => setShowTrendTable((v) => !v)}
                >
                  View trend data
                </button>
              </div>

              {data.trend.length === 0 ? (
                <p className="entry-status">No trend buckets in this range.</p>
              ) : (
                <>
                  {inspectedPoint && (
                    <div
                      className="admin-exact-readout"
                      role="region"
                      aria-label="Exact-value readout"
                      aria-live="polite"
                    >
                      <strong>Exact-value readout ({bucketLabel(inspectedPoint)}):</strong>{' '}
                      <span>Active drivers: {formatMetricText(inspectedPoint.activeDrivers)}</span>
                      {' · '}
                      <span>Completed sessions: {formatMetricText(inspectedPoint.completedSessions)}</span>
                    </div>
                  )}

                  <div className="admin-adoption-charts">
                    <TrendLineChart
                      title="Active drivers"
                      metricKey="activeDrivers"
                      trend={data.trend}
                      inspectedIndex={inspectedIndex}
                      onInspect={setInspectedIndex}
                    />
                    <TrendLineChart
                      title="Completed sessions"
                      metricKey="completedSessions"
                      trend={data.trend}
                      inspectedIndex={inspectedIndex}
                      onInspect={setInspectedIndex}
                    />
                  </div>
                </>
              )}

              {showTrendTable && data.trend.length > 0 && (
                <div className="admin-table-wrap">
                  <table className="admin-table" aria-label="Adoption trend data">
                    <thead>
                      <tr>
                        <th scope="col">Date</th>
                        <th scope="col">Active drivers</th>
                        <th scope="col">Completed sessions</th>
                      </tr>
                    </thead>
                    <StaggerList table>
                      {data.trend.map((point) => (
                        <tr key={`${point.from}-${point.through}`}>
                          <td data-label="Date">{bucketLabel(point)}</td>
                          <td data-label="Active drivers">{formatMetricText(point.activeDrivers)}</td>
                          <td data-label="Completed sessions">{formatMetricText(point.completedSessions)}</td>
                        </tr>
                      ))}
                    </StaggerList>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function AdoptionCard({ title, metric, activeTotal }: {
  title: string;
  metric: AdoptionMetric;
  activeTotal?: boolean;
}) {
  return (
    <SpotlightCard className="admin-metric-card">
      <article>
        <h3>{title}</h3>
        <p className="admin-metric-value">
          {metric.status === 'available' && metric.value !== null
            ? <NumberTicker exact value={metric.value} />
            : <span className="admin-badge">{formatMetricText(metric, { isActiveTotal: activeTotal })}</span>}
        </p>
      </article>
    </SpotlightCard>
  );
}

function FunnelBar({ metric, total, rate }: {
  metric: AdoptionMetric;
  total: AdoptionMetric;
  rate?: AdoptionMetric;
}) {
  if (metric.status !== 'available' || total.status !== 'available' ||
      metric.value === null || total.value === null || total.value <= 0 ||
      (rate && rate.status !== 'available')) return null;
  return <progress aria-hidden="true" max={total.value} value={metric.value} />;
}
