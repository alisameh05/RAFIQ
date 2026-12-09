import { GateProblem } from './session-contract';

export const MAX_STUDY_AGGREGATE_BYTES = 65_536;
export const STUDY_AGGREGATE_FORMAT = 'rafiq-studio-aggregate-json-v1';

export function studyAggregateName(jobId: string) {
  return `rafiq-studio-aggregate-${jobId}.json`;
}

export function jobIdFromExportPath(path: string) {
  return /^\/analysis\/studio\/runs\/([^/?#]+)\/export$/.exec(path)?.[1] ?? '';
}

function isJsonMediaType(header: string | null) {
  return header?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

// Read the approved aggregate as bounded UTF-8 JSON bytes. Anything else is not handed to the browser.
export async function boundedStudyAggregate(response: Response, signal: AbortSignal, jobId: string) {
  const lengthHeader = response.headers.get('Content-Length');
  const expectedLength = lengthHeader === null ? null : Number(lengthHeader);
  const reader = response.body?.getReader();
  const validHeader = reader && response.status === 200 && isJsonMediaType(response.headers.get('Content-Type'))
    && (expectedLength === null
      || (Number.isInteger(expectedLength) && expectedLength > 0 && expectedLength <= MAX_STUDY_AGGREGATE_BYTES));
  if (!validHeader) {
    await reader?.cancel().catch(() => undefined);
    throw new GateProblem('invalid_study_export', undefined, 422);
  }
  const limit = expectedLength ?? MAX_STUDY_AGGREGATE_BYTES;
  const chunks: Uint8Array[] = [];
  let used = 0;
  try {
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      if (next.value.length > limit - used) throw new GateProblem('invalid_study_export', undefined, 422);
      chunks.push(next.value);
      used += next.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (used === 0 || (expectedLength !== null && used !== expectedLength)) {
    throw new Error('Incomplete study download');
  }
  const data = new Uint8Array(used);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  const document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) as {
    format?: unknown;
    run?: { jobId?: unknown };
  };
  if (document.format !== STUDY_AGGREGATE_FORMAT || document.run?.jobId !== jobId) {
    throw new GateProblem('invalid_study_export', undefined, 422);
  }
  return new Blob([data], { type: 'application/json' });
}
