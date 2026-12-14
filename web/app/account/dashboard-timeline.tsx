import Link from 'next/link';
import { useEffect, useEffectEvent, useState } from 'react';
import { BorderBeamCard, CompactArcLoader } from '../pen';
import { createIndexedDbPrivateStore, privateStoreCallbacks, type SessionEvidenceRead } from './private-store';
import { sessionHref, type GateRequest, type SessionRecord } from './session-contract';
import { readRecordedEmergencies, type RecordedEmergency } from './session-emergency-review';
import {
  behaviorLabels, clampRange, elapsedExact, eventKey, eventLabel, eventNames, eventTime, timelineEvents,
  type TimelineEvent,
} from './session-timeline';
import type { Detection, LocalItem, ObservationInterval } from './local-records';

type Props = { accountId: string; session: SessionRecord; request: GateRequest };

function clock(ms: number) {
  const [hours, minutes, seconds] = elapsedExact(ms).replace(/\.000$/, '').split(':');
  return (hours === '0' ? '' : hours + ':') + minutes + ':' + seconds;
}

function eventDescription(event: TimelineEvent, items: LocalItem[]) {
  if (event.kind !== 'incident') return eventLabel(event, items);
  const names = new Set(items.filter((item): item is Detection =>
    item.kind === 'detection' && event.item.detectionIds.includes(item.itemId))
    .map(detection => behaviorLabels[detection.behavior] ?? detection.behavior));
  return [...names].join(' and ') || 'Recorded incident';
}

async function emergencyHistory({ session, accountId, request }: Props, domain: number, signal: AbortSignal) {
  // D07 authorizes emergency history separately from published analytics.
  const params = new URLSearchParams({ sessionId: session.sessionId, destination: 'summary' });
  const context = await request('/account/session-context?' + params, signal);
  if (context.accountId !== accountId || context.sessionId !== session.sessionId
    || context.destination !== 'summary' || context.syntheticDispatch !== true && context.emergencyDispatch !== true) return [];
  const value = await request('/sessions/' + encodeURIComponent(session.sessionId) + '/emergency/sequences', signal);
  return readRecordedEmergencies(value.items, session.startedAt, domain);
}

