'use client';

import { AnimatedTabs, NumberTicker, SpotlightCard, StaggerList } from '../pen';

import Link from 'next/link';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdminProblem,
  formatAdminUtc,
  isAdminMetricsAccessLoss,
  type AdminRequest,
  type HealthMetric,
  type HealthPoint,
  type HealthSignal,
  type HealthWindow,
  type ServiceHealthResponse,
  type SignalName,
} from './admin-contract';

const WINDOW_OPTIONS: Array<{ value: HealthWindow; label: string }> = [
  { value: '1h', label: 'Last 1 hour' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
];

const WINDOW_LABELS: Record<HealthWindow, string> = {
  '1h': 'Last 1 hour',
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
};

const STORAGE_WINDOW_KEY = 'rafiq.admin.health.window';
const STORAGE_SCROLL_KEY = 'rafiq.admin.health.scrollY';
const STORAGE_FOCUS_KEY = 'rafiq.admin.health.returnFocus';

function formatUtc(iso: string | null): string {
  if (!iso) return 'No sample recorded';
  return formatAdminUtc(iso);
}

function isStaleUnknown(signal: HealthSignal): boolean {
  return signal.status === 'unknown' && signal.lastSampleAt !== null && signal.reading.status === 'available';
}

function statusDisplay(signal: HealthSignal): { icon: string; label: string; toneClass: string } {
  switch (signal.status) {
    case 'healthy':
      return { icon: '✓', label: 'Healthy', toneClass: 'admin-tone-ok' };
    case 'degraded':
      return { icon: '!', label: 'Degraded', toneClass: 'admin-tone-warn' };
    case 'unavailable':
      return { icon: '✕', label: 'Unavailable · Outage confirmed', toneClass: 'admin-tone-error' };
    case 'unknown':
    default:
      if (signal.lastSampleAt === null) {
        return { icon: '?', label: 'Unknown · No sample', toneClass: 'admin-tone-muted' };
      }
      if (signal.reading.status !== 'available') {
        return { icon: '?', label: 'Unknown · Insufficient data', toneClass: 'admin-tone-muted' };
      }
      return { icon: '?', label: 'Unknown · Stale telemetry', toneClass: 'admin-tone-muted' };
  }
}

function formatMetricValue(metric: HealthMetric, { stale = false }: { stale?: boolean } = {}): string {
  if (metric.status !== 'available' || metric.value === null) {
    return 'Unreported';
  }
  const formatted = Number.isInteger(metric.value) ? String(metric.value) : metric.value.toFixed(2).replace(/\.?0+$/, '');
  const base = `${formatted} ${metric.unit}`;
  return stale ? `Last known: ${base}` : base;
}

function formatMetricCounts(metric: HealthMetric, { includeSampleSize = true } = {}): string {
  if (metric.status !== 'available') return 'Unreported';
  if (metric.denominator !== null) {
    const numerator = Math.round((metric.value / 100) * metric.denominator);
    if (metric.unit === '%') {
      return `${numerator} / ${metric.denominator}`;
    }
    return `${metric.value} / ${metric.denominator}`;
  }
  return includeSampleSize ? `n = ${metric.sampleSize}` : String(metric.sampleSize);
}

type ChartProps = {
  title: string;
  signal: HealthSignal;
  yMaxFloor: number;
  countMode: 'ratio' | 'sampleSize';
};

function HealthTrendChart({ title, signal, yMaxFloor, countMode }: ChartProps) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);

  const resolvedIdx =
    signal.series.length === 0
      ? -1
      : selectedIdx !== null && selectedIdx >= 0 && selectedIdx < signal.series.length
        ? selectedIdx
        : signal.series.length - 1;

  const validValues = signal.series
    .map((p) => (p.reading.status === 'available' ? p.reading.value : null))
    .filter((v): v is number => v !== null);

  const yMax = Math.max(yMaxFloor, ...validValues, 1);
  const width = 480;
  const height = 140;
  const padX = 20;
  const padY = 16;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const startMs = Date.parse(signal.windowStart);
  const endMs = Date.parse(signal.windowEnd);
  const spanMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : 0;

  const coords = signal.series.map((point, idx) => {
    const ptMs = Date.parse(point.at);
    const ratio =
      spanMs > 0 && Number.isFinite(ptMs)
        ? Math.min(1, Math.max(0, (ptMs - startMs) / spanMs))
        : signal.series.length <= 1
          ? 0.5
          : idx / (signal.series.length - 1);
    const x = padX + ratio * plotW;
    const val = point.reading.status === 'available' ? point.reading.value : null;
    const y = val === null ? null : padY + (1 - Math.min(Math.max(val, 0), yMax) / yMax) * plotH;
    return { x, y, point, idx };
  });

  // Break polyline across true gaps (null readings)
  const segments: Array<Array<{ x: number; y: number }>> = [];
  let currentSeg: Array<{ x: number; y: number }> = [];
  for (const c of coords) {
    if (c.y !== null) {
      currentSeg.push({ x: c.x, y: c.y });
    } else if (currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [];
    }
  }
  if (currentSeg.length > 0) segments.push(currentSeg);

  const activePoint: HealthPoint | null =
    resolvedIdx >= 0 && resolvedIdx < signal.series.length ? signal.series[resolvedIdx] : null;

  function onChartKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (signal.series.length === 0) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSelectedIdx(resolvedIdx < signal.series.length - 1 ? resolvedIdx + 1 : signal.series.length - 1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSelectedIdx(resolvedIdx > 0 ? resolvedIdx - 1 : 0);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSelectedIdx(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setSelectedIdx(signal.series.length - 1);
    }
  }

  const badge = statusDisplay(signal);

  return (
    <article className="admin-health-chart-card">
      <div className="admin-health-card-head">
        <h3>{title}</h3>
        <span className={`admin-status-badge ${badge.toneClass}`}>
          <span aria-hidden="true">{badge.icon}</span> {badge.label}
        </span>
      </div>
      <p className="admin-health-metric-summary">
        <strong>{formatMetricValue(signal.reading, { stale: isStaleUnknown(signal) })}</strong>
        <span className="admin-muted">
          {' '}
          · {countMode === 'ratio' ? formatMetricCounts(signal.reading) : `Eligible sample size: ${signal.reading.status === 'available' ? signal.reading.sampleSize : 'Unreported'}`}
        </span>
      </p>

      {signal.series.length === 0 ? (
        <p className="admin-muted">No samples in selected window.</p>
      ) : (
        <>
          <div
            className="admin-chart-focus"
            tabIndex={0}
            role="group"
            aria-label={`${title} trend chart. Use Left and Right arrow keys to inspect buckets.`}
            onKeyDown={onChartKeyDown}
          >
            <svg viewBox={`0 0 ${width} ${height}`} className="admin-chart-svg" role="img" aria-label={title}>
              <line x1={padX} y1={padY + plotH} x2={width - padX} y2={padY + plotH} stroke="currentColor" strokeOpacity="0.25" />
              <line x1={padX} y1={padY} x2={padX} y2={padY + plotH} stroke="currentColor" strokeOpacity="0.25" />
              {segments.map((seg, sIdx) => (
                <polyline
                  key={sIdx}
                  fill="none"
                  stroke="var(--rafiq-cyan-soft)"
                  strokeWidth="2"
                  points={seg.map((pt) => `${pt.x},${pt.y}`).join(' ')}
                />
              ))}
              {coords.map((c) =>
                c.y !== null ? (
                  <circle
                    key={c.idx}
                    cx={c.x}
                    cy={c.y}
                    r={c.idx === resolvedIdx ? 5 : 3}
                    fill={c.idx === resolvedIdx ? 'var(--rafiq-ink)' : 'var(--rafiq-cyan-soft)'}
                    onClick={() => setSelectedIdx(c.idx)}
                  />
                ) : (
                  <line
                    key={c.idx}
                    x1={c.x}
                    y1={padY + plotH - 6}
                    x2={c.x}
                    y2={padY + plotH}
                    stroke="var(--rafiq-outline)"
                    strokeDasharray="2 2"
                    onClick={() => setSelectedIdx(c.idx)}
                  />
                ),
              )}
            </svg>
          </div>
          {activePoint && (
            <div className="admin-chart-readout" aria-live="polite">
              <span>{formatUtc(activePoint.at)}</span>
              <span> · {formatMetricValue(activePoint.reading)}</span>
              <span> · {formatMetricCounts(activePoint.reading)}</span>
              <span> · {activePoint.reading.status === 'available' ? 'Available' : 'Unreported gap'}</span>
            </div>
          )}
        </>
      )}

      <div className="admin-actions">
        <button
          type="button"
          className="admin-btn admin-btn-secondary"
          aria-expanded={showTable}
          onClick={() => setShowTable((prev) => !prev)}
        >
          View data
        </button>
      </div>

      {showTable && (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <caption>{title} observations</caption>
            <thead>
              <tr>
                <th scope="col">Timestamp</th>
                <th scope="col">Value</th>
                <th scope="col">{countMode === 'ratio' ? 'Counts' : 'Sample size'}</th>
                <th scope="col">Availability</th>
              </tr>
            </thead>
            <StaggerList table>
              {signal.series.length === 0 ? (
                <tr>
                  <td colSpan={4}>No samples recorded</td>
                </tr>
              ) : (
                signal.series.map((pt) => (
                  <tr key={pt.at}>
                    <td data-label="Timestamp">{formatUtc(pt.at)}</td>
                    <td data-label="Value">{formatMetricValue(pt.reading)}</td>
                    <td data-label={countMode === 'ratio' ? 'Counts' : 'Sample size'}>{formatMetricCounts(pt.reading)}</td>
                    <td data-label="Availability">{pt.reading.status === 'available' ? 'Available' : `Unreported (${pt.reading.reason})`}</td>
                  </tr>
                ))
              )}
            </StaggerList>
          </table>
        </div>
      )}
    </article>
  );
}

