import { ClerkProvider } from '@clerk/nextjs';
import Link from 'next/link';
import Image from 'next/image';
import type { ReactNode } from 'react';
import { RafiqLogo, SpotlightCard } from '../pen';
import './entry.css';
import './pen-entry.css';

type EntryFlow = 'sign-up' | 'sign-in' | 'recover' | 'callback';

/** P02–P05 use the Pen split layout; the private account area keeps the plain entry shell. */
export function EntryShell({ children, artwork = false, flow }: { children: ReactNode; artwork?: boolean; flow?: EntryFlow }) {
  if (artwork) return <PenEntryShell flow={flow}>{children}</PenEntryShell>;
  return (
    <div className="entry">
      <header className="entry-header">
        <Link className="entry-wordmark" href="/" aria-label="RAFIQ home">RAFIQ<RafiqLogo /></Link>
      </header>
      <main className="entry-main">
        <div className="entry-content">{children}</div>
      </main>
    </div>
  );
}

function PenEntryShell({ children, flow }: { children: ReactNode; flow?: EntryFlow }) {
  return (
    <div className="pen-entry rafiq-theme" data-flow={flow}>
      <header className="pen-entry-header">
        <Link className="pen-entry-home" href="/" aria-label="RAFIQ home">
          <span className="pen-entry-wordmark"><RafiqLogo variant="animated" /></span>
          <span className="pen-entry-wheel"><RafiqLogo variant="wheel" /></span>
        </Link>
      </header>
      <div className="pen-entry-artwork" aria-hidden="true">
        <Image src="/account-entry/signup-lens.webp" width={880} height={941} alt="" preload
          sizes="(min-width: 1440px) 53vw, (min-width: 801px) 40vw, 1px" />
      </div>
      <main className="pen-entry-main">
        <SpotlightCard className="pen-entry-panel">{children}</SpotlightCard>
      </main>
    </div>
  );
}

export function EntryIdentity({ children, redirectOrigin }: { children: ReactNode; redirectOrigin?: string }) {
  const publishableKey = process.env['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'] || undefined;
  return <ClerkProvider publishableKey={publishableKey} signInUrl="/sign-in" signInFallbackRedirectUrl="/account"
    allowedRedirectOrigins={redirectOrigin ? [redirectOrigin] : undefined}>{children}</ClerkProvider>;
}
