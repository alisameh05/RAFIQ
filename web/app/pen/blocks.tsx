import type { ReactNode } from 'react';
import styles from './pen.module.css';

type Content = { children: ReactNode; className?: string };
type BadgeTone = 'lime' | 'neutral' | 'info' | 'warning';
type BannerTone = 'info' | 'warning' | 'neutral';

export function Badge({ children, className = '', tone = 'lime' }: Content & { tone?: BadgeTone }) {
  return <span className={`${styles.badge} ${className}`.trim()} data-tone={tone}>{children}</span>;
}

export function Banner({
  children, warning = false, tone, role, className = '', id,
}: Content & {
  warning?: boolean;
  tone?: BannerTone;
  role?: 'status' | 'alert' | 'note' | 'region';
  id?: string;
}) {
  const resolvedTone = tone ?? (warning ? 'warning' : 'info');
  const resolvedRole = role ?? (warning ? 'alert' : 'status');
  return <div id={id} className={`${styles.banner} ${className}`.trim()} data-tone={resolvedTone} role={resolvedRole}>
    {children}
  </div>;
}

export function DataTable({
  caption, regionLabel = caption, columns, children, className = '',
}: Content & { caption: string; regionLabel?: string; columns: string[] }) {
  return <div className={`${styles.scroll} ${className}`.trim()} role="region" aria-label={regionLabel} tabIndex={0}>
    <table className={styles.table}>
      <caption>{caption}</caption>
      <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <span aria-hidden className={`${styles.skeleton} ${className}`.trim()} />;
}