export function AdminServiceHealthPanel({
  request,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const readinessLinkRef = useRef<HTMLAnchorElement>(null);
  const [selectedWindow, setSelectedWindow] = useState<HealthWindow>(() => {
    if (typeof window === 'undefined') return '24h';
    const saved = window.sessionStorage.getItem(STORAGE_WINDOW_KEY);
    if (saved === '1h' || saved === '24h' || saved === '7d' || saved === '30d') return saved;
    return '24h';
  });
  const [appliedWindow, setAppliedWindow] = useState<HealthWindow | null>(null);
  const [snapshot, setSnapshot] = useState<ServiceHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [sectionErrors, setSectionErrors] = useState<Record<string, string>>({});
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const clearSnapshot = useCallback(() => {
    abortRef.current?.abort();
    seqRef.current += 1;
    setSnapshot(null);
    setAppliedWindow(null);
    setErrorMessage('');
    setSectionErrors({});
    setLoading(false);
  }, []);

  const fetchHealth = useCallback(
    async (win: HealthWindow, { isRetry = false, sectionKey }: { isRetry?: boolean; sectionKey?: string } = {}) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = ++seqRef.current;

      try {
        const res = await request<ServiceHealthResponse>(
          `/health?window=${encodeURIComponent(win)}`,
          controller.signal,
        );
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        setSnapshot(res.data);
        setAppliedWindow(win);
        setErrorMessage('');
        setSectionErrors({});
        setLoading(false);
        setLiveAnnouncement(
          isRetry
            ? `Service Health refreshed for ${WINDOW_LABELS[win]}.`
            : `Showing Service Health for ${WINDOW_LABELS[win]}.`,
        );
      } catch (err) {
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          clearSnapshot();
          if (err.code === 'staff_access_revoked') onRevoked();
          else onAuthorityLost();
          return;
        }
        setLoading(false);
        const msg = err instanceof AdminProblem ? err.title : 'Couldn’t load Service Health';
        if (sectionKey && snapshot) {
          setSectionErrors((prev) => ({ ...prev, [sectionKey]: msg }));
        } else {
          setErrorMessage(msg);
        }
        setLiveAnnouncement('Service Health read failed.');
      }
    },
    [clearSnapshot, onAuthorityLost, onRevoked, request, snapshot],
  );

  const loadHealth = useCallback(
    (win: HealthWindow, opts: { isRetry?: boolean; sectionKey?: string } = {}) => {
      setLoading(true);
      setErrorMessage('');
      if (opts.sectionKey) {
        setSectionErrors((prev) => {
          const next = { ...prev };
          delete next[opts.sectionKey!];
          return next;
        });
      }
      void fetchHealth(win, opts);
    },
    [fetchHealth],
  );

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(STORAGE_WINDOW_KEY, selectedWindow);
    }
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    const reqId = ++seqRef.current;

    void (async () => {
      try {
        const res = await request<ServiceHealthResponse>(
          `/health?window=${encodeURIComponent(selectedWindow)}`,
          controller.signal,
        );
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        setSnapshot(res.data);
        setAppliedWindow(selectedWindow);
        setErrorMessage('');
        setSectionErrors({});
        setLoading(false);
        setLiveAnnouncement(`Showing Service Health for ${WINDOW_LABELS[selectedWindow]}.`);
      } catch (err) {
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          clearSnapshot();
          if (err.code === 'staff_access_revoked') onRevoked();
          else onAuthorityLost();
          return;
        }
        setLoading(false);
        setErrorMessage(err instanceof AdminProblem ? err.title : 'Couldn’t load Service Health');
        setLiveAnnouncement('Service Health read failed.');
      }
    })();

    return () => {
      controller.abort();
    };
  }, [selectedWindow]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.sessionStorage.getItem(STORAGE_FOCUS_KEY) === 'readiness') {
      window.sessionStorage.removeItem(STORAGE_FOCUS_KEY);
      const savedScroll = Number(window.sessionStorage.getItem(STORAGE_SCROLL_KEY) ?? '0');
      window.sessionStorage.removeItem(STORAGE_SCROLL_KEY);
      const frame = window.requestAnimationFrame(() => {
        if (Number.isFinite(savedScroll) && savedScroll > 0) {
          window.scrollTo(0, savedScroll);
        }
        readinessLinkRef.current?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, []);

  const bySignal = useMemo(() => {
    const map = new Map<SignalName, HealthSignal>();
    for (const s of snapshot?.signals ?? []) {
      map.set(s.signal, s);
    }
    return map;
  }, [snapshot]);

  const keyServiceSignals: Array<{ key: SignalName; title: string }> = [
    { key: 'frontendAvailability', title: 'Frontend' },
    { key: 'apiAvailability', title: 'API' },
    { key: 'workerAvailability', title: 'Worker' },
  ];

  const allEmpty = Boolean(
    snapshot &&
      snapshot.signals.every((s) => s.lastSampleAt === null && s.series.length === 0) &&
      snapshot.delivery.every((d) => d.qualification === 'notQualified' || d.counts === null),
  );

  const staleNotice =
    snapshot && appliedWindow && ((loading && appliedWindow !== selectedWindow) || Boolean(errorMessage));

  const queueDepth = bySignal.get('queueDepth');
  const oldestPending = bySignal.get('oldestPendingJob');
  const reportQueue = bySignal.get('reportQueueDepth');
  const uploadOutcomes = bySignal.get('uploadOutcomes');
  const syncOutcomes = bySignal.get('syncOutcomes');
  const storageUsed = bySignal.get('storageUsed');
  const storageLimit = bySignal.get('storageLimit');
  const lastBackup = bySignal.get('lastSuccessfulBackup');
  const backupLag = bySignal.get('backupLag');
  const purgeOverdue = bySignal.get('purgeOverdue');
  const emailDelivery = snapshot?.delivery.find((d) => d.channel === 'email');

  const isEmptyQueue =
    queueDepth?.status === 'healthy' &&
    queueDepth.reading.status === 'available' &&
    queueDepth.reading.value === 0 &&
    oldestPending?.status === 'healthy' &&
    oldestPending.reading.status === 'available' &&
    oldestPending.reading.value === 0 &&
    oldestPending.lastSampleAt !== null &&
    oldestPending.lastSampleAt === queueDepth.lastSampleAt;

  return (
    <div className="admin-health-root">
      <div className="admin-health-toolbar">
        <div className="admin-health-meta">
          <p className="admin-muted">
            Display zone: <strong>UTC</strong>
            {snapshot ? (
              <>
                {' '}
                · Query cutoff: <strong>{formatUtc(snapshot.cutoff)}</strong>
              </>
            ) : null}
          </p>
          {staleNotice && appliedWindow && (
            <p className="admin-status" role="status">
              Showing last-loaded results for {WINDOW_LABELS[appliedWindow]} · Cutoff {formatUtc(snapshot.cutoff)}
            </p>
          )}
        </div>

        <div className="admin-health-controls">
          <fieldset className="admin-range-group">
            <legend>Range</legend>
            <AnimatedTabs className="admin-range-options" label="health-window"
              choices={WINDOW_OPTIONS.map(({ value, label }) => ({
                value, label, selected: selectedWindow === value,
                onSelect: () => {
                  setLoading(true);
                  setErrorMessage('');
                  setSelectedWindow(value);
                },
              }))}
            />
          </fieldset>

          <Link
            ref={readinessLinkRef}
            href="/admin/release-readiness"
            prefetch={false}
            className="admin-btn admin-btn-secondary"
            onClick={() => {
              if (typeof window !== 'undefined') {
                window.sessionStorage.setItem(STORAGE_WINDOW_KEY, selectedWindow);
                window.sessionStorage.setItem(STORAGE_SCROLL_KEY, String(window.scrollY));
              }
            }}
          >
            Release Readiness
          </Link>
        </div>
      </div>

      <p className="admin-status" role="status" aria-live="polite">
        {liveAnnouncement}
      </p>

      {loading && !snapshot && (
        <section className="admin-panel" aria-label="Loading Service Health">
          <p role="status">Loading Service Health…</p>
          <div className="admin-health-cards" aria-hidden="true">
            <div className="admin-skeleton-card" />
            <div className="admin-skeleton-card" />
            <div className="admin-skeleton-card" />
          </div>
        </section>
      )}

      {errorMessage && !snapshot && (
        <section className="admin-panel" role="alert">
          <h2>Couldn’t load Service Health</h2>
          <p className="admin-error">{errorMessage}</p>
          <div className="admin-actions">
            <button type="button" className="admin-btn" onClick={() => void loadHealth(selectedWindow, { isRetry: true })}>
              Retry
            </button>
          </div>
        </section>
      )}

      {snapshot && (
        <>
          {errorMessage && (
            <div className="admin-panel admin-error-banner" role="alert">
              <p className="admin-error">{errorMessage}</p>
              <button
                type="button"
                className="admin-btn admin-btn-secondary"
                onClick={() => void loadHealth(selectedWindow, { isRetry: true })}
              >
                Retry
              </button>
            </div>
          )}

          {snapshot.signals.some(isStaleUnknown) && (
            <p className="admin-stale">Some sources are stale. Last known values include their sample times.</p>
          )}

          {allEmpty && (
            <p className="admin-muted" role="status">
              No telemetry samples recorded in this range.
            </p>
          )}

          <section aria-labelledby="health-services-heading">
            <h2 id="health-services-heading">Key services</h2>
            <div className="admin-health-cards">
              {keyServiceSignals.map(({ key, title }) => {
                const sig = bySignal.get(key);
                if (!sig) return null;
                const badge = statusDisplay(sig);
                return (
                  <SpotlightCard key={key} className="admin-health-card">
                    <article>
                      <div className="admin-health-card-head">
                        <h3>{title}</h3>
                        <span className={`admin-status-badge ${badge.toneClass}`}>
                          <span aria-hidden="true">{badge.icon}</span> {badge.label}
                        </span>
                      </div>
                      <p className="admin-health-value">
                        {sig.reading.status === 'available' && !isStaleUnknown(sig) ? (
                          <><NumberTicker exact value={sig.reading.value} decimals={Number.isInteger(sig.reading.value) ? 0 : 2} /> {sig.reading.unit}</>
                        ) : formatMetricValue(sig.reading, { stale: isStaleUnknown(sig) })}
                      </p>
                      <p className="admin-muted">
                        Sample time: {formatUtc(sig.lastSampleAt)}
                        {sig.reading.status !== 'available' && sig.reading.reason ? ` · Reason: ${sig.reading.reason}` : ''}
                      </p>
                    </article>
                  </SpotlightCard>
                );
              })}
            </div>
          </section>

          <nav className="admin-jump" aria-label="Service Health sections">
            <a href="#health-trends-heading">Availability and performance</a>
            <a href="#health-queues-heading">Queues and storage</a>
            <a href="#health-backup-heading">Backup and deletion</a>
            <a href="#health-delivery-heading">Emergency delivery</a>
          </nav>

          <section aria-labelledby="health-trends-heading">
            <div className="admin-section-head">
              <h2 id="health-trends-heading">Availability and performance</h2>
              {sectionErrors.trends && (
                <div className="admin-section-error" role="alert">
                  <span className="admin-error">{sectionErrors.trends}</span>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    onClick={() => void loadHealth(selectedWindow, { isRetry: true, sectionKey: 'trends' })}
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
            <div className="admin-health-charts">
              {bySignal.get('apiAvailability') && (
                <HealthTrendChart
                  title="Uptime (%)"
                  signal={bySignal.get('apiAvailability')!}
                  yMaxFloor={100}
                  countMode="ratio"
                />
              )}
              {bySignal.get('apiErrorRate') && (
                <HealthTrendChart
                  title="API error rate (%)"
                  signal={bySignal.get('apiErrorRate')!}
                  yMaxFloor={5}
                  countMode="ratio"
                />
              )}
              {bySignal.get('apiLatencyP95') && (
                <HealthTrendChart
                  title="API p95 latency (ms)"
                  signal={bySignal.get('apiLatencyP95')!}
                  yMaxFloor={250}
                  countMode="sampleSize"
                />
              )}
            </div>
          </section>

          <section aria-labelledby="health-queues-heading" className="admin-panel">
            <div className="admin-section-head">
              <h2 id="health-queues-heading">Queues and storage</h2>
              {(sectionErrors.queues ||
                [queueDepth, oldestPending, reportQueue, uploadOutcomes, syncOutcomes, storageUsed, storageLimit].some(
                  (s) => s?.reading.status === 'unavailable' && s.reading.reason === 'sourceUnavailable',
                )) && (
                <div className="admin-section-error" role="alert">
                  <span className="admin-error">{sectionErrors.queues || 'Queue or storage telemetry unavailable.'}</span>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    onClick={() => void loadHealth(selectedWindow, { isRetry: true, sectionKey: 'queues' })}
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <caption>Queue depth, outcomes, and storage usage</caption>
                <thead>
                  <tr>
                    <th scope="col">Measure</th>
                    <th scope="col">Status</th>
                    <th scope="col">Reading</th>
                    <th scope="col">Observation time</th>
                  </tr>
                </thead>
                <StaggerList table>
                  {queueDepth && (
                    <tr>
                      <td data-label="Measure">Session sync queue depth</td>
                      <td data-label="Status">{statusDisplay(queueDepth).label}</td>
                      <td data-label="Reading">{formatMetricValue(queueDepth.reading, { stale: isStaleUnknown(queueDepth) })}</td>
                      <td data-label="Observation time">{formatUtc(queueDepth.lastSampleAt)}</td>
                    </tr>
                  )}
                  {oldestPending && (
                    <tr>
                      <td data-label="Measure">Oldest pending job age</td>
                      <td data-label="Status">{statusDisplay(oldestPending).label}</td>
                      <td data-label="Reading">
                        {isEmptyQueue
                          ? 'No pending jobs'
                          : formatMetricValue(oldestPending.reading, { stale: isStaleUnknown(oldestPending) })}
                      </td>
                      <td data-label="Observation time">{formatUtc(oldestPending.lastSampleAt)}</td>
                    </tr>
                  )}
                  {reportQueue && (
                    <tr>
                      <td data-label="Measure">Report queue depth</td>
                      <td data-label="Status">{statusDisplay(reportQueue).label}</td>
                      <td data-label="Reading">{formatMetricValue(reportQueue.reading, { stale: isStaleUnknown(reportQueue) })}</td>
                      <td data-label="Observation time">{formatUtc(reportQueue.lastSampleAt)}</td>
                    </tr>
                  )}
                  {uploadOutcomes && (
                    <tr>
                      <td data-label="Measure">Upload outcomes</td>
                      <td data-label="Status">{statusDisplay(uploadOutcomes).label}</td>
                      <td data-label="Reading">
                        {formatMetricValue(uploadOutcomes.reading, { stale: isStaleUnknown(uploadOutcomes) })} (
                        {formatMetricCounts(uploadOutcomes.reading)})
                      </td>
                      <td data-label="Observation time">{formatUtc(uploadOutcomes.lastSampleAt)}</td>
                    </tr>
                  )}
                  {syncOutcomes && (
                    <tr>
                      <td data-label="Measure">Sync outcomes</td>
                      <td data-label="Status">{statusDisplay(syncOutcomes).label}</td>
                      <td data-label="Reading">
                        {formatMetricValue(syncOutcomes.reading, { stale: isStaleUnknown(syncOutcomes) })} (
                        {formatMetricCounts(syncOutcomes.reading)})
                      </td>
                      <td data-label="Observation time">{formatUtc(syncOutcomes.lastSampleAt)}</td>
                    </tr>
                  )}
                  {storageUsed && storageLimit && (
                    <tr>
                      <td data-label="Measure">Storage usage vs quota</td>
                      <td data-label="Status">{statusDisplay(storageUsed).label}</td>
                      <td data-label="Reading">
                        {formatMetricValue(storageUsed.reading, { stale: isStaleUnknown(storageUsed) })} /{' '}
                        {formatMetricValue(storageLimit.reading, { stale: isStaleUnknown(storageLimit) })}
                      </td>
                      <td data-label="Observation time">{formatUtc(storageUsed.lastSampleAt)}</td>
                    </tr>
                  )}
                </StaggerList>
              </table>
            </div>
          </section>

          <section aria-labelledby="health-backup-heading" className="admin-panel">
            <div className="admin-section-head">
              <h2 id="health-backup-heading">Backup and deletion</h2>
              {(sectionErrors.backup ||
                [lastBackup, backupLag, purgeOverdue].some(
                  (s) => s?.reading.status === 'unavailable' && s.reading.reason === 'sourceUnavailable',
                )) && (
                <div className="admin-section-error" role="alert">
                  <span className="admin-error">{sectionErrors.backup || 'Backup or purge telemetry unavailable.'}</span>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    onClick={() => void loadHealth(selectedWindow, { isRetry: true, sectionKey: 'backup' })}
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <caption>Backup recency and purge progress</caption>
                <thead>
                  <tr>
                    <th scope="col">Measure</th>
                    <th scope="col">Status</th>
                    <th scope="col">Reading</th>
                    <th scope="col">Time</th>
                  </tr>
                </thead>
                <StaggerList table>
                  {lastBackup && (
                    <tr>
                      <td data-label="Measure">Last successful backup</td>
                      <td data-label="Status">{statusDisplay(lastBackup).label}</td>
                      <td data-label="Reading">{formatMetricValue(lastBackup.reading, { stale: isStaleUnknown(lastBackup) })}</td>
                      <td data-label="Time">Backup time: {formatUtc(lastBackup.asOf)} · Sample: {formatUtc(lastBackup.lastSampleAt)}</td>
                    </tr>
                  )}
                  {backupLag && (
                    <tr>
                      <td data-label="Measure">Backup lag</td>
                      <td data-label="Status">{statusDisplay(backupLag).label}</td>
                      <td data-label="Reading">{formatMetricValue(backupLag.reading, { stale: isStaleUnknown(backupLag) })}</td>
                      <td data-label="Time">{formatUtc(backupLag.lastSampleAt)}</td>
                    </tr>
                  )}
                  {purgeOverdue && (
                    <tr>
                      <td data-label="Measure">Overdue purges</td>
                      <td data-label="Status">{statusDisplay(purgeOverdue).label}</td>
                      <td data-label="Reading">{formatMetricValue(purgeOverdue.reading, { stale: isStaleUnknown(purgeOverdue) })}</td>
                      <td data-label="Time">{formatUtc(purgeOverdue.lastSampleAt)}</td>
                    </tr>
                  )}
                </StaggerList>
              </table>
            </div>
          </section>

          <section aria-labelledby="health-delivery-heading" className="admin-panel">
            <div className="admin-section-head">
              <h2 id="health-delivery-heading">Emergency delivery</h2>
              {sectionErrors.delivery && (
                <div className="admin-section-error" role="alert">
                  <span className="admin-error">{sectionErrors.delivery}</span>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    onClick={() => void loadHealth(selectedWindow, { isRetry: true, sectionKey: 'delivery' })}
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <caption>Distinct emergency email attempts created in selected window at query cutoff</caption>
                <thead>
                  <tr>
                    <th scope="col">Channel</th>
                    <th scope="col">Qualification</th>
                    <th scope="col">Pending</th>
                    <th scope="col">Accepted</th>
                    <th scope="col">Delivered</th>
                    <th scope="col">Failed</th>
                    <th scope="col">Unconfirmed</th>
                  </tr>
                </thead>
                <StaggerList table>
                  <tr>
                    <td data-label="Channel">Email</td>
                    <td data-label="Qualification">
                      {emailDelivery?.qualification === 'qualified' ? (
                        'Qualified'
                      ) : (
                        <>
                          Awaiting qualification ·{' '}
                          <Link href="/admin/release-readiness" prefetch={false}>
                            View Release Readiness
                          </Link>
                        </>
                      )}
                    </td>
                    {emailDelivery?.qualification === 'qualified' && emailDelivery.counts ? (
                      <>
                        <td data-label="Pending">{emailDelivery.counts.pending}</td>
                        <td data-label="Accepted">{emailDelivery.counts.accepted}</td>
                        <td data-label="Delivered">{emailDelivery.counts.delivered}</td>
                        <td data-label="Failed">{emailDelivery.counts.failed}</td>
                        <td data-label="Unconfirmed">{emailDelivery.counts.unconfirmed}</td>
                      </>
                    ) : (
                      <>
                        <td data-label="Pending">—</td>
                        <td data-label="Accepted">—</td>
                        <td data-label="Delivered">—</td>
                        <td data-label="Failed">—</td>
                        <td data-label="Unconfirmed">—</td>
                      </>
                    )}
                  </tr>
                </StaggerList>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
