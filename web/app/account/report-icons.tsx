// Decorative 16px line icons for D17–D18. Color comes from the surrounding --rafiq-* token.
const PATHS = {
  clock: <><circle cx="8" cy="8" r="6.25" /><path d="M8 4.5V8l2.25 1.5" /></>,
  check: <><circle cx="8" cy="8" r="6.25" /><path d="m5.5 8.25 1.75 1.75 3.25-3.5" /></>,
  pencil: <><path d="M10.25 3.25 12.75 5.75 6 12.5H3.5V10z" /><path d="M9 13.25h4" /></>,
  slash: <><circle cx="8" cy="8" r="6.25" /><path d="m3.75 12.25 8.5-8.5" /></>,
  alert: <><circle cx="8" cy="8" r="6.25" /><path d="M8 4.75v3.75M8 11.1v.15" /></>,
  minus: <><circle cx="8" cy="8" r="6.25" /><path d="M5.25 8h5.5" /></>,
  chevronDown: <path d="m4 6 4 4 4-4" />,
  arrowRight: <path d="M3 8h10M9 4l4 4-4 4" />,
  arrowLeft: <path d="M13 8H3M7 4 3 8l4 4" />,
  arrowDown: <path d="M8 3v10M4 9l4 4 4-4" />,
  retry: <><path d="M13 8a5 5 0 1 1-1.6-3.65" /><path d="M13 2.75v2.5h-2.5" /></>,
  download: <><path d="M8 2.75v7M5 7l3 3 3-3" /><path d="M3 11.5v1.75h10V11.5" /></>,
  fileText: <><path d="M9.5 2.25H4.25v11.5h7.5V4.5z" /><path d="M9.5 2.25V4.5h2.25M6 8h4M6 10.5h4" /></>,
  file: <><path d="M9.5 2.25H4.25v11.5h7.5V4.5z" /><path d="M9.5 2.25V4.5h2.25" /></>,
  offline: <><path d="M2.5 6.25a8 8 0 0 1 11 0M4.5 8.5a5 5 0 0 1 7 0M6.6 10.75a2 2 0 0 1 2.8 0" /><path d="m2.5 2.5 11 11" /></>,
  link: <><path d="M9 3h4v4M13 3 7.5 8.5" /><path d="M11.5 9.5v3.5H3V4.5h3.5" /></>,
  play: <path d="M5 3.5v9l7-4.5z" />,
  fileX: <><path d="M9.5 2.25H4.25v11.5h7.5V4.5z" /><path d="M9.5 2.25V4.5h2.25M6.5 8l3 3M9.5 8l-3 3" /></>,
} as const;

export type ReportIconName = keyof typeof PATHS;

export function ReportIcon({ name, size = 16 }: { name: ReportIconName; size?: number }) {
  return <svg className="report-icon" aria-hidden="true" focusable="false" width={size} height={size}
    viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round">{PATHS[name]}</svg>;
}
