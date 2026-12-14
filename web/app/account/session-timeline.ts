import type { Detection, Incident, LocalItem, Warning } from './local-records';
import { emergencyLabel, type RecordedEmergency } from './session-emergency-review';

export type TimelineRange = { start: number; end: number };
export type TimelineEvent =
  | { kind: 'incident'; item: Incident }
  | { kind: 'warning'; item: Warning }
  | { kind: 'emergency'; item: RecordedEmergency };

export const eventNames = { incident: 'Incident', warning: 'Warning', emergency: 'Emergency Mode' };

export const behaviorLabels: Record<string, string> = {
  drowsiness: 'Drowsiness',
  distraction: 'Distraction',
  phoneUse: 'Phone use',
  eating: 'Eating',
  drinking: 'Drinking',
};

export function elapsedExact(value: number) {
  const milliseconds = Math.max(0, Math.round(value));
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const seconds = Math.floor((milliseconds % 60_000) / 1000);
  const remainder = milliseconds % 1000;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(remainder).padStart(3, '0')}`;
}

export function timelineEvents(items: LocalItem[], emergencies: RecordedEmergency[] = []): TimelineEvent[] {
  const events: TimelineEvent[] = [
    ...items.filter((item): item is Incident => item.kind === 'incident')
      .map((item) => ({ kind: 'incident' as const, item })),
    ...items.filter((item): item is Warning => item.kind === 'warning')
      .map((item) => ({ kind: 'warning' as const, item })),
    ...emergencies.map((item) => ({ kind: 'emergency' as const, item })),
  ];
  return events.sort((left, right) => eventTime(left) - eventTime(right)
    || eventKey(left).localeCompare(eventKey(right)));
}

export function eventTime(event: TimelineEvent) {
  return event.kind === 'incident' ? event.item.startMs : event.item.atMs;
}

export function eventKey(event: TimelineEvent) {
  return event.kind + ':' + event.item.itemId;
}

export function eventLabel(event: TimelineEvent, items: LocalItem[]) {
  if (event.kind === 'incident') return `Incident · ${elapsedExact(event.item.startMs)}`;
  if (event.kind === 'emergency') return `Emergency Mode · ${emergencyLabel(event.item)}`;
  const names = event.item.detectionIds.map((id) =>
    items.find((item): item is Detection => item.kind === 'detection' && item.itemId === id))
    .filter((item): item is Detection => item !== undefined)
    .map((item) => behaviorLabels[item.behavior] ?? item.behavior);
  const behaviorText = names.length ? names.join(' and ') : 'recorded behaviors unavailable';
  const combined = event.item.detectionIds.length > 1 ? 'Combined warning' : 'Warning';
  return `${combined}: ${behaviorText}`;
}

export function clampRange(start: number, width: number, domain: number): TimelineRange {
  const boundedWidth = Math.min(Math.max(1, width), domain);
  const boundedStart = Math.min(Math.max(0, start), Math.max(0, domain - boundedWidth));
  return { start: Math.round(boundedStart), end: Math.round(boundedStart + boundedWidth) };
}
