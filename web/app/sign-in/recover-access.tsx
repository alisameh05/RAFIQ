'use client';

import { useClerk } from '@clerk/nextjs';
import { isClerkAPIResponseError, isClerkRuntimeError } from '@clerk/nextjs/errors';
import Link from 'next/link';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ArcLoader, EntryCode, EntryField, EntryHeading, PasswordField, PrimaryAction } from '../account-entry/pen-controls';
import { clerkAction, codeExpired, useEntryRequest, useResendDelay } from '../account-entry/request';
import { RouteTransition } from '../pen';
import { signInPath, type EntryContext } from '../account-entry/return';
import { verificationCodeLength } from '../account-entry/verification-code';
import type { ClerkSignIn } from './driver-access';

const genericReply = 'If that address can receive a reset code, check your inbox and spam folder.';
const incorrectCode = 'That code is incorrect or unavailable. Check the email or request another code.';
const membershipErrors = new Set(['form_identifier_not_found', 'form_identifier_not_verified', 'strategy_for_user_invalid']);

const plausibleEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 'restart' and 'unknown' are the Pen "Start recovery again" and "Reset status unknown" frames.
type Step = 'email' | 'code' | 'password' | 'complete' | 'restart' | 'unknown';
const outcomes = new Set<Step>(['complete', 'restart', 'unknown']);