export function DashboardTimeline({ session, accountId, request }: Props) {
  const { sessionId, startedAt, endedAt } = session;
  const domain = endedAt ? Math.max(1, Date.parse(endedAt) - Date.parse(startedAt)) : 1;
  const [range, setRange] = useState(() => {
    const saved = window.history.state?.timeline;
    return saved?.sessionId === sessionId && Number.isFinite(saved.start) && Number.isFinite(saved.end)
      ? clampRange(saved.start, saved.end - saved.start, domain) : { start: 0, end: domain };
  });
  const [evidence, setEvidence] = useState<SessionEvidenceRead>();
  const [emergencies, setEmergencies] = useState<RecordedEmergency[] | null>();
  const read = useEffectEvent(request);
  const loadEmergencies = useEffectEvent((signal: AbortSignal) => emergencyHistory({ session, accountId, request }, domain, signal));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const store = createIndexedDbPrivateStore(privateStoreCallbacks(read, sessionId, signal));
    void store.readSessionEvidence(accountId, sessionId).then(result => {
      if (!signal.aborted) setEvidence(result);
    }, () => {
      if (!signal.aborted) setEvidence({ items: [], reason: 'storage-unavailable', unavailableRecords: 0, state: 'unavailable' });
    });
    void loadEmergencies(signal).then(result => {
      if (!signal.aborted) setEmergencies(result);
    }, () => {
      if (!signal.aborted) setEmergencies(null);
    });
    return () => controller.abort();
  }, [accountId, sessionId]);

  function remember(event: TimelineEvent) {
    const timeline = { sessionId, ...range, focus: eventKey(event), scroll: window.scrollY };
    window.history.replaceState({ ...window.history.state, timeline }, '');
  }

  useEffect(() => {
    const saved = window.history.state?.timeline;
    if (!evidence || emergencies === undefined || saved?.sessionId !== sessionId || !saved.focus) return;
    const target = document.getElementById('event-' + saved.focus);
    if (target) {
      target.focus({ preventScroll: true });
      window.scrollTo(0, saved.scroll);
    }
    window.history.replaceState({ ...window.history.state, timeline: { ...saved, focus: null } }, '');
  }, [sessionId, evidence, emergencies]);

  const width = range.end - range.start;
  const zoom = (factor: number) => {
    const next = Math.max(1, width * factor);
    setRange(clampRange(range.start + (width - next) / 2, next, domain));
  };
  const move = (direction: number) => setRange(clampRange(range.start + direction * width / 2, width, domain));
  const x = (ms: number) => (ms - range.start) / width * 100;
  const items = evidence?.items ?? [];
  const observations = items.filter((item): item is ObservationInterval => item.kind === 'observationInterval');
  const detections = items.filter((item): item is Detection => item.kind === 'detection');
  const events = timelineEvents(items, emergencies ?? []);
  const visible = events.filter(event => eventTime(event) >= range.start && eventTime(event) <= range.end);
  const groups: TimelineEvent[][] = [];
  for (const event of visible) {
    const previous = groups.at(-1);
    if (previous && x(eventTime(event)) - x(eventTime(previous[0])) < 3) previous.push(event);
    else groups.push([event]);
  }
  const detail = (event: TimelineEvent) => sessionHref('detail', sessionId) + '&' + event.kind + '=' + encodeURIComponent(event.item.itemId);
  const lanes = [
    { name: 'Observation', intervals: observations },
    ...[...new Set(detections.map(item => item.behavior))].map(code => ({
      name: behaviorLabels[code] ?? code, intervals: detections.filter(item => item.behavior === code),
    })),
  ];

  return <>
    <section className="dashboard-chart" aria-labelledby="review-timeline">
      <BorderBeamCard>
        <header>
          <h2 id="review-timeline">Session timeline</h2>
          <button type="button" disabled={width <= 1} onClick={() => zoom(.5)}>Zoom in</button>
          <button type="button" disabled={width >= domain} onClick={() => zoom(2)}>Zoom out</button>
          <button type="button" disabled={width >= domain} onClick={() => setRange({ start: 0, end: domain })}>Reset zoom</button>
        </header>
        <p className="dashboard-axis">Elapsed time since session start
          <output>{clock(range.start)}–{clock(range.end)}</output>
        </p>
        {!evidence && <CompactArcLoader label="Loading timeline" />}
        {evidence?.state === 'unavailable' && <p>Session intervals are unavailable on this device.</p>}
        {evidence?.state === 'partial' && <p>Some session records could not be read.</p>}
        {emergencies === null && <p>Emergency history is unavailable.</p>}
        <div className="dashboard-plot">
          <div className="dashboard-lane"><span /><div className="dashboard-ticks">
            {(width < 4000 ? [0, 1] : [0, .25, .5, .75, 1]).map(part => <time key={part}>{clock(range.start + width * part)}</time>)}
          </div></div>
          {lanes.map(lane => <div key={lane.name} className="dashboard-lane">
            <span>{lane.name}</span>
            <svg aria-label={lane.name + ' intervals'} role="img">
              <path d="M0 16h1" />
              <line x2="100%" y1="16" y2="16" stroke="var(--rafiq-border)" />
              {lane.intervals.map(item => {
                const start = Math.max(0, x(item.startMs));
                const end = Math.min(100, x(item.endMs));
                if (end <= start) return null;
                const status = item.kind === 'observationInterval' ? item.status : undefined;
                return <rect key={item.itemId} x={start + '%'} width={(end - start) + '%'} y="11" height="10" rx="2"
                  data-state={status}><title>{status ?? lane.name} · {elapsedExact(item.startMs)}–{elapsedExact(item.endMs)}</title></rect>;
              })}
            </svg>
          </div>)}
          <div className="dashboard-lane">
            <span>Events</span>
            <svg aria-label="Recorded event markers">
              <line x2="100%" y1="16" y2="16" stroke="var(--rafiq-border)" />
              {groups.map(([event, ...nearby]) => nearby.length ? <a key={eventKey(event)}
                href={'#event-' + eventKey(event)} aria-label={`${nearby.length + 1} nearby events. Go to event list`}>
                <circle cx={x(eventTime(event)) + '%'} cy="16" r="10" />
                <text x={x(eventTime(event)) + '%'} y="20" textAnchor="middle" fill="var(--rafiq-canvas)">{nearby.length + 1}</text>
              </a> : <a key={eventKey(event)} href={detail(event)} data-kind={event.kind} onClick={() => remember(event)}
                aria-label={eventNames[event.kind] + ' at ' + elapsedExact(eventTime(event))}>
                <circle cx={x(eventTime(event)) + '%'} cy="16" r="7" />
              </a>)}
            </svg>
          </div>
        </div>
        <div className="dashboard-direction">
          <button type="button" disabled={range.start === 0} onClick={() => move(-1)}>Earlier</button>
          <button type="button" disabled={range.end === domain} onClick={() => move(1)}>Later</button>
          <small>Zoom changes the timeline only.</small>
        </div>
        {lanes.some(lane => lane.intervals.length) && <details>
          <summary>Exact timeline intervals</summary>
          <ul>{lanes.flatMap(lane => lane.intervals.map(item => <li key={item.itemId}>
            {item.kind === 'detection' ? lane.name : { usable: 'Usable', observationLoss: 'Observation lost', deliberatePause: 'Paused' }[item.status]}
            {' · '}{elapsedExact(item.startMs)}–{elapsedExact(item.endMs)}
          </li>))}</ul>
        </details>}
      </BorderBeamCard>
    </section>
    <section className="dashboard-events" aria-labelledby="review-events">
      <header><h2 id="review-events">Session events</h2>
        {evidence && emergencies !== undefined && <span>{events.length} available {events.length === 1 ? 'event' : 'events'}</span>}
      </header>
      <ol>{events.map(event => <li key={eventKey(event)}>
        <Link id={'event-' + eventKey(event)} href={detail(event)} prefetch={false} onClick={() => remember(event)}>
          <time title={elapsedExact(eventTime(event))}>{clock(eventTime(event))}</time>
          <span data-kind={event.kind}>{eventNames[event.kind]}</span>
          <strong>{eventDescription(event, items)}</strong>
          <small>{event.kind === 'incident' ? (event.item.endMs - event.item.startMs) / 1000 + ' s' : elapsedExact(eventTime(event))}</small>
          <span aria-hidden="true">→</span>
        </Link>
      </li>)}</ol>
    </section>
  </>;
}
