'use client';

import { useAuth, useSignIn } from '@clerk/nextjs';
import { isClerkAPIResponseError } from '@clerk/nextjs/errors';
import Link from 'next/link';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { EntryField, EntryHeading, HandoffScanner, PasswordField, PrimaryAction } from '../account-entry/pen-controls';
import { SocialAction, SocialChoices } from '../account-entry/social-action';
import type { SocialResult } from '../account-entry/social-return';
import { clerkAction, useEntryRequest } from '../account-entry/request';
import { RestrictedAccountMessage } from '../account-entry/restricted-account';
import { accountPath, signInPath, type EntryContext } from '../account-entry/return';
import { VerifyEmail } from '../account-entry/verify-email';
import { RecoverAccess } from './recover-access';

export type ClerkSignIn = ReturnType<typeof useSignIn>['signIn'];

type Props = {
  entry: EntryContext;
  recover: boolean;
  comparison?: string;
  registrationOpen: boolean;
  supportContact?: string;
  googleOrigin?: string;
  googleReturn?: SocialResult;
  appleOrigin?: string;
  appleReturn?: SocialResult;
};

export function DriverAccess({ entry, recover, comparison, ...props }: Props) {
  const { isLoaded, isSignedIn } = useAuth();
  const { signIn } = useSignIn();
  if (!isLoaded || !signIn) return <HandoffScanner><p role="status" className="entry-status">Loading secure account access…</p></HandoffScanner>;
  if (isSignedIn) return <div className="pen-entry-actions">
    <Link className="entry-action" href={comparison ?? accountPath(entry)}>Check account status</Link>
  </div>;
  return recover ? <RecoverAccess signIn={signIn} entry={entry} />
    : <PasswordSignIn signIn={signIn} entry={entry} comparison={comparison} {...props} />;
}

