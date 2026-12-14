import { GateProblem } from './session-contract';

export const MAX_REPORT_EXPORT_BYTES = 8 * 1024 * 1024;

export type ReportJobState =
  | 'queued'
  | 'processing'
  | 'ready'
  | 'revisionRequired'
  | 'blocked'
  | 'failed'
  | 'expired'
  | 'withdrawn';

export type ReportSummary = {
  job: {
    jobId: string;
    state: ReportJobState;
    reasonCode: string | null;
    updatedAt: string;
  };
  reportId: string | null;
  kind: 'session' | 'personalTrend';
  createdAt: string;
  expiresAt: string | null;
};

export type ReportPage = {
  items: ReportSummary[];
  nextCursor: string | null;
};

export type ReportFigure = {
  label: string;
  metric: {
    status: string;
    value: number;
    unit: string;
    sampleSize: number;
    denominator: number | null;
    reason: string | null;
  };
  provenance: {
    inputRevision: string;
    methodVersion: string;
    analysisVersion: string;
    observationUnit: string;
  };
  method: string;
  denominatorUnit: string | null;
  sourceSessionIds: string[];
};

export type ReportFinding = {
  claim: string;
  evidenceIds: string[];
  figures: ReportFigure[];
};

export type ReportSource = {
  label: string;
  sessionId: string;
  inputRevision: string;
  methodVersion: string;
};

export type BenchmarkMetric = {
  status: string;
  value: number | null;
  unit: string;
  sampleSize?: number;
  denominator?: number | null;
  reason?: string | null;
};

export type BenchmarkClassMetrics = {
  behavior: string;
  tp?: number;
  fp?: number;
  tn?: number;
  fn?: number;
  precision?: BenchmarkMetric;
  recall?: BenchmarkMetric;
  f1?: BenchmarkMetric;
  accuracy?: BenchmarkMetric;
  coverage?: BenchmarkMetric;
};

export type ReportBenchmark = {
  releaseId?: string;
  scope?: string;
  sample?: number;
  sampleUnit?: string;
  datasetVersion?: string;
  annotationVersion?: string;
  scoringVersion?: string;
  method?: string;
  monitoredHours?: number;
  falseWarningsPerHour?: BenchmarkMetric;
  warningDelayP95Ms?: BenchmarkMetric;
  overallCoverage?: BenchmarkMetric;
  versions?: Record<string, string>;
  classes?: BenchmarkClassMetrics[];
  limitations?: string[];
};

export type ReportSnapshot = {
  reportId: string;
  kind: 'session' | 'personalTrend';
  title: string;
  createdAt: string;
  expiresAt: string;
  version: string;
  templateVersion: string;
  inputVersion: string;
  scope: { from: string; through: string; timeZone: string } | null;
  findings: ReportFinding[];
  sources: ReportSource[];
  limitations: string[];
  benchmark?: ReportBenchmark | null;
};

export type ExportStatus = {
  exportId?: string;
  format?: 'pdf' | 'docx';
  job: {
    jobId: string;
    state: 'queued' | 'processing' | 'ready' | 'failed';
    updatedAt: string;
    reasonCode: string | null;
  };
  statusPath?: string;
  download?: {
    path: string;
    expiresAt: string;
  } | null;
};

export async function boundedReportExport(
  response: Response,
  signal: AbortSignal,
  format: 'pdf' | 'docx',
): Promise<Blob> {
  const contentType = (response.headers.get('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase();
  const expectedType = format === 'pdf'
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const lengthHeader = response.headers.get('Content-Length');
  const expectedLength = lengthHeader === null ? null : Number(lengthHeader);
  const reader = response.body?.getReader();
  const validHeader = reader
    && response.status === 200
    && contentType === expectedType
    && (expectedLength === null
      || (Number.isInteger(expectedLength) && expectedLength > 0 && expectedLength <= MAX_REPORT_EXPORT_BYTES));

  if (!validHeader) {
    await reader?.cancel().catch(() => undefined);
    throw new GateProblem('invalid_report_export', undefined, 422);
  }

  const limit = expectedLength ?? MAX_REPORT_EXPORT_BYTES;
  const chunks: Uint8Array[] = [];
  let used = 0;
  try {
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      if (next.value.length > limit - used) {
        throw new GateProblem('invalid_report_export', undefined, 422);
      }
      chunks.push(next.value);
      used += next.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (used === 0 || (expectedLength !== null && used !== expectedLength)) {
    throw new Error('Incomplete report export download');
  }
  const data = new Uint8Array(used);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }

  const validMagic = format === 'pdf'
    ? data.length >= 5 && data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46 && data[4] === 0x2d
    : data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
  if (!validMagic) {
    throw new GateProblem('invalid_report_export', undefined, 422);
  }

  return new Blob([data], { type: expectedType });
}

/** Pen scope text such as "3–16 Nov 2026" from frozen calendar dates (YYYY-MM-DD). */
export function formatReportScope(from: string, through: string): string {
  const parse = (value: string) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  };
  const start = parse(from);
  const end = parse(through);
  if (!start || !end) return from === through ? from : `${from} – ${through}`;
  const part = (date: Date, options: Intl.DateTimeFormatOptions) =>
    date.toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });
  const full = (date: Date) => part(date, { day: 'numeric', month: 'short', year: 'numeric' });
  if (from === through) return full(start);
  if (start.getUTCFullYear() !== end.getUTCFullYear()) return `${full(start)} – ${full(end)}`;
  if (start.getUTCMonth() !== end.getUTCMonth()) {
    return `${part(start, { day: 'numeric', month: 'short' })} – ${full(end)}`;
  }
  return `${start.getUTCDate()}–${full(end)}`;
}

export function reportKindLabel(kind: ReportSummary['kind']): string {
  return kind === 'personalTrend' ? 'Personal trend report' : 'Session report';
}

/** Report timestamps are shown in UTC so list, review and exports name the same instant. */
export function formatReportUtc(value: string): { date: string; time: string; full: string } {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { date: value, time: '', full: value };
  const day = date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }) + ' UTC';
  return { date: day, time, full: day + ', ' + time };
}
