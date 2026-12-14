'use client';

import { useState, type ComponentProps, type ReactNode, type Ref } from 'react';
import { BlurText, CodeInput, CompactArcLoader, FaceScannerLoader, Field, ShimmerButton } from '../pen';
import type { FieldProps } from '../pen/fields';
import type { SocialProvider } from './social-return';

/** Step heading: focusable for restoration, with a BlurText reveal that restarts when the copy changes. */
export function EntryHeading({ children, ref }: { children: string; ref?: Ref<HTMLHeadingElement> }) {
  return <h1 ref={ref} tabIndex={-1}><BlurText key={children}>{children}</BlurText></h1>;
}

/** The arc is decorative inside a control; the page status line announces the same work. */
export function ArcLoader({ active }: { active: boolean }) {
  return active ? <span className="pen-entry-loader" aria-hidden="true"><CompactArcLoader /></span> : null;
}

type PrimaryProps = ComponentProps<'button'> & {
  /** The page's current pending status, such as "Signing in…". */
  pending?: string;
  /** The pending status this action owns; while it is current the button shows it with the arc. */
  busyLabel: string;
};

/** Solid --rafiq-primary action; while its own work runs it shows the compact cyan arc and the Pen busy label. */
export function PrimaryAction({ pending, busyLabel, children, className = '', ...props }: PrimaryProps) {
  const busy = pending === busyLabel;
  return <ShimmerButton {...props} className={`entry-action pen-entry-primary ${className}`.trim()}>
    <ArcLoader active={busy} />
    {busy ? busyLabel : children}
  </ShimmerButton>;
}

export function EntryField({ fieldClassName = '', ...props }: FieldProps) {
  return <Field {...props} fieldClassName={`pen-entry-field ${fieldClassName}`.trim()} />;
}

export function PasswordField(props: Omit<FieldProps, 'type' | 'adornment'>) {
  const [revealed, setRevealed] = useState(false);
  return <EntryField {...props} type={revealed ? 'text' : 'password'} adornment={
    <button type="button" className="pen-entry-reveal" aria-label="Show password" aria-pressed={revealed}
      onClick={() => setRevealed(!revealed)}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
        strokeLinejoin="round" aria-hidden="true">
        <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
        <circle cx="12" cy="12" r="3" />
        {revealed && <path d="M4 4l16 16" />}
      </svg>
    </button>
  } />;
}

export function EntryCode(props: Omit<ComponentProps<typeof CodeInput>, 'fieldClassName'>) {
  return <CodeInput {...props} fieldClassName="pen-entry-field pen-entry-code" />;
}

/** Full-panel callback or verification handoff: Face Scanner plus the announced copy beside it. */
export function HandoffScanner({ children }: { children?: ReactNode }) {
  return <div className="pen-entry-scanner">
    <span aria-hidden="true"><FaceScannerLoader /></span>
    {children}
  </div>;
}

export function ProviderMark({ provider }: { provider: SocialProvider }) {
  if (provider === 'apple') return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M16.37 12.7c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.78-3.32-1.8-1.41-.14-2.76.83-3.47.83-.72 0-1.82-.81-3-.79-1.54.02-2.96.9-3.76 2.28-1.6 2.78-.41 6.9 1.15 9.16.76 1.1 1.67 2.34 2.86 2.3 1.15-.05 1.58-.74 2.97-.74 1.38 0 1.77.74 2.98.72 1.23-.02 2.01-1.12 2.76-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.4-.92-2.42-3.66ZM14.1 5.94c.63-.77 1.06-1.83.94-2.9-.91.04-2.01.61-2.66 1.37-.58.67-1.09 1.76-.96 2.8 1.02.08 2.06-.52 2.68-1.27Z" />
    </svg>
  );
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path fill="var(--rafiq-provider-blue)" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1Z" />
      <path fill="var(--rafiq-provider-green)" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z" />
      <path fill="var(--rafiq-provider-yellow)" d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.77.43 3.45 1.18 4.94l3.66-2.84Z" />
      <path fill="var(--rafiq-provider-red)" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15A10.56 10.56 0 0 0 12 1 11 11 0 0 0 2.18 7.06l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38Z" />
    </svg>
  );
}
