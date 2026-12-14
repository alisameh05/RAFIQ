import type { ReactNode, RefObject } from 'react';
import { CompactArcLoader, FaceScannerLoader, PenIcon } from '../pen';
import type { OutcomeRow } from './clip-outcome';
import './session-outcome.css';

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

function timeZoneLabel(date: Date) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const city = zone.split('/').at(-1)!.replaceAll('_', ' ');
  const offset = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(date).find((part) => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC');
  return city === offset ? city : `${city} (${offset === 'UTC' ? 'UTC+00:00' : offset})`;
}

export function clockTime(value: number) {
  return clock.format(new Date(value));
}

/** `25 November 2026 · Started 08:40 · Ended 09:02 · Cairo (UTC+02:00)`, using confirmed times only. */
export function sessionIdentity(startedAt: string, endedAt: string | null) {
  const start = new Date(startedAt);
  if (Number.isNaN(start.getTime())) return 'Session time unavailable';
  const end = endedAt ? new Date(endedAt) : null;
  const ended = end && !Number.isNaN(end.getTime())
    ? ['Ended ' + (day.format(end) === day.format(start) ? '' : day.format(end) + ', ') + clock.format(end)] : [];
  return [day.format(start), 'Started ' + clock.format(start), ...ended, timeZoneLabel(start)].join(' · ');
}

/** D05 heading block. The scanner runs only while RAFIQ is syncing or processing. */
export function OutcomeHeader({ title, headingRef, cameraOff, identity, working, children }: {
  title: string;
  headingRef: RefObject<HTMLHeadingElement | null>;
  cameraOff?: boolean;
  identity?: string;
  /** Names the work in flight. Empty when nothing is running. */
  working?: string;
  children?: ReactNode;
}) {
  return <header className="outcome-header">
    <div className="outcome-identity">
      <h1 id="driver-content" ref={headingRef} tabIndex={-1}>{title}</h1>
      {cameraOff && <p className="outcome-camera"><PenIcon name="video-off" size={20} />Camera off
        <span className="sr-only">Stopped before finalization.</span></p>}
      {identity && <p>{identity}</p>}
      {children}
    </div>
    {working && <div className="outcome-scanner"><FaceScannerLoader label={working} /></div>}
  </header>;
}

export function OutcomePanel({ children }: { children: ReactNode }) {
  return <section aria-label="Session status"><ul className="outcome-panel">{children}</ul></section>;
}

/** One read-only row from the Pen status component: heading, state icon, reason and an eligible action. */
export function OutcomeStatus({ heading, headingRef, optional, row, action }: {
  heading: string;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  optional?: boolean;
  row: OutcomeRow;
  action?: ReactNode;
}) {
  return <li className="outcome-row" data-tone={row.tone ?? 'neutral'} data-busy={row.busy || undefined}>
    <div className="outcome-label"><h2 ref={headingRef} tabIndex={headingRef && -1}>{heading}</h2>{optional && <span>Optional</span>}</div>
    <div className="outcome-state">
      <span className="outcome-icon" aria-hidden="true">{row.busy ? <CompactArcLoader decorative /> : <PenIcon name={row.icon} size={20} />}</span>
      <div>
        <p className="outcome-title">{row.title}{!row.title.endsWith('…') && <span className="sr-only">.</span>}</p>
        {row.reason && <p>{row.reason}</p>}
      </div>
      {action}
    </div>
  </li>;
}