function PasswordSignIn({ signIn, entry, comparison, registrationOpen, supportContact, googleOrigin, googleReturn, appleOrigin, appleReturn }: Omit<Props, 'recover'>
  & { signIn: ClerkSignIn }) {
  const { pending, throttled, run } = useEntryRequest();
  const [socialPending, setSocialPending] = useState(false);
  const providerNeedsVerification = (googleOrigin && googleReturn === 'verify') || (appleOrigin && appleReturn === 'verify');
  const socialChallenge = providerNeedsVerification
    && (signIn.status === 'needs_second_factor' || signIn.status === 'needs_client_trust')
    ? signIn.supportedSecondFactors.find((factor) => factor.strategy === 'email_code')?.safeIdentifier
    : undefined;
  const restrictionCode = signIn.firstFactorVerification?.error?.code;
  const [email, setEmail] = useState('');
  const [challenge, setChallenge] = useState<string | null>(socialChallenge ?? null);
  const [feedback, setFeedback] = useState('');
  const [restricted, setRestricted] = useState((googleReturn === 'restricted' || appleReturn === 'restricted')
    && (restrictionCode === 'user_banned' || restrictionCode === 'user_locked'));
  const restrictionHeading = useRef<HTMLHeadingElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const focusAddress = useRef(false);
  const busy = Boolean(pending) || socialPending;

  useEffect(() => {
    if (restricted) restrictionHeading.current?.focus();
    else if (!challenge && focusAddress.current) {
      focusAddress.current = false;
      address.current?.focus();
    }
  }, [challenge, restricted]);

  async function finish(verified = false) {
    let navigating = false;
    await clerkAction(signIn.finalize({
      navigate: ({ session, decorateUrl }) => {
        if (!session || session.currentTask) return;
        navigating = true;
        window.location.assign(decorateUrl(comparison ?? accountPath(entry, verified)));
      },
    }));
    return navigating;
  }

  function showRestriction(code: string) {
    if (code !== 'user_banned' && code !== 'user_locked') return false;
    setEmail('');
    setChallenge(null);
    setRestricted(true);
    return true;
  }

  async function runChallenge<Result>(action: () => Promise<Result>, interrupted: Result) {
    try {
      return await action();
    } catch (error) {
      if (isClerkAPIResponseError(error) && showRestriction(error.errors[0]?.code ?? '')) {
        return interrupted;
      }
      throw error;
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || throttled || !password.current) return;
    const secret = password.current.value;
    password.current.value = '';
    setFeedback('');
    void run('Signing in…', async () => {
      await clerkAction(signIn.reset());
      await clerkAction(signIn.password({ emailAddress: email.trim(), password: secret }));
      if (signIn.status === 'needs_second_factor' || signIn.status === 'needs_client_trust') {
        const factor = signIn.supportedSecondFactors.find((value) => value.strategy === 'email_code');
        if (factor) {
          setChallenge(factor.safeIdentifier || email.trim());
          return;
        }
      }
      if (signIn.status === 'complete' && await finish()) return;
      setFeedback('We couldn’t complete sign-in. Try again or recover access.');
    }, (failure) => {
      if (showRestriction(failure)) return;
      setFeedback(failure === 'rate_limited' ? 'Too many attempts. Wait before trying again.'
        : 'Check your email and password, then try again.');
      password.current?.focus();
    });
  }

  if (restricted) return <>
    <div className="pen-entry-intro"><EntryHeading ref={restrictionHeading}>Account restricted</EntryHeading></div>
    <div className="pen-entry-guidance"><RestrictedAccountMessage supportContact={supportContact} /></div>
    <div className="pen-entry-actions pen-entry-footer">
      <button className="entry-action pen-entry-primary" onClick={() => {
        focusAddress.current = true;
        setRestricted(false);
      }}>Sign in</button>
    </div>
  </>;

  if (challenge) return <>
    <VerifyEmail address={challenge}
      send={() => runChallenge(() => clerkAction(signIn.mfa.sendEmailCode()), undefined)}
      verify={(code) => runChallenge(async () => {
        await clerkAction(signIn.mfa.verifyEmailCode({ code }));
        return signIn.status === 'complete' && await finish(true);
      }, false)}
      changeEmail={async () => {
        await clerkAction(signIn.reset());
        focusAddress.current = true;
        setChallenge(null);
      }} />
    <div className="pen-entry-footer"><p><Link href={signInPath(entry, true)}>Recover access</Link></p></div>
  </>;

  return <>
    <div className="pen-entry-intro">
      <EntryHeading>Sign in</EntryHeading>
      {entry && <p>Sign in to continue to your requested page.</p>}
    </div>
    <p className="entry-status" role="status">{pending}</p>
    <form method="post" onSubmit={submit}>
      <EntryField label="Email address" id="sign-in-address" type="email" autoComplete="username" ref={address} required
        readOnly={busy} value={email} onChange={(event) => setEmail(event.target.value)} />
      <PasswordField label="Password" id="sign-in-password" autoComplete="current-password" ref={password}
        readOnly={busy} required aria-invalid={feedback ? true : undefined}
        aria-describedby={feedback ? 'sign-in-error' : undefined}
        aside={<Link className="pen-entry-recovery-link" href={signInPath(entry, true)}>Recover access</Link>} />
      {feedback && <p id="sign-in-error" className="entry-error" role="alert">{feedback}</p>}
      <div className="entry-actions pen-entry-actions">
        <PrimaryAction type="submit" disabled={busy || throttled} pending={pending} busyLabel="Signing in…">
          Sign in
        </PrimaryAction>
      </div>
    </form>
    <SocialChoices offered={Boolean(googleOrigin || appleOrigin)}>
      <SocialAction provider="google" origin={googleOrigin} entry={entry} busy={busy} onPending={setSocialPending}
        result={googleReturn === 'verify' || googleReturn === 'restricted' ? 'failed' : googleReturn} />
      <SocialAction provider="apple" origin={appleOrigin} entry={entry} busy={busy} onPending={setSocialPending}
        result={appleReturn === 'verify' || appleReturn === 'restricted' ? 'failed' : appleReturn} />
      {appleOrigin && <p className="entry-hint">Already have a RAFIQ account? Sign in with your usual method, then connect Apple in Profile.</p>}
    </SocialChoices>
    {registrationOpen && <div className="pen-entry-footer"><p>New to RAFIQ? <Link href="/sign-up">Create account</Link></p></div>}
  </>;
}
