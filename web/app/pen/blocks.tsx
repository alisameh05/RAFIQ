import type { ReactNode } from 'react';
import styles from './pen.module.css';

type Content = { children: ReactNode };

export function Badge({ children }: Content) {
  return <span className={styles.badge}>{children}</span>;
}

export function Banner({ children, warning = false }: Content & { warning?: boolean }) {
  return <div className={styles.banner} role={warning ? 'alert' : 'status'}>{children}</div>;
}

export function DataTable({ caption, columns, children }: Content & { caption: string; columns: string[] }) {
  return <div className={styles.scroll} role="region" aria-label={caption} tabIndex={0}>
    <table className={styles.table}>
      <caption>{caption}</caption>
      <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function Skeleton() {
  return <span aria-hidden className={styles.skeleton} />;
}
