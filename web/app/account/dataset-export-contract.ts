import { GateProblem } from './session-contract';

export const MAX_DATASET_CSV_BYTES = 25 * 1024 * 1024;
export const DATASET_CSV_HEADER = 'Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert';

function isCsvMediaType(header: string | null) {
  return header?.split(';', 1)[0].trim().toLowerCase() === 'text/csv';
}

export async function boundedDatasetCsv(response: Response, signal: AbortSignal) {
  const lengthHeader = response.headers.get('Content-Length');
  const expectedLength = lengthHeader === null ? null : Number(lengthHeader);
  const reader = response.body?.getReader();
  const validHeader = reader && response.status === 200 && isCsvMediaType(response.headers.get('Content-Type'))
    && (expectedLength === null
      || (Number.isInteger(expectedLength) && expectedLength > 0 && expectedLength <= MAX_DATASET_CSV_BYTES));
  if (!validHeader) {
    await reader?.cancel().catch(() => undefined);
    throw new GateProblem('invalid_dataset_export', undefined, 422);
  }
  const limit = expectedLength ?? MAX_DATASET_CSV_BYTES;
  const chunks: Uint8Array[] = [];
  let used = 0;
  try {
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      if (next.value.length > limit - used) throw new GateProblem('invalid_dataset_export', undefined, 422);
      chunks.push(next.value);
      used += next.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (used === 0 || (expectedLength !== null && used !== expectedLength)) {
    throw new Error('Incomplete dataset CSV download');
  }
  const data = new Uint8Array(used);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const firstLine = text.split(/\r?\n/, 1)[0];
  if (firstLine !== DATASET_CSV_HEADER) {
    throw new GateProblem('invalid_dataset_export', undefined, 422);
  }
  return new Blob([data], { type: 'text/csv;charset=utf-8' });
}