export function RecoverAccess({ signIn, entry }: { signIn: ClerkSignIn; entry: EntryContext }) {
  const clerk = useClerk();
  const { run, pending, throttled } = useEntryRequest();
  const resend = useResendDelay();
  const [step, setStep] = useState<Step>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [expired, setExpired] = useState(false);
  const [notice, setNotice] = useState('');
  const [feedback, setFeedback] = useState('');
  const delivery = useRef(false);
  const [lastRequested, setLastRequested] = useState('');
  const nextFocus = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const resendButton = useRef<HTMLButtonElement>(null);
  const busy = Boolean(pending);
  const waitingToResend = resend.waiting && lastRequested === email.trim().toLowerCase();

  useEffect(() => {
    if (!busy && nextFocus.current) {
      nextFocus.current = false;
      if (outcomes.has(step)) heading.current?.focus();
      else input.current?.focus();
    }
  }, [step, busy, notice]);

  function fail(failure: string, fallback: string, waitSeconds?: number) {
    setFeedback(failure === 'rate_limited'
      ? 'Too many attempts. Try again in ' + (waitSeconds ?? 30) + ' seconds.' : fallback);
  }

  function correct(message: string) {
    setFeedback(message);
    input.current?.focus();
  }

  function requestCode() {
    if (busy || throttled || waitingToResend) return;
    setFeedback('');
    if (step === 'email') {
      const address = email.trim();
      if (!address) return correct('Enter your email address.');
      if (!plausibleEmail.test(address)) return correct('Enter a valid email address, such as name@example.com.');
    }
    const resending = step === 'code';
    void run(resending ? 'Requesting a new code…' : 'Requesting code…', async () => {
      delivery.current = false;
      try {
        await clerkAction(signIn.reset());
        await clerkAction(signIn.create({ identifier: email.trim() }));
        await clerkAction(signIn.resetPasswordEmailCode.sendCode());
        delivery.current = true;
      } catch (error) {
        const unknownIdentity = isClerkAPIResponseError(error) && membershipErrors.has(error.errors[0]?.code);
        const unavailableFactor = isClerkRuntimeError(error) && error.code === 'factor_not_found';
        if (!unknownIdentity && !unavailableFactor) throw error;
      }
      resend.start();
      setLastRequested(email.trim().toLowerCase());
      setCode('');
      setExpired(false);
      // Both replies stay generic, so neither reveals whether the address has an account.
      setNotice(resending ? 'Request received. Check your inbox for the latest code.' : genericReply);
      nextFocus.current = true;
      setStep('code');
    }, (failure, wait) => fail(failure, 'We couldn’t request a code. Try again.', wait));
  }

  function checkCode() {
    setFeedback('');
    if (code.length !== verificationCodeLength) return correct('Enter the full reset code.');
    void run('Checking code…', async () => {
      if (!delivery.current) {
        setFeedback(incorrectCode);
        input.current?.focus();
        return;
      }
      await clerkAction(signIn.resetPasswordEmailCode.verifyCode({ code }));
      if (signIn.status !== 'needs_new_password') {
        setFeedback(incorrectCode);
        return;
      }
      setCode('');
      setNotice('Code accepted.');
      nextFocus.current = true;
      setStep('password');
    }, (failure, wait) => {
      if (codeExpired(failure)) {
        setCode('');
        setExpired(true);
        setFeedback('This code has expired. Request a new one.');
        resendButton.current?.focus();
      } else {
        fail(failure, !failure && !navigator.onLine ? 'We couldn’t check that code. Reconnect and try again.' : incorrectCode, wait);
        input.current?.focus();
      }
    });
  }

  function savePassword() {
    if (!input.current) return;
    const password = input.current.value;
    setFeedback('');
    if (!password) return correct('Enter a new password.');
    input.current.value = '';
    void run('Resetting password…', async () => {
      await clerkAction(signIn.resetPasswordEmailCode.submitPassword({ password, signOutOfOtherSessions: true }));
      if (signIn.status !== 'complete' && signIn.status !== 'needs_second_factor' && signIn.status !== 'needs_client_trust') {
        nextFocus.current = true;
        setNotice('');
        setStep('unknown');
        return;
      }
      // P05 returns to a fresh P04 sign-in, so remove the session Clerk created for the reset.
      // Removing only that session avoids signOut(), whose auth refresh would reset this view.
      const sessionId = signIn.createdSessionId;
      if (sessionId) await clerk.client?.sessions.find((session) => session.id === sessionId)?.remove();
      nextFocus.current = true;
      setNotice('Password reset.');
      setStep('complete');
    }, (failure, wait) => {
      if (codeExpired(failure)) {
        delivery.current = false;
        nextFocus.current = true;
        setNotice('');
        setStep('restart');
      } else if (!failure) {
        // The request may have reached Clerk before the connection failed, so the outcome is unknown.
        nextFocus.current = true;
        setNotice('');
        setStep('unknown');
      } else {
        fail(failure, failure === 'form_password_pwned' ? 'Choose a password that hasn’t appeared in a data breach.'
          : failure.startsWith('form_password_') ? 'Choose a different password that meets the requirements.'
            : 'We couldn’t reset your password. Enter a new password and try again.', wait);
        input.current?.focus();
      }
    });
  }

  function restart(clear = false) {
    delivery.current = false;
    setCode('');
    setExpired(false);
    if (clear) setEmail('');
    setNotice('');
    setFeedback('');
    nextFocus.current = true;
    setStep('email');
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || throttled) return;
    if (step === 'email') requestCode();
    if (step === 'code' && !expired) checkCode();
    if (step === 'password') savePassword();
  }

  const label: Record<Step, string> = {
    email: 'Recover access', code: 'Check your email', password: 'Choose a new password', complete: 'Password reset',
    restart: 'Start recovery again', unknown: 'Reset status unknown',
  };
  const describedBy = 'recovery-help' + (feedback ? ' recovery-error' : '');
  // The new-password hint is linked by the field itself, so only the correction is added here.
  const passwordDescribedBy = feedback ? 'recovery-error' : undefined;
  const error = feedback && <p role="alert" className="entry-error" id="recovery-error">{feedback}</p>;

  return <>
    <div className="pen-entry-intro"><EntryHeading ref={heading}>{label[step]}</EntryHeading></div>
    <p className="entry-status" role="status">{pending || notice}</p>
    <RouteTransition routeKey={step}>
      {step === 'complete' ? <>
        <p>Your new password is ready to use.</p>
        <div className="pen-entry-actions pen-entry-footer">
          <Link className="entry-action pen-entry-primary" href={signInPath(entry)}>Sign in</Link>
        </div>
      </> : step === 'restart' || step === 'unknown' ? <>
        <p>{step === 'restart' ? 'This recovery link can’t be used. Request a new reset code to continue.'
          : 'We couldn’t confirm the reset. Try signing in with your new password.'}</p>
        <div className="pen-entry-actions pen-entry-footer">
          {step === 'unknown' && <Link className="entry-action pen-entry-primary" href={signInPath(entry)}>Back to sign in</Link>}
          <button className={step === 'restart' ? 'entry-action pen-entry-primary' : 'entry-link'} type="button"
            onClick={() => restart()}>Start again</button>
        </div>
      </> : <form method="post" noValidate onSubmit={submit}>
        {step === 'email' && <>
          <p id="recovery-help">Enter the email address you use to sign in to RAFIQ.</p>
          <EntryField label="Email address" id="recovery-address" type="email" autoComplete="email" ref={input} value={email}
            readOnly={busy} onChange={(event) => setEmail(event.target.value)} required aria-describedby={describedBy}
            aria-invalid={Boolean(feedback) || undefined} />
        </>}
        {step === 'code' && <>
          <div className="pen-entry-address">
            <p id="recovery-help">Enter the six-digit reset code for <strong>{email}</strong>.</p>
            <button className="entry-link" type="button" disabled={busy} onClick={() => restart(true)}>Use a different email</button>
          </div>
          <EntryCode length={verificationCodeLength} label="Reset code" id="recovery-code" ref={input} value={code} readOnly={busy || expired}
            onValueChange={setCode} aria-invalid={Boolean(feedback)} aria-describedby={describedBy} />
        </>}
        {step === 'password' && <PasswordField label="New password" id="recovery-password" autoComplete="new-password"
          ref={input} readOnly={busy} required aria-invalid={Boolean(feedback)} aria-describedby={passwordDescribedBy}
          hint="Use at least 15 characters, and a password you don’t use anywhere else." />}
        {error}
        {(step === 'email' || step === 'code') && waitingToResend && <p className="entry-hint">Wait before requesting another code.</p>}
        <div className="entry-actions pen-entry-actions">
          {step === 'email' && <PrimaryAction type="submit" disabled={busy || throttled || waitingToResend}
            pending={pending} busyLabel="Requesting code…">Request reset code</PrimaryAction>}
          {step === 'code' && <>
            {!expired && <PrimaryAction type="submit" disabled={busy || throttled}
              pending={pending} busyLabel="Checking code…">Verify code</PrimaryAction>}
            <p className="entry-hint">Can’t find the email? Check your spam or junk folder.</p>
            <button className={expired ? 'entry-action pen-entry-primary' : 'entry-link'} type="button" ref={resendButton}
              onClick={requestCode} aria-disabled={busy || throttled || waitingToResend}>
              <ArcLoader active={pending === 'Requesting a new code…'} />Resend code
            </button>
          </>}
          {step === 'password' && <>
            <PrimaryAction type="submit" disabled={busy || throttled}
              pending={pending} busyLabel="Resetting password…">Reset password</PrimaryAction>
            <button className="entry-link" type="button" disabled={busy} onClick={() => restart()}>Restart recovery</button>
          </>}
          <Link className="entry-link" href={signInPath(entry)}>Back to sign in</Link>
        </div>
      </form>}
    </RouteTransition>
  </>;
}
