'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, CompactArcLoader, DataTable, FaceScannerLoader, ShimmerButton } from '../pen';
import { formatReportScope, formatReportUtc, reportKindLabel, type ExportStatus, type ReportFigure, type ReportSnapshot } from './report-contract';
import { ReportIcon, type ReportIconName } from './report-icons';
import { markReportReturn } from './reports-list';
import { GateProblem, type GateRequest } from './session-contract';
import './reports.css';

type ExportFormat = 'pdf' | 'docx';
type FormatUiState = {
  phase: 'idle' | 'preparing' | 'ready' | 'failed' | 'expired';
  exportId?: string;
  requestKey?: string;
  statusPath?: string;
  downloadPath?: string;
  expiresAt?: string;
  notice?: string;
  downloaded?: boolean;
};

const INITIAL_EXPORT_STATE: Record<ExportFormat, FormatUiState> = {
  pdf: { phase: 'idle' },
  docx: { phase: 'idle' },
};

const FORMAT_LABEL: Record<ExportFormat, { short: string; full: string; noun: string; group: string }> = {
  pdf: { short: 'PDF', full: 'PDF', noun: 'PDF', group: 'PDF export' },
  docx: { short: 'Word', full: 'Word (.docx)', noun: 'Word document', group: 'Word export' },
};

/** Per-format status copy from D18-SHAPE.md, kept in one place for both formats. */
const notices = {
  preparing: (f: ExportFormat) => `Preparing ${FORMAT_LABEL[f].noun}…`,
  ready: (f: ExportFormat) => `${FORMAT_LABEL[f].noun} ready to download`,
  linkExpired: (f: ExportFormat) => `${FORMAT_LABEL[f].short} download link expired`,
  linkUnavailable: (f: ExportFormat) => `${FORMAT_LABEL[f].short} download link is unavailable.`,
  prepareFailed: (f: ExportFormat) => `Couldn’t prepare ${FORMAT_LABEL[f].noun}`,
  statusFailed: (f: ExportFormat) => `Couldn’t check ${FORMAT_LABEL[f].short} export status`,
  startFailed: (f: ExportFormat) => `Couldn’t start ${FORMAT_LABEL[f].short} export`,
  downloadFailed: (f: ExportFormat) => `Couldn’t download ${FORMAT_LABEL[f].noun}. Try again.`,
};

function linkHasExpired(expiresAt?: string) {
  return expiresAt !== undefined && Date.parse(expiresAt) <= Date.now();
}

const formatUtc = (value: string) => formatReportUtc(value).full;

function formatMetricValue(value: number, unit: string): string {
  if (unit === 'count' || unit === 'ms') return String(Math.round(value));
  return String(value);
}

function figureDescription(figure: ReportFigure): string {
  const denominator = figure.metric.denominator !== null && figure.denominatorUnit
    ? `; denominator ${figure.metric.denominator} ${figure.denominatorUnit}`
    : '';
  return `${figure.method} (Sample size ${figure.metric.sampleSize}${denominator})`;
}

function SafeState({ icon, title, children, headingRef, scanner }: {
  icon?: ReportIconName;
  title: string;
  children?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
  scanner?: boolean;
}) {
  return <section className="report-safe-state" aria-labelledby="report-state-heading">
    {scanner
      ? <div className="report-state-scanner"><FaceScannerLoader label={title} /></div>
      : icon && <span className="report-state-icon"><ReportIcon name={icon} size={26} /></span>}
    <h2 id="report-state-heading" ref={headingRef} tabIndex={-1} aria-hidden={scanner || undefined}>{title}</h2>
    {children}
  </section>;
}

function BackToReports() {
  return <Link className="report-text-action report-back" href={privatePath('reports')} prefetch={false}
    onClick={markReportReturn}>
    <ReportIcon name="arrowLeft" /> Back to reports
  </Link>;
}

