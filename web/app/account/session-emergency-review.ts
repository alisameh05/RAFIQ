import { clipUuid } from './clip-playback-contract';
import { parseAttempts, type ContactAttempt } from './emergency-dispatch';

const stopLabels = {
  canceled: 'Canceled',
  recovered: 'Qualification ended after recovery',
  paused: 'Monitoring paused',
  observationLost: 'Observation lost',
  ended: 'Session ended',
  revoked: 'Authority withdrawn',
  disconnected: 'Authorization request disconnected',
};

type StopReason = keyof typeof stopLabels;
export type RecordedEmergency = {
  itemId: string;
  incidentId: string | null;
  atMs: number;
  startedAt: string | null;
  stoppedAt: string | null;
  stopReason: StopReason | null;
  attempts: ContactAttempt[];
};

export function readRecordedEmergencies(value: unknown, start: string, domain: number): RecordedEmergency[] {
  if (!Array.isArray(value) || value.length > 1024) throw new Error('Invalid recorded emergency evidence');
  const seen = new Set<string>();
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) throw new Error('Invalid recorded emergency occurrence');
    const { sequenceId, incidentId, startedAt, stoppedAt, stopReason, attempts } = entry as Record<string, unknown>;
    const started = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
    const stopped = typeof stoppedAt === 'string' ? Date.parse(stoppedAt) : NaN;
    if (!clipUuid(sequenceId) || seen.has(sequenceId)
      || (incidentId !== null && !clipUuid(incidentId))
      || (startedAt !== null && !Number.isFinite(started))
      || (stoppedAt !== null && (!Number.isFinite(stopped) || stopped < started))
      || (startedAt === null && (incidentId !== null || !Number.isFinite(stopped) || stopReason === null))
      || (stopReason !== null && (typeof stopReason !== 'string' || !Object.hasOwn(stopLabels, stopReason)))) {
      throw new Error('Invalid recorded emergency occurrence');
    }
    seen.add(sequenceId);
    const atMs = (startedAt === null ? stopped : started) - Date.parse(start);
    if (!Number.isFinite(atMs) || atMs < 0 || atMs > domain) return [];
    return [{ itemId: sequenceId, incidentId, atMs, startedAt: typeof startedAt === 'string' ? startedAt : null,
      stoppedAt: typeof stoppedAt === 'string' ? stoppedAt : null,
      stopReason: stopReason as StopReason | null, attempts: parseAttempts(attempts) }];
  });
}

export function emergencyLabel(event: RecordedEmergency) {
  if (event.stopReason) return stopLabels[event.stopReason];
  return event.stoppedAt ? 'Sequence stopped' : 'Countdown recorded';
}
