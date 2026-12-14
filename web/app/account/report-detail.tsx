'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import type { ExportStatus, ReportSnapshot } from './report-contract';
import { GateProblem, type GateRequest } from './session-contract';

type ExportFormat = 'pdf' | 'docx';
type FormatUiState = {
  phase: 'idle' | 'preparing' | 'ready' | 'failed' | 'expired';
  exportId?: string;
  requestKey?: string;
  statusPath?: string;
  downloadPath?: string;
  expiresAt?: string;
  notice?: string;
};

const INITIAL_EXPORT_STATE: Record<ExportFormat, FormatUiState> = {
  pdf: { phase: 'idle' },
  docx: { phase: 'idle' },
};

function formatUtc(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  }) + ' UTC';
}

function formatMetricValue(value: number, unit: string): string {
  if (unit === 'count' || unit === 'ms') return String(Math.round(value));
  return String(value);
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
  const [phase, setPhase] = useState<'loading' | 'ready' | 'expired' | 'withdrawn' | 'error'>('loading');
  const [snapshot, setSnapshot] = useState<ReportSnapshot | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [exportsState, setExportsState] = useState<Record<ExportFormat, FormatUiState>>(INITIAL_EXPORT_STATE);
  const [downloadingFormat, setDownloadingFormat] = useState<ExportFormat | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const outlineRef = useRef<HTMLDetailsElement>(null);
  const pollTimers = useRef<Partial<Record<ExportFormat, number>>>({});
  const stateHeadingRef = useRef<HTMLHeadingElement>(null);
  const actionControllers = useRef<AbortController[]>([]);

  const trackAbort = () => {
    const controller = new AbortController();
    actionControllers.current.push(controller);
    return controller;
  };

  const refreshExportFocus = useRef(false);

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

  // Export URLs can expire independently. Only the owner read can say
  // whether the underlying report was withdrawn, expired or is unavailable.
  function recheckReport(unavailableFormat?: ExportFormat) {
    clearTimers();
    setSnapshot(null);
    refreshExportFocus.current = Boolean(unavailableFormat);
    if (unavailableFormat) {
      const label = unavailableFormat === 'pdf' ? 'PDF' : 'Word';
      setExportsState({
        ...INITIAL_EXPORT_STATE,
        [unavailableFormat]: {
          phase: 'expired',
          notice: `${label} download link is unavailable.`,
        },
      });
    } else {
      setExportsState(INITIAL_EXPORT_STATE);
    }
    setPhase('loading');
    setRetryTick((previous) => previous + 1);
  }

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
      if (signal.aborted) return;
      setSnapshot(null);
      clearTimers();
      setExportsState(INITIAL_EXPORT_STATE);
      if (error instanceof GateProblem) {
        if (error.code === 'report_expired') setPhase('expired');
        else if (error.code === 'report_withdrawn') setPhase('withdrawn');
        else if (error.status === 404 || error.code === 'resource_unavailable') onUnavailable();
        else setPhase('error');
      } else {
        setPhase('error');
      }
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
    if (phase === 'expired' || phase === 'withdrawn') {
      refreshExportFocus.current = false;
      stateHeadingRef.current?.focus();
    } else if (phase === 'ready' && refreshExportFocus.current) {
      refreshExportFocus.current = false;
      exportButtonRef.current?.focus();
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
            notice: format === 'pdf' ? 'PDF ready to download' : 'Word document ready to download',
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
            notice: format === 'pdf' ? 'PDF download link expired' : 'Word download link expired',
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
            notice: format === 'pdf' ? 'Couldn’t prepare PDF.' : 'Couldn’t prepare Word document.',
          },
        }));
        return;
      }
      pollTimers.current[format] = window.setTimeout(() => {
        void pollExport(format, statusPath);
      }, 800);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof GateProblem && error.status === 404) {
        recheckReport();
        return;
      }
      setExportsState((prev) => ({
        ...prev,
        [format]: {
          ...prev[format],
          phase: 'failed',
          notice: format === 'pdf' ? 'Couldn’t check PDF export status.' : 'Couldn’t check Word export status.',
        },
      }));
    }
  }

  async function startExport(format: ExportFormat) {
    if (!snapshot) return;
    setMenuOpen(false);
    exportButtonRef.current?.focus();
    const requestKey = crypto.randomUUID();
    setExportsState((prev) => ({
      ...prev,
      [format]: {
        phase: 'preparing',
        requestKey,
        notice: format === 'pdf' ? 'Preparing PDF…' : 'Preparing Word document…',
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
            notice: format === 'pdf' ? 'PDF ready to download' : 'Word document ready to download',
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
            notice: format === 'pdf' ? 'Couldn’t prepare PDF.' : 'Couldn’t prepare Word document.',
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
      if (error instanceof GateProblem && error.status === 404) {
        recheckReport();
        return;
      }
      setExportsState((prev) => ({
        ...prev,
        [format]: {
          phase: 'failed',
          requestKey,
          notice: format === 'pdf' ? 'Couldn’t start PDF export.' : 'Couldn’t start Word export.',
        },
      }));
    }
  }

  async function downloadFile(format: ExportFormat) {
    const entry = exportsState[format];
    if (!entry.downloadPath || downloadingFormat) return;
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
        [format]: { ...prev[format], notice: 'Download started' },
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof GateProblem && error.status === 404) {
        recheckReport(format);
      } else {
        setExportsState((prev) => ({
          ...prev,
          [format]: {
            ...prev[format],
            notice: format === 'pdf' ? 'Couldn’t download PDF. Try again.' : 'Couldn’t download Word document. Try again.',
          },
        }));
      }
    } finally {
      setDownloadingFormat(null);
    }
  }

  if (!active || phase === 'loading') {
    return (
      <>
        <p><Link href={privatePath('reports')} prefetch={false}>Back to reports</Link></p>
        <p role="status">Loading report…</p>
      </>
    );
  }

  if (phase === 'expired' || phase === 'withdrawn') {
    const headingText = phase === 'expired' ? 'Report expired' : 'Report withdrawn';
    return (
      <section className="connections-card" aria-labelledby="report-terminal-heading">
        <h2 id="report-terminal-heading" ref={stateHeadingRef} tabIndex={-1}>{headingText}</h2>
        <p>
          {phase === 'withdrawn'
            ? 'A required source was deleted or expired. Ask your external agent to create a new report using available sources.'
            : 'Hosted access ended for this report. Ask your external agent to request a new report using eligible sources.'}
        </p>
        <div className="connections-actions">
          <Link href={privatePath('reports')} prefetch={false}>Back to reports</Link>
          <Link href={privatePath('connections')} prefetch={false}>Open Connections</Link>
        </div>
      </section>
    );
  }

  if (phase === 'error' || !snapshot) {
    return (
      <div className="connections-error">
        <p role="alert">Couldn’t load report</p>
        <button type="button" className="entry-action entry-secondary" onClick={() => setRetryTick((v) => v + 1)}>
          Retry
        </button>
        <Link href={privatePath('reports')} prefetch={false}>Back to reports</Link>
      </div>
    );
  }

  const kindLabel = snapshot.kind === 'personalTrend' ? 'Personal trend report' : 'Session report';

  return (
    <div className="mcp-report-detail">
      <p className="connections-back">
        <Link href={privatePath('reports')} prefetch={false}>Back to reports</Link>
      </p>

      <header className="mcp-report-header">
        <div>
          <h2>{snapshot.title}</h2>
          <dl className="connections-rows">
            <div>
              <dt>Report type</dt>
              <dd>{kindLabel}</dd>
            </div>
            {snapshot.scope && (
              <div>
                <dt>Source period</dt>
                <dd>
                  {snapshot.scope.from === snapshot.scope.through
                    ? snapshot.scope.from
                    : `${snapshot.scope.from} through ${snapshot.scope.through}`}{' '}
                  ({snapshot.scope.timeZone})
                </dd>
              </div>
            )}
            <div>
              <dt>Created</dt>
              <dd><time dateTime={snapshot.createdAt}>{formatUtc(snapshot.createdAt)}</time></dd>
            </div>
            <div>
              <dt>Expires</dt>
              <dd><time dateTime={snapshot.expiresAt}>{formatUtc(snapshot.expiresAt)}</time></dd>
            </div>
            <div>
              <dt>Report version</dt>
              <dd>{snapshot.version}</dd>
            </div>
          </dl>
        </div>

        <section className="mcp-report-export" aria-label="Report export">
          <div className="mcp-export-menu-wrap">
            <button
              ref={exportButtonRef}
              type="button"
              className="entry-action"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls="mcp-report-export-menu"
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              Export
            </button>
            {menuOpen && (
              <div
                ref={menuRef}
                id="mcp-report-export-menu"
                role="menu"
                aria-label="Export format"
                className="mcp-export-menu"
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
                  Export PDF
                </button>
                <button type="button" role="menuitem" tabIndex={-1} onClick={() => void startExport('docx')}>
                  Export Word (.docx)
                </button>
              </div>
            )}
          </div>
          <p className="connections-note">Downloaded files stay under your control. You manage any copies you save.</p>

          {(['pdf', 'docx'] as const).map((fmt) => {
            const entry = exportsState[fmt];
            const label = fmt === 'pdf' ? 'PDF' : 'Word (.docx)';
            return (
              <div key={fmt} className="mcp-export-row" data-export-format={fmt}>
                <p role="status" className="profile-status">{entry.notice ?? ''}</p>
                {entry.phase === 'ready' && entry.downloadPath && (
                  <div className="connections-actions">
                    <button
                      type="button"
                      className="entry-action entry-secondary"
                      aria-disabled={downloadingFormat === fmt}
                      onClick={() => void downloadFile(fmt)}
                    >
                      {downloadingFormat === fmt ? `Downloading ${label}…` : `Download ${label}`}
                    </button>
                    {entry.expiresAt && (
                      <span className="connections-note">
                        Link expires after 5 minutes ({formatUtc(entry.expiresAt)}).
                      </span>
                    )}
                  </div>
                )}
                {(entry.phase === 'failed' || entry.phase === 'expired') && (
                  <button
                    type="button"
                    className="entry-action entry-secondary"
                    onClick={() => void startExport(fmt)}
                  >
                    {entry.phase === 'expired'
                      ? (fmt === 'pdf' ? 'Get new PDF link' : 'Get new Word link')
                      : (fmt === 'pdf' ? 'Retry PDF export' : 'Retry Word export')}
                  </button>
                )}
              </div>
            );
          })}
        </section>
      </header>

      <div className="mcp-report-layout">
        <nav className="mcp-report-outline" aria-label="On this report">
          <details ref={outlineRef} open>
            <summary>On this report</summary>
            <ul
              onClick={(event) => {
                if ((event.target as HTMLElement)?.closest('a') && outlineRef.current) {
                  outlineRef.current.open = false;
                }
              }}
            >
              <li><a href="#report-findings">Findings</a></li>
              <li><a href="#report-methods">Methods</a></li>
              <li><a href="#report-sources">Sources</a></li>
              <li><a href="#report-limitations">Limitations</a></li>
              {snapshot.benchmark && <li><a href="#report-benchmark">Benchmark summary</a></li>}
            </ul>
          </details>
        </nav>

        <div className="mcp-report-body">
          <section aria-labelledby="report-findings">
            <h3 id="report-findings" tabIndex={-1}>Findings</h3>
            {snapshot.findings.map((finding, index) => (
              <article key={`${finding.claim}-${index}`} className="connections-card">
                <h4>{finding.claim}</h4>
                <ul>
                  {finding.figures.map((figure, figIdx) => (
                    <li key={`${figure.label}-${figIdx}`}>
                      <strong>{figure.label}:</strong>{' '}
                      {formatMetricValue(figure.metric.value, figure.metric.unit)} {figure.metric.unit}. {figure.method}{' '}
                      (Sample size {figure.metric.sampleSize}
                      {figure.metric.denominator !== null && figure.denominatorUnit
                        ? `; denominator ${figure.metric.denominator} ${figure.denominatorUnit}`
                        : ''}
                      )
                    </li>
                  ))}
                </ul>
                <details className="connections-disclosure">
                  <summary aria-label={`Show evidence for finding ${index + 1}`}>Show evidence</summary>
                  <ol>
                    {finding.figures.map((figure, figIdx) => (
                      <li key={`${figure.label}-ev-${figIdx}`}>
                        <strong>{figure.label}</strong>
                        <dl className="connections-rows">
                          <div>
                            <dt>Method version</dt>
                            <dd>{figure.provenance.methodVersion}</dd>
                          </div>
                          <div>
                            <dt>Analysis version</dt>
                            <dd>{figure.provenance.analysisVersion}</dd>
                          </div>
                          <div>
                            <dt>Input revision</dt>
                            <dd><code>{figure.provenance.inputRevision}</code></dd>
                          </div>
                          {figure.sourceSessionIds.length > 0 && (
                            <div>
                              <dt>Sources</dt>
                              <dd>
                                {figure.sourceSessionIds.map((sid, sIdx) => {
                                  const srcIdx = snapshot.sources.findIndex((s) => s.sessionId === sid);
                                  const srcLabel = srcIdx >= 0 ? snapshot.sources[srcIdx].label : sid;
                                  return (
                                    <span key={sid}>
                                      {sIdx > 0 ? ', ' : ''}
                                      {srcIdx >= 0 ? <a href={`#report-source-${srcIdx + 1}`}>{srcLabel}</a> : srcLabel}
                                    </span>
                                  );
                                })}
                              </dd>
                            </div>
                          )}
                        </dl>
                      </li>
                    ))}
                  </ol>
                </details>
              </article>
            ))}
          </section>

          <section aria-labelledby="report-methods">
            <h3 id="report-methods" tabIndex={-1}>Methods</h3>
            <dl className="connections-rows">
              <div>
                <dt>Inputs</dt>
                <dd>{snapshot.inputVersion}</dd>
              </div>
              <div>
                <dt>Template</dt>
                <dd>{snapshot.templateVersion}</dd>
              </div>
            </dl>
          </section>

          <section aria-labelledby="report-sources">
            <h3 id="report-sources" tabIndex={-1}>Sources</h3>
            <ol className="connections-list">
              {snapshot.sources.map((source, idx) => (
                <li key={source.sessionId} id={`report-source-${idx + 1}`} className="connections-card">
                  <h4>{source.label}</h4>
                  <dl className="connections-rows">
                    <div>
                      <dt>Input revision</dt>
                      <dd><code>{source.inputRevision}</code></dd>
                    </div>
                    <div>
                      <dt>Method version</dt>
                      <dd>{source.methodVersion}</dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ol>
          </section>

          <section aria-labelledby="report-limitations">
            <h3 id="report-limitations" tabIndex={-1}>Limitations</h3>
            <ul>
              {snapshot.limitations.map((limit) => (
                <li key={limit}>{limit}</li>
              ))}
            </ul>
          </section>

          {snapshot.benchmark && (
            <section aria-labelledby="report-benchmark">
              <h3 id="report-benchmark" tabIndex={-1}>Benchmark summary</h3>
              <dl className="connections-rows">
                {snapshot.benchmark.releaseId && (
                  <div>
                    <dt>Release</dt>
                    <dd><code>{snapshot.benchmark.releaseId}</code></dd>
                  </div>
                )}
                {snapshot.benchmark.scope && (
                  <div>
                    <dt>Scope</dt>
                    <dd>{snapshot.benchmark.scope}</dd>
                  </div>
                )}
                {snapshot.benchmark.datasetVersion && (
                  <div>
                    <dt>Dataset version</dt>
                    <dd>{snapshot.benchmark.datasetVersion}</dd>
                  </div>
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
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Behavior</th>
                      <th scope="col">Precision</th>
                      <th scope="col">Recall</th>
                      <th scope="col">F1</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.benchmark.classes.map((cls) => (
                      <tr key={cls.behavior}>
                        <td>{cls.behavior}</td>
                        <td>{cls.precision?.value ?? 'Unavailable'}</td>
                        <td>{cls.recall?.value ?? 'Unavailable'}</td>
                        <td>{cls.f1?.value ?? 'Unavailable'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {Array.isArray(snapshot.benchmark.limitations) && snapshot.benchmark.limitations.length > 0 && (
                <ul>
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