export function ReportDetail({
  reportId,
  active,
  generation,
  request,
  download,
  onUnavailable,
}: {
  onUnavailable: () => void;
  reportId?: string;
  active: boolean;
  generation: number;
  request: GateRequest;
  download: (path: string, signal: AbortSignal, format: ExportFormat) => Promise<Blob>;
}) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'expired' | 'withdrawn' | 'error' | 'offline'>('loading');
  const [snapshot, setSnapshot] = useState<ReportSnapshot | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [exportsState, setExportsState] = useState<Record<ExportFormat, FormatUiState>>(INITIAL_EXPORT_STATE);
  const [downloadingFormat, setDownloadingFormat] = useState<ExportFormat | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [revalidating, setRevalidating] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [currentSection, setCurrentSection] = useState('report-findings');
  const outlineId = useId();

  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pollTimers = useRef<Partial<Record<ExportFormat, number>>>({});
  const stateHeadingRef = useRef<HTMLHeadingElement>(null);
  const actionControllers = useRef<AbortController[]>([]);

  const exportsRef = useRef(exportsState);
  useEffect(() => {
    exportsRef.current = exportsState;
  }, [exportsState]);

  // If link expiry removes the focused Download action, focus its replacement or the status.
  const refocusFormat = useRef<ExportFormat | null>(null);
  useEffect(() => {
    const format = refocusFormat.current;
    if (!format) return;
    refocusFormat.current = null;
    const group = document.querySelector<HTMLElement>(`[data-export-format="${format}"]`);
    (group?.querySelector<HTMLElement>('.report-format-action') ?? group)?.focus();
  }, [exportsState]);

  const clearFormatTimer = (format: ExportFormat) => {
    if (pollTimers.current[format] !== undefined) {
      window.clearTimeout(pollTimers.current[format]);
      delete pollTimers.current[format];
    }
  };

  const trackAbort = () => {
    const controller = new AbortController();
    actionControllers.current.push(controller);
    return controller;
  };

  const clearTimers = () => {
    for (const fmt of ['pdf', 'docx'] as const) {
      if (pollTimers.current[fmt] !== undefined) {
        window.clearTimeout(pollTimers.current[fmt]);
        delete pollTimers.current[fmt];
      }
    }
    for (const ctrl of actionControllers.current) {
      ctrl.abort();
    }
    actionControllers.current = [];
  };

  // Access loss closes the snapshot and every export before any stale content can be used.
  const closeSnapshot = (next: 'expired' | 'withdrawn' | 'error' | 'offline') => {
    setSnapshot(null);
    clearTimers();
    setExportsState(INITIAL_EXPORT_STATE);
    setMenuOpen(false);
    setPhase(next);
  };

  // Lifecycle answers close the document; any other missing or foreign report uses P08.
  const closeForLifecycle = (error: unknown): boolean => {
    if (!(error instanceof GateProblem)) return false;
    if (error.code === 'report_expired') closeSnapshot('expired');
    else if (error.code === 'report_withdrawn') closeSnapshot('withdrawn');
    else if (error.status === 404 || error.code === 'resource_unavailable') {
      closeSnapshot('error');
      onUnavailable();
    } else return false;
    return true;
  };

  const loadSnapshot = useEffectEvent(async (signal: AbortSignal) => {
    if (!reportId) {
      onUnavailable();
      return;
    }
    setPhase('loading');
    try {
      const data = (await request(`/reports/${encodeURIComponent(reportId)}`, signal)) as ReportSnapshot;
      if (!signal.aborted) {
        setSnapshot(data);
        setPhase('ready');
      }
    } catch (error) {
      if (signal.aborted || closeForLifecycle(error)) return;
      closeSnapshot(!(error instanceof GateProblem) && typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'offline' : 'error');
    }
  });

  // Returning to the tab rechecks expiry, withdrawal and ownership without hiding a valid snapshot.
  const revalidate = useEffectEvent(async (signal: AbortSignal) => {
    if (!reportId || phase !== 'ready') return;
    setRevalidating(true);
    try {
      const data = (await request(`/reports/${encodeURIComponent(reportId)}`, signal)) as ReportSnapshot;
      if (signal.aborted) return;
      // A different snapshot invalidates links prepared for the previous one.
      if (snapshot && (snapshot.reportId !== data.reportId || snapshot.version !== data.version)) {
        clearTimers();
        setExportsState(INITIAL_EXPORT_STATE);
      }
      setSnapshot(data);
    } catch (error) {
      // Network failures keep the validated snapshot; lifecycle answers close it.
      if (!signal.aborted) closeForLifecycle(error);
    } finally {
      if (!signal.aborted) setRevalidating(false);
    }
  });

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void loadSnapshot(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      clearTimers();
    };
  }, [active, generation, reportId, retryTick]);

  useEffect(() => {
    if (!active) return;
    let controller: AbortController | undefined;
    function onFocus() {
      controller?.abort();
      controller = new AbortController();
      void revalidate(controller.signal);
    }
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      controller?.abort();
    };
  }, [active]);

  useEffect(() => {
    if (phase !== 'offline') return;
    function onOnline() {
      setRetryTick((v) => v + 1);
    }
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [phase]);

  useEffect(() => {
    if (phase === 'expired' || phase === 'withdrawn') {
      stateHeadingRef.current?.focus();
    }
  }, [phase]);

  useEffect(() => {
    if (!menuOpen) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    items?.[0]?.focus();
    function onPointerDown(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node) && !exportButtonRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [menuOpen]);

  // Highlight the outline entry for the section being read.
  const hasBenchmark = Boolean(snapshot?.benchmark);
  useEffect(() => {
    if (phase !== 'ready' || typeof IntersectionObserver === 'undefined') return;
    const ids = ['report-findings', 'report-methods', 'report-sources', 'report-limitations',
      ...(hasBenchmark ? ['report-benchmark'] : [])];
    const targets = ids.map(id => document.getElementById(id)).filter((node): node is HTMLElement => node !== null);
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(entry => entry.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (visible) setCurrentSection(visible.target.id);
    }, { rootMargin: '0px 0px -55% 0px' });
    targets.forEach(target => observer.observe(target));
    return () => observer.disconnect();
  }, [phase, hasBenchmark]);

  async function pollExport(format: ExportFormat, statusPath: string) {
    const controller = trackAbort();
    try {
      const res = (await request(statusPath.replace(/^\/api\/v1/, ''), controller.signal)) as ExportStatus;
      if (res.job.state === 'ready' && res.download?.path) {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            ...prev[format],
            phase: 'ready',
            exportId: res.exportId,
            downloadPath: res.download!.path,
            expiresAt: res.download!.expiresAt,
            downloaded: false,
            notice: notices.ready(format),
          },
        }));
        return;
      }
      if (res.job.state === 'ready' && !res.download) {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            ...prev[format],
            phase: 'expired',
            notice: notices.linkExpired(format),
          },
        }));
        return;
      }
      if (res.job.state === 'failed') {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            ...prev[format],
            phase: 'failed',
            notice: notices.prepareFailed(format),
          },
        }));
        return;
      }
      pollTimers.current[format] = window.setTimeout(() => {
        void pollExport(format, statusPath);
      }, 800);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (closeForLifecycle(error)) return;
      setExportsState((prev) => ({
        ...prev,
        [format]: {
          ...prev[format],
          phase: 'failed',
          notice: notices.statusFailed(format),
        },
      }));
    }
  }

  async function startExport(format: ExportFormat) {
    // One in-flight request per format; the other format stays independent.
    if (!snapshot || exportsRef.current[format].phase === 'preparing') {
      setMenuOpen(false);
      exportButtonRef.current?.focus();
      return;
    }
    clearFormatTimer(format);
    setMenuOpen(false);
    exportButtonRef.current?.focus();
    const requestKey = crypto.randomUUID();
    setExportsState((prev) => ({
      ...prev,
      [format]: {
        phase: 'preparing',
        requestKey,
        notice: notices.preparing(format),
      },
    }));
    const controller = trackAbort();
    try {
      const res = (await request(
        `/reports/${encodeURIComponent(snapshot.reportId)}/exports`,
        controller.signal,
        'POST',
        { format },
        { idempotencyKey: requestKey },
      )) as ExportStatus;

      if (res.job.state === 'ready' && res.download?.path) {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            phase: 'ready',
            requestKey,
            exportId: res.exportId,
            downloadPath: res.download!.path,
            expiresAt: res.download!.expiresAt,
            notice: notices.ready(format),
          },
        }));
        return;
      }
      if (res.job.state === 'failed') {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            phase: 'failed',
            requestKey,
            notice: notices.prepareFailed(format),
          },
        }));
        return;
      }
      if (res.statusPath) {
        setExportsState((prev) => ({
          ...prev,
          [format]: { ...prev[format], statusPath: res.statusPath },
        }));
        pollTimers.current[format] = window.setTimeout(() => {
          void pollExport(format, res.statusPath!);
        }, 600);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (closeForLifecycle(error)) return;
      setExportsState((prev) => ({
        ...prev,
        [format]: {
          phase: 'failed',
          requestKey,
          notice: notices.startFailed(format),
        },
      }));
    }
  }

  async function downloadFile(format: ExportFormat) {
    const entry = exportsState[format];
    if (!snapshot || !entry.downloadPath || downloadingFormat) return;
    setDownloadingFormat(format);
    const controller = trackAbort();
    try {
      const blob = await download(entry.downloadPath.replace(/^\/api\/v1/, ''), controller.signal, format);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `rafiq-report.${format}`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportsState((prev) => ({
        ...prev,
        [format]: { ...prev[format], downloaded: true, notice: 'Download started' },
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof GateProblem && (error.code === 'report_expired' || error.code === 'report_withdrawn')) {
        closeForLifecycle(error);
        return;
      }
      if (error instanceof GateProblem && error.status === 404) {
        // A denied link may indicate that the report itself is no longer eligible.
        let current: ReportSnapshot;
        try {
          current = (await request(`/reports/${encodeURIComponent(snapshot.reportId)}`, controller.signal)) as ReportSnapshot;
        } catch (readError) {
          if (!controller.signal.aborted && !closeForLifecycle(readError)) closeSnapshot('error');
          return;
        }
        if (controller.signal.aborted) return;
        if (current.reportId !== snapshot.reportId) {
          closeSnapshot('error');
          onUnavailable();
          return;
        }
        setSnapshot(current);
        if (current.version !== snapshot.version) {
          clearTimers();
          setExportsState(INITIAL_EXPORT_STATE);
          exportButtonRef.current?.focus();
          return;
        }
        if (document.activeElement?.closest(`[data-export-format="${format}"]`)) refocusFormat.current = format;
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            ...prev[format],
            phase: 'expired',
            downloadPath: undefined,
            notice: linkHasExpired(entry.expiresAt) ? notices.linkExpired(format) : notices.linkUnavailable(format),
          },
        }));
      } else {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            ...prev[format],
            downloaded: false,
            notice: notices.downloadFailed(format),
          },
        }));
      }
    } finally {
      setDownloadingFormat(null);
    }
  }

  if (!active || phase === 'loading') {
    return <div className="report-review" data-phase="loading">
      <SafeState title="Loading report…" scanner />
    </div>;
  }

  if (phase === 'expired') {
    return <div className="report-review" data-phase="expired">
      <SafeState icon="alert" title="Report expired" headingRef={stateHeadingRef}>
        <p>Hosted access to this report has ended.</p>
        <p>Ask your external agent to request a new report using eligible sources.</p>
        <div className="report-state-actions"><BackToReports /></div>
      </SafeState>
    </div>;
  }

  if (phase === 'withdrawn') {
    return <div className="report-review" data-phase="withdrawn">
      <SafeState icon="fileX" title="Report withdrawn" headingRef={stateHeadingRef}>
        <p>A required source was deleted or expired. Ask your external agent to create a new report using available sources.</p>
        <div className="report-state-actions">
          <BackToReports />
          <Link className="report-text-action" href={privatePath('connections')} prefetch={false}>
            <ReportIcon name="link" /> Open Connections
          </Link>
        </div>
      </SafeState>
    </div>;
  }

  if (phase === 'error' || phase === 'offline' || !snapshot) {
    const offline = phase === 'offline';
    return <div className="report-review" data-phase={offline ? 'offline' : 'error'}>
      <SafeState icon={offline ? 'offline' : 'alert'} title={offline ? 'You’re offline' : 'Couldn’t load report'}>
        <p role="alert">{offline ? 'Reconnect to load the report.' : 'Try again to open the report.'}</p>
        <div className="report-state-actions">
          <button type="button" className="report-text-action" onClick={() => setRetryTick((v) => v + 1)}>
            <ReportIcon name="retry" /> Retry
          </button>
        </div>
      </SafeState>
    </div>;
  }

  const kindLabel = reportKindLabel(snapshot.kind);
  // Fragment navigation scrolls; focus follows only on an explicit jump.
  const focusAfterJump = (id: string) => window.requestAnimationFrame(() =>
    document.getElementById(id)?.focus({ preventScroll: true }));
  const scopeText = snapshot.scope
    ? `${formatReportScope(snapshot.scope.from, snapshot.scope.through)} (${snapshot.scope.timeZone})`
    : null;
  const sourceCount = snapshot.sources.length;
  const outline = [
    { id: 'report-findings', label: 'Findings' },
    { id: 'report-methods', label: 'Methods' },
    { id: 'report-sources', label: 'Sources' },
    { id: 'report-limitations', label: 'Limitations' },
    ...(snapshot.benchmark ? [{ id: 'report-benchmark', label: 'Benchmark summary' }] : []),
  ];

  return (
    <div className="report-review" data-phase="ready">
      <a className="report-skip" href="#report-document"><ReportIcon name="arrowDown" /> Skip to report</a>
      <BackToReports />

      <header className="report-header">
        <div className="report-identity">
          <h2>{snapshot.title}</h2>
          <p className="report-kind">{kindLabel} · Version {snapshot.version}</p>
          {scopeText && <p className="report-scope-line">
            {scopeText} · {sourceCount} {sourceCount === 1 ? 'source' : 'sources'}
          </p>}
          <p className="report-meta">Generated <time dateTime={snapshot.createdAt}>{formatUtc(snapshot.createdAt)}</time></p>
          <p className="report-meta">Report expires <time dateTime={snapshot.expiresAt}>{formatUtc(snapshot.expiresAt)}</time></p>
          {revalidating && <div className="report-revalidate">
            <span aria-hidden="true"><FaceScannerLoader label="Rechecking report access" /></span>
            <span aria-hidden="true">Rechecking report access…</span>
          </div>}
        </div>

        <section className="report-export" aria-label="Report export">
          <div className="report-export-menu-wrap">
            <ShimmerButton
              ref={exportButtonRef}
              className="report-export-trigger"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls="mcp-report-export-menu"
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              <ReportIcon name="download" /> Export
            </ShimmerButton>
            {menuOpen && (
              <div
                ref={menuRef}
                id="mcp-report-export-menu"
                role="menu"
                aria-label="Export format"
                className="report-export-menu"
                onKeyDown={(event) => {
                  const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
                  const idx = items.indexOf(document.activeElement as HTMLButtonElement);
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setMenuOpen(false);
                    exportButtonRef.current?.focus();
                  } else if (event.key === 'ArrowDown' && items.length > 0) {
                    event.preventDefault();
                    items[(idx + 1) % items.length]?.focus();
                  } else if (event.key === 'ArrowUp' && items.length > 0) {
                    event.preventDefault();
                    items[(idx - 1 + items.length) % items.length]?.focus();
                  } else if (event.key === 'Home' && items.length > 0) {
                    event.preventDefault();
                    items[0]?.focus();
                  } else if (event.key === 'End' && items.length > 0) {
                    event.preventDefault();
                    items[items.length - 1]?.focus();
                  }
                }}
              >
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => void startExport('pdf')}>
                  <ReportIcon name="fileText" /> Export PDF
                </button>
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => void startExport('docx')}>
                  <ReportIcon name="file" /> Export Word (.docx)
                </button>
              </div>
            )}
          </div>
          <p className="report-export-note">Downloaded files stay under your control. You manage any copies you save.</p>

          {(['pdf', 'docx'] as const).map((fmt) => {
            const entry = exportsState[fmt];
            const label = FORMAT_LABEL[fmt];
            const downloading = downloadingFormat === fmt;
            const icon: ReportIconName | 'arc' = entry.phase === 'preparing' ? 'arc'
              : entry.phase === 'ready' ? (entry.downloaded ? 'download' : 'check') : 'alert';
            const detail = entry.phase === 'failed' ? 'Your report is still available.'
              : entry.phase === 'expired' ? 'Request a fresh link for this report.'
              : entry.phase === 'ready' && entry.downloaded ? 'Your browser shows the transfer progress.'
              : entry.phase === 'ready' && entry.expiresAt
                ? `Link expires after 5 minutes (${formatUtc(entry.expiresAt)}).` : '';
            return (
              <div key={fmt} role="group" aria-label={label.group} className="report-format" tabIndex={-1}
                data-export-format={fmt} data-phase={entry.phase}>
                <p className="report-format-status">
                  {entry.phase !== 'idle' && (icon === 'arc'
                    ? <span className="report-format-arc" aria-hidden="true"><CompactArcLoader label={entry.notice} /></span>
                    : <ReportIcon name={icon} />)}
                  <span role="status">{entry.notice ?? ''}</span>
                </p>
                {detail && <p className="report-format-detail">{detail}</p>}
                {entry.phase === 'ready' && entry.downloadPath && (
                  <ShimmerButton className="report-format-action" aria-disabled={downloading}
                    onClick={() => void downloadFile(fmt)}>
                    {downloading ? <>
                      <span aria-hidden="true"><CompactArcLoader /></span> Downloading {label.full}…
                    </> : `Download ${label.full}`}
                  </ShimmerButton>
                )}
                {(entry.phase === 'failed' || entry.phase === 'expired') && (
                  <ShimmerButton className="report-format-action" data-outline={entry.phase === 'expired' || undefined}
                    onClick={() => void startExport(fmt)}>
                    {entry.phase === 'expired' ? `Get new ${label.short} link` : `Retry ${label.short} export`}
                  </ShimmerButton>
                )}
              </div>
            );
          })}
        </section>
      </header>

      <div className="report-divider" aria-hidden="true" />

      <div className="report-body">
        <nav className="report-outline" aria-label="On this report" data-open={outlineOpen}>
          <button type="button" className="report-outline-toggle" aria-expanded={outlineOpen}
            aria-controls={outlineId} onClick={() => setOutlineOpen((open) => !open)}>
            On this report <span className={outlineOpen ? 'report-flip' : undefined}><ReportIcon name="chevronDown" /></span>
          </button>
          <p className="report-outline-title" aria-hidden="true">On this report</p>
          <ul id={outlineId}>
            {outline.map(item => <li key={item.id}>
              <a href={`#${item.id}`} aria-current={currentSection === item.id ? 'location' : undefined}
                onClick={() => {
                  setOutlineOpen(false);
                  focusAfterJump(item.id);
                }}>
                <span className="report-outline-marker"><ReportIcon name="arrowRight" size={14} /></span>
                {item.label}
              </a>
            </li>)}
          </ul>
        </nav>

        <div className="report-document" id="report-document" tabIndex={-1}>
          <section className="report-section" aria-labelledby="report-findings">
            <h3 id="report-findings" tabIndex={-1}>Findings</h3>
            {snapshot.findings.map((finding, index) => (
              <article key={`${finding.claim}-${index}`} className="report-finding">
                <h4>{finding.claim}</h4>
                {finding.figures.map((figure, figIdx) => (
                  <div key={`${figure.label}-${figIdx}`} className="report-figure">
                    <p className="report-figure-label">{figure.label}</p>
                    <p className="report-figure-value">
                      {formatMetricValue(figure.metric.value, figure.metric.unit)} {figure.metric.unit}
                    </p>
                    <p className="report-figure-method">{figureDescription(figure)}</p>
                  </div>
                ))}
                <div className="report-evidence">
                  <AnimatedDisclosure
                    label={<><ReportIcon name="chevronDown" /> Show evidence<span className="report-sr"> for finding {index + 1}</span></>}
                    expandedLabel={<><span className="report-flip"><ReportIcon name="chevronDown" /></span> Hide evidence<span className="report-sr"> for finding {index + 1}</span></>}>
                    <ol className="report-evidence-panel">
                      {finding.figures.map((figure, figIdx) => (
                        <li key={`${figure.label}-ev-${figIdx}`}>
                          <p className="report-evidence-title">{figure.label}</p>
                          <p>
                            Method {figure.provenance.methodVersion} · analysis {figure.provenance.analysisVersion} ·
                            input revision <code>{figure.provenance.inputRevision}</code>
                          </p>
                          {figure.sourceSessionIds.length > 0 && <p className="report-evidence-sources">
                            {figure.sourceSessionIds.map((sid) => {
                              const srcIdx = snapshot.sources.findIndex((s) => s.sessionId === sid);
                              const srcLabel = srcIdx >= 0 ? snapshot.sources[srcIdx].label : sid;
                              return srcIdx >= 0
                                ? <a key={sid} className="report-text-action" href={`#report-source-${srcIdx + 1}`}
                                  aria-label={`View source: ${srcLabel}`}
                                  onClick={() => focusAfterJump(`report-source-${srcIdx + 1}`)}>
                                  <ReportIcon name="arrowDown" /> View source
                                </a>
                                : <span key={sid}>{srcLabel}</span>;
                            })}
                          </p>}
                        </li>
                      ))}
                    </ol>
                  </AnimatedDisclosure>
                </div>
              </article>
            ))}
          </section>

          <section className="report-section" aria-labelledby="report-methods">
            <h3 id="report-methods" tabIndex={-1}>Methods</h3>
            <dl className="report-inline-facts">
              <div><dt>Inputs</dt><dd>{snapshot.inputVersion}</dd></div>
              <div><dt>Template</dt><dd>{snapshot.templateVersion}</dd></div>
            </dl>
          </section>

          <section className="report-section" aria-labelledby="report-sources">
            <h3 id="report-sources" tabIndex={-1}>Sources</h3>
            <p className="report-callout" data-tone="validated">
              <ReportIcon name="check" />
              <span>RAFIQ checked each finding against these approved sources before publishing this snapshot.</span>
            </p>
            <ol className="report-sources">
              {snapshot.sources.map((source, idx) => (
                <li key={source.sessionId} id={`report-source-${idx + 1}`} tabIndex={-1}>
                  <h4>{source.label}</h4>
                  <p>Input revision <code>{source.inputRevision}</code> · method {source.methodVersion}</p>
                </li>
              ))}
            </ol>
          </section>

          <section className="report-section" aria-labelledby="report-limitations">
            <h3 id="report-limitations" tabIndex={-1}>Limitations</h3>
            <div className="report-callout" data-tone="limits">
              <ReportIcon name="alert" />
              <ul>
                {snapshot.limitations.map((limit) => (
                  <li key={limit}>{limit}</li>
                ))}
              </ul>
            </div>
          </section>

          {snapshot.benchmark && (
            <section className="report-section" aria-labelledby="report-benchmark">
              <h3 id="report-benchmark" tabIndex={-1}>Benchmark summary</h3>
              {(snapshot.benchmark.releaseId || snapshot.benchmark.scope) && <p className="report-benchmark-scope">
                Approved aggregate
                {snapshot.benchmark.releaseId && <> · release <code>{snapshot.benchmark.releaseId}</code></>}
                {snapshot.benchmark.scope && <> · {snapshot.benchmark.scope}</>}
              </p>}
              {snapshot.benchmark.falseWarningsPerHour?.value !== null && snapshot.benchmark.falseWarningsPerHour?.value !== undefined && (
                <p className="report-benchmark-value">
                  {snapshot.benchmark.falseWarningsPerHour.value} {snapshot.benchmark.falseWarningsPerHour.unit}
                </p>
              )}
              <dl className="report-inline-facts">
                {snapshot.benchmark.datasetVersion && (
                  <div><dt>Dataset version</dt><dd>{snapshot.benchmark.datasetVersion}</dd></div>
                )}
                {snapshot.benchmark.warningDelayP95Ms?.value !== null && snapshot.benchmark.warningDelayP95Ms?.value !== undefined && (
                  <div>
                    <dt>Warning delay (P95)</dt>
                    <dd>{snapshot.benchmark.warningDelayP95Ms.value} {snapshot.benchmark.warningDelayP95Ms.unit}</dd>
                  </div>
                )}
                {snapshot.benchmark.overallCoverage?.value !== null && snapshot.benchmark.overallCoverage?.value !== undefined && (
                  <div>
                    <dt>Overall coverage</dt>
                    <dd>{snapshot.benchmark.overallCoverage.value} {snapshot.benchmark.overallCoverage.unit}</dd>
                  </div>
                )}
              </dl>
              {Array.isArray(snapshot.benchmark.classes) && snapshot.benchmark.classes.length > 0 && (
                <DataTable caption="Benchmark by behavior" columns={['Behavior', 'Precision', 'Recall', 'F1']}>
                  {snapshot.benchmark.classes.map((cls) => (
                    <tr key={cls.behavior}>
                      <td>{cls.behavior}</td>
                      <td>{cls.precision?.value ?? 'Unavailable'}</td>
                      <td>{cls.recall?.value ?? 'Unavailable'}</td>
                      <td>{cls.f1?.value ?? 'Unavailable'}</td>
                    </tr>
                  ))}
                </DataTable>
              )}
              {Array.isArray(snapshot.benchmark.limitations) && snapshot.benchmark.limitations.length > 0 && (
                <ul className="report-benchmark-limits">
                  {snapshot.benchmark.limitations.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
