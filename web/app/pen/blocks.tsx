import type { ComponentProps, ReactNode } from 'react';
import styles from './pen.module.css';

type Content = { children: ReactNode };

export function Badge({ children }: Content) {
  return <span className={styles.badge}>{children}</span>;
}

export function Banner({ children, warning = false }: Content & { warning?: boolean }) {
  return <div className={styles.banner} role={warning ? 'alert' : 'status'}>{children}</div>;
}

type Input = ComponentProps<'input'> & { label: string };

export function Field({ label, className = '', ...props }: Input) {
  return <label className={styles.field}>{label}
    <input className={`${styles.input} ${className}`} {...props} />
  </label>;
}

export function CodeInput(props: Input) {
  return <Field {...props} className={styles.code} type="text" inputMode="numeric"
    autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} />;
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
