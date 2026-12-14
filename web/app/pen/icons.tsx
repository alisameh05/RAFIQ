import styles from './pen.module.css';

// Outline glyphs for the icon slots named in RAFIQ.pen. They inherit currentColor and stay decorative:
// every control that uses one keeps its own visible text or accessible name.
const glyphs = {
  'arrow-left': <path d="M19 12H5m6-6-6 6 6 6" />,
  'arrow-right': <path d="M5 12h14m-6-6 6 6-6 6" />,
  'arrow-up': <path d="M12 19V5m-6 6 6-6 6 6" />,
  'arrow-up-right': <path d="M7 17 17 7M9 7h8v8" />,
  'corner-down-left': <path d="M20 5v6a3 3 0 0 1-3 3H5m4-4-4 4 4 4" />,
  'chevron-right': <path d="m9 6 6 6-6 6" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  'circle-check': <><circle cx="12" cy="12" r="9" /><path d="m8.5 12.2 2.4 2.4 4.6-4.8" /></>,
  circle: <circle cx="12" cy="12" r="8" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  alert: <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5.5m0 3.2v.1" /></>,
  minus: <><circle cx="12" cy="12" r="9" /><path d="M8 12h8" /></>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2" />,
  unlink: <path d="m18.5 13.5 1.2-1.2a4 4 0 0 0-5.7-5.7l-1.2 1.2M5.5 10.5l-1.2 1.2a4 4 0 0 0 5.7 5.7l1.2-1.2M8 2v3M2 8h3m11 14v-3m6-3h-3" />,
  'external-link': <path d="M14 4h6v6m0-6-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  'message-circle': <path d="M20 11.5a8 8 0 0 1-11.6 7.1L4 20l1.4-4.2A8 8 0 1 1 20 11.5Z" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5m0-9v.1" /></>,
  settings: <><path d="M4 7h9m4 0h3M4 17h3m4 0h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0" /></>,
  activity: <path d="M3 12h4l3-8 4 16 3-8h4" />,
  contact: <><rect x="4" y="3" width="16" height="18" rx="2" /><circle cx="12" cy="10" r="3" /><path d="M7.5 18a4.5 4.5 0 0 1 9 0" /></>,
  shield: <path d="M12 3 5 6v5c0 4.5 3 8.2 7 10 4-1.8 7-5.5 7-10V6l-7-3Z" />,
  'rotate-ccw': <path d="M4 4v6h6M4.5 15a8 8 0 1 0 1.8-8.3L4 10" />,
} as const;

export type PenIconName = keyof typeof glyphs;

export function PenIcon({ name, size = 16 }: { name: PenIconName; size?: number }) {
  return <svg aria-hidden="true" focusable="false" className={styles.icon} width={size} height={size}
    viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
    strokeLinejoin="round">{glyphs[name]}</svg>;
}
