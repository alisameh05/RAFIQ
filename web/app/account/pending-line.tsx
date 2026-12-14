import { CompactArcLoader } from '../pen';

// One polite status line with the decorative compact arc, shared by the D23-D26 pending states.
export function PendingLine({ label, className = 'connections-pending' }: { label: string; className?: string }) {
  return <p className={className} role="status">
    <CompactArcLoader decorative />{label}
  </p>;
}
