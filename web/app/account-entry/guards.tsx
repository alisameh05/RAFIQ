import Link from 'next/link';
import type { ReactNode, Ref } from 'react';
import { Banner, BlurText, CompactArcLoader, RouteTransition, ShimmerButton, SpotlightCard } from '../pen';
import { privatePath } from './return';
import styles from './guard.module.css';

type Heading = { heading: Ref<HTMLHeadingElement> };

function GuardScreen({ children, title, heading, signOut, layout }: Heading & {
  children: ReactNode;
  title: string;
  signOut?: () => void;
  layout: 'document' | 'restriction' | 'unavailable';
}) {
  return <div className={`rafiq-theme ${styles.guard}`}>
    <RouteTransition routeKey={title}>
      <div className={styles[layout]}>
        <h1 tabIndex={-1} ref={heading}><BlurText>{title}</BlurText></h1>
        {children}
      </div>
    </RouteTransition>
    {/* Keep sign-out after the decision in keyboard order, even in the header. */}
    {signOut && <ShimmerButton className={styles.exit} onClick={signOut}>Sign out</ShimmerButton>}
  </div>;
}

export const sections = [
  ['stationary', 'Stationary setup'],
  ['supervised', 'Approved supervised use'],
  ['camera', 'Camera setup'],
  ['recording', 'Recording choice'],
] as const;

export type Conditions = { version: string } & Record<(typeof sections)[number][0], string>;

export function ControlledUse({ heading, conditions, updated, message, verified, accepted, saving, submit,
  select, accept, retry, signOut }: Heading & {
  conditions: Conditions | null;
  updated: boolean;
  message: string;
  verified: boolean;
  accepted: boolean;
  saving: boolean;
  submit: Ref<HTMLButtonElement>;
  select: (version: string | null) => void;
  accept: () => void;
  retry: () => void;
  signOut: () => void;
}) {
  return <GuardScreen layout="document" title="Controlled-use onboarding" heading={heading} signOut={signOut}>
    {conditions && <p className={styles.version}>Conditions version {conditions.version}</p>}
    {updated && conditions && !saving && !message
      ? <Banner>{verified && 'Email verified. '}The conditions have been updated. Review this version before continuing.</Banner>
      : <p role="status">{saving ? 'Saving acceptance…' : verified ? 'Email verified'
        : !conditions && !message ? 'Loading conditions…' : ''}</p>}
    {message && <Banner warning>{message}</Banner>}
    {conditions ? <form onSubmit={event => { event.preventDefault(); accept(); }}>
      {sections.map(([key, label]) => <SpotlightCard key={key}>
        <section><h2>{label}</h2><p>{conditions[key]}</p></section>
      </SpotlightCard>)}
      <div className={styles.decision}>
        <label>
          <input type="checkbox" checked={accepted} disabled={saving}
            onChange={event => select(event.target.checked ? conditions.version : null)} />
          I accept the current controlled-use conditions.
        </label>
        <ShimmerButton ref={submit} type="submit" aria-disabled={!accepted || saving}>
          {saving && <span aria-hidden><CompactArcLoader /></span>}
          Accept and continue
        </ShimmerButton>
      </div>
    </form> : message && <ShimmerButton onClick={retry}>Retry loading conditions</ShimmerButton>}
  </GuardScreen>;
}

export function SignOutStatus({ heading, retry }: Heading & { retry?: () => void }) {
  return <GuardScreen layout="document" heading={heading} title={retry ? 'Couldn’t sign out' : 'Signing out…'}>
    {retry ? <>
      <Banner warning>Your private workspace is locked. Retry to finish signing out.</Banner>
      <ShimmerButton onClick={retry}>Retry sign-out</ShimmerButton>
    </> : <CompactArcLoader label="Signing out" />}
  </GuardScreen>;
}

export function RestrictedAccount({ heading, supportContact, context, signIn }: Heading & {
  supportContact?: string;
  context: 'signIn' | 'monitoring' | 'records';
  signIn: () => void;
}) {
  return <GuardScreen layout="restriction" title="Account restricted" heading={heading}>
    <Banner warning>
      {context === 'monitoring' && <strong>Monitoring stopped. </strong>}
      <span>New sessions and hosted synchronization are blocked.</span>
    </Banner>
    <section>
      <h2>RAFIQ support</h2>
      {supportContact ? <a href={'mailto:' + supportContact}>{supportContact}</a>
        : <p>Contact RAFIQ support about your access.</p>}
    </section>
    {context !== 'signIn' && <SpotlightCard>
      <section>
        <h2>Local records</h2>
        <p>Queued recordings on this device remain encrypted and locked until your account is reinstated and you sign in again.</p>
        <p>Records still expire on schedule. Reconnect external clients with fresh consent.</p>
      </section>
    </SpotlightCard>}
    <div className={styles.decision}>
      <p>Sign in again after your access is restored.</p>
      <ShimmerButton onClick={signIn}>Sign in</ShimmerButton>
    </div>
  </GuardScreen>;
}

export function UnavailableLink({ heading, sessionReturn, resource, signOut }: Heading & {
  sessionReturn?: string;
  resource?: 'replay' | 'report';
  signOut: () => void;
}) {
  const title = resource ? 'This item is unavailable.' : 'Unavailable link';
  const [href, label] = sessionReturn ? [sessionReturn, 'Back to Sessions']
    : resource === 'replay' ? [privatePath('clips'), 'Back to Clips']
    : resource === 'report' ? [privatePath('reports'), 'Back to reports']
    : [privatePath('dashboard'), 'Return to Dashboard'];
  return <GuardScreen layout="unavailable" title={title} heading={heading} signOut={signOut}>
    <p>{resource ? 'Use the list to see which items are available to you.' : 'This item is unavailable.'}</p>
    <ShimmerButton href={href} prefetch={false}>{label}</ShimmerButton>
    {resource === 'report' && <Link href={privatePath('connections')} prefetch={false}>Open Connections</Link>}
  </GuardScreen>;
}
