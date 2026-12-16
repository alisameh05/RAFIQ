'use client';

import { useAuth, useSignUp } from '@clerk/nextjs';
import { isClerkAPIResponseError } from '@clerk/nextjs/errors';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { ActiveSessionNotice, sessionActive } from '../account-entry/active-session';
import { ArcLoader, EntryCode, EntryField, EntryHeading, HandoffScanner, PasswordField, PrimaryAction } from '../account-entry/pen-controls';
import { SocialAction, SocialChoices } from '../account-entry/social-action';

type ClerkSignup = ReturnType<typeof useSignUp>['signUp'];
type ProviderError = NonNullable<Awaited<ReturnType<ClerkSignup['password']>>['error']>;
type Field = 'email' | 'password' | 'code' | 'form';
type Feedback = { field: Field; message: ReactNode };
type Focus = 'heading' | 'email' | 'password' | 'code' | 'change' | 'resend';
const resendDelay = 30;

type SocialOrigins = { googleOrigin?: string; appleOrigin?: string };

export function Signup(origins: SocialOrigins) {
  const { isLoaded, isSignedIn } = useAuth();
  const { signUp } = useSignUp();
  if (!isLoaded) return <>
    <div className="pen-entry-intro"><EntryHeading>Create an account</EntryHeading></div>
    <HandoffScanner><p role="status" className="entry-status">Loading secure signup…</p></HandoffScanner>
  </>;
  if (isSignedIn) return <>
    <div className="pen-entry-intro"><EntryHeading>Continue to RAFIQ</EntryHeading></div>
    <Link className="entry-action" href="/account">Check account status</Link>
  </>;
  return <SignupForm signUp={signUp} {...origins} />;
}

function SignupForm({ signUp, googleOrigin, appleOrigin }: SocialOrigins & { signUp: ClerkSignup }) {
  const router = useRouter();
  const [address, setAddress] = useState(signUp.hasPassword && signUp.status !== 'complete' ? signUp.emailAddress : null);
  const [email, setEmail] = useState('');
  const [editEmail, setEditEmail] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [needsCode, setNeedsCode] = useState(() => !signUp.verifications.emailAddress.strategy);
  const [expired, setExpired] = useState(() => signUp.verifications.emailAddress.status === 'expired');
  const [complete, setComplete] = useState(() => signUp.status === 'complete');
  const [handoff, setHandoff] = useState(false);
  const [pending, setPending] = useState('');
  const [socialPending, setSocialPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [focus, setFocus] = useState<{ target: Focus } | null>(null);
  const [cooldown, setCooldown] = useState<{ until: number; scope: 'resend' | 'send' | 'verify' } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const changeButton = useRef<HTMLButtonElement>(null);
  const resendButton = useRef<HTMLButtonElement>(null);
  const running = useRef(false);

  useEffect(() => {
    if (!focus) return;
    const targets = { heading, email: emailInput, password: passwordInput, code: codeInput,
      change: changeButton, resend: resendButton };
    targets[focus.target].current?.focus();
  }, [focus]);

  useEffect(() => {
    if (!cooldown) return;
    const timer = setTimeout(() => setCooldown(null), Math.max(0, cooldown.until - Date.now()));
    return () => clearTimeout(timer);
  }, [cooldown]);

  function moveFocus(target: Focus) {
    setFocus({ target });
  }

  function showError(field: Field, message: ReactNode) {
    setFeedback({ field, message });
    if (field !== 'form') moveFocus(field);
  }

  function handleProviderError(error: ProviderError, fallback: string, field: Field = 'form', verifying = false) {
    const apiError = isClerkAPIResponseError(error) ? error : null;
    const detail = apiError?.errors[0];
    const errorCode = detail?.code ?? error.code;
    if (['sign_up_mode_restricted', 'sign_up_restricted_waitlist'].includes(errorCode)) {
      router.replace('/?signup=pending');
    } else if (sessionActive(errorCode)) {
      showError('form', <ActiveSessionNotice />);
    } else if (apiError?.status === 429 || errorCode === 'verification_code_too_many_requests') {
      const wait = apiError?.retryAfter ?? resendDelay;
      setCooldown({ until: Date.now() + Math.max(resendDelay, wait) * 1000, scope: verifying ? 'verify' : 'send' });
      showError('form', 'Too many attempts. Wait before trying again.');
    } else if (verifying && ['verification_expired', 'verification_failed', 'sign_up_outdated_verification'].includes(errorCode)) {
      setExpired(true);
      showError('form', 'This code has expired. Request a new one.');
      moveFocus('resend');
    } else if (verifying && errorCode === 'form_code_incorrect') {
      showError('code', 'That code is incorrect. Check the message and try again.');
    } else if (errorCode.startsWith('form_password_') || detail?.meta?.paramName === 'password') {
      showError('password', detail?.longMessage || 'Choose a password that meets the requirements.');
    } else if (errorCode === 'form_identifier_exists') {
      showError('email', 'Use another address or sign in to an existing account.');
    } else if (['email_address', 'emailAddress'].includes(detail?.meta?.paramName ?? '')) {
      showError('email', 'Check your email address or try a different one.');
    } else {
      showError(field, fallback);
    }
  }

  async function run(label: string, failure: string, action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setPending(label);
    setFeedback(null);
    setNotice('');
    try {
      await action();
    } catch {
      showError('form', failure);
    } finally {
      running.current = false;
      setPending('');
    }
  }

  async function sendCode() {
    const { error } = await signUp.verifications.sendEmailCode();
    if (error) {
      handleProviderError(error, 'We couldn’t send a code. Try again.');
      return;
    }
    setCooldown({ until: Date.now() + resendDelay * 1000, scope: 'resend' });
    setNeedsCode(false);
    setExpired(false);
    setCode('');
    setEditEmail(null);
    setNotice('Verification code sent.');
    moveFocus('code');
  }

  function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (socialPending) return;
    const password = passwordInput.current?.value ?? '';
    if (passwordInput.current) passwordInput.current.value = '';
    void run('Creating account…', 'We couldn’t start signup. Enter your password to try again.', async () => {
      const { error } = await signUp.password({ emailAddress: email.trim(), password });
      if (error) {
        handleProviderError(error, 'We couldn’t start signup. Enter your password to try again.');
        return;
      }
      if (!signUp.emailAddress || !signUp.unverifiedFields.includes('email_address')) {
        showError('form', 'Email verification is unavailable. Try again later or sign in.');
        return;
      }
      setAddress(signUp.emailAddress);
      setNeedsCode(true);
      moveFocus('heading');
      await sendCode();
    });
  }

  function correctAddress(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editEmail === null) return;
    const corrected = editEmail.trim();
    void run('Sending code…', 'We couldn’t send a code. Try again.', async () => {
      if (corrected !== address) {
        const { error } = await signUp.update({ emailAddress: corrected });
        if (error) {
          handleProviderError(error, 'We couldn’t change the address. Try again.', 'email');
          return;
        }
        setAddress(signUp.emailAddress ?? corrected);
        setCode('');
        setExpired(false);
        setNeedsCode(true);
      }
      await sendCode();
    });
  }

  function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (needsCode || expired || cooldown?.scope === 'verify') return;
    if (code.length !== 6) {
      showError('code', 'Enter the six-digit code.');
      return;
    }
    void run('Verifying…', 'We couldn’t verify the code. Try again.', async () => {
      const { error } = await signUp.verifications.verifyEmailCode({ code });
      if (error) {
        handleProviderError(error, 'We couldn’t verify the code. Try again.', 'form', true);
        return;
      }
      if (signUp.status !== 'complete') {
        showError('form', 'We couldn’t finish signup. Continue through sign in.');
        return;
      }
      setCode('');
      setHandoff(true);
      const { error: activationError } = await signUp.finalize({
        navigate: ({ session, decorateUrl }) => {
          if (!session || session.currentTask) {
            setComplete(true);
            moveFocus('heading');
            return;
          }
          window.location.assign(decorateUrl('/account?verified=1'));
        },
      }).catch(() => ({ error: true }));
      if (activationError) {
        setComplete(true);
        moveFocus('heading');
      }
    });
  }

  const disabled = Boolean(pending) || socialPending;
  const resendFirst = needsCode || expired;
  const errorFor = (field: Field) => feedback?.field === field;
  const errorText = feedback && <p id="signup-error" className="entry-error" role="alert">{feedback.message}</p>;
  const resend = (
    <button ref={resendButton} type="button"
      className={resendFirst ? 'entry-action pen-entry-primary' : 'entry-link'}
      aria-disabled={disabled || Boolean(cooldown)} aria-describedby={cooldown ? 'resend-wait' : undefined}
      onClick={() => {
        if (!cooldown) void run('Sending code…', 'We couldn’t send a code. Try again.', sendCode);
      }}><ArcLoader active={pending === 'Sending code…' && editEmail === null} />
      {needsCode ? 'Send verification code' : 'Resend verification'}</button>
  );
  const wait = cooldown && <p id="resend-wait" className="entry-hint">Please wait before requesting another code.</p>;

  return (
    <>
      <div className="pen-entry-intro">
        <EntryHeading ref={heading}>{complete ? 'Continue to sign in' : address ? 'Verify your email' : 'Create an account'}</EntryHeading>
        {!complete && address && <p>Verify your email to access your account.</p>}
        {!complete && !address && <p>We’ll ask you to verify your email. RAFIQ is for adult drivers.</p>}
      </div>
      <p className="entry-status" role="status">{complete ? 'Email verified' : pending || notice}</p>
      {handoff && !complete && <HandoffScanner />}
      {complete ? (
        <div className="pen-entry-actions"><Link className="entry-action pen-entry-primary" href="/sign-in">Sign in</Link></div>
      ) : address ? (
        <>
          <div className="pen-entry-address">
            <p id="verification-destination">
              {needsCode ? 'Send a six-digit code to ' : 'We sent a 6-digit code to '}
              <strong>{address}</strong>
            </p>
            {editEmail === null && <button ref={changeButton} type="button" className="entry-link" disabled={disabled} onClick={() => {
              setEditEmail(address);
              setFeedback(null);
              setNotice('');
              moveFocus('email');
            }}>Change email</button>}
          </div>
          {editEmail !== null ? (
            <form method="post" onSubmit={correctAddress}>
              <EntryField label="Corrected email address" id="corrected-email" ref={emailInput} type="email" autoComplete="email"
                value={editEmail} onChange={(event) => setEditEmail(event.target.value)} required readOnly={disabled}
                aria-invalid={errorFor('email')} aria-describedby={errorFor('email') ? 'signup-error' : undefined} />
              {errorText}
              {wait}
              <div className="entry-actions pen-entry-actions">
                <PrimaryAction type="submit" pending={pending} busyLabel="Sending code…"
                  disabled={disabled || cooldown?.scope === 'verify'
                  || (Boolean(cooldown) && (cooldown?.scope === 'send' || editEmail.trim() === address))}>Send code</PrimaryAction>
                <button className="entry-action entry-secondary" type="button" disabled={disabled} onClick={() => {
                  setEditEmail(null);
                  setFeedback(null);
                  moveFocus('change');
                }}>Cancel</button>
              </div>
            </form>
          ) : (
            <form method="post" onSubmit={verify}>
              <EntryCode label="Verification code" id="signup-code" ref={codeInput} value={code} onValueChange={setCode}
                readOnly={disabled || resendFirst} aria-invalid={errorFor('code')}
                aria-describedby={errorFor('code') ? 'signup-error' : 'verification-destination'} />
              {errorText}
              {wait}
              <div className="entry-actions pen-entry-actions">
                {!resendFirst && <PrimaryAction type="submit" disabled={disabled || cooldown?.scope === 'verify'}
                  pending={pending} busyLabel="Verifying…">Verify email</PrimaryAction>}
                <div className="pen-entry-resend">
                  {!resendFirst && <span>Didn’t get a code?</span>}
                  {resend}
                </div>
              </div>
            </form>
          )}
        </>
      ) : (
        <>
          <form method="post" onSubmit={register}>
            <EntryField label="Email address" id="signup-email" ref={emailInput} type="email" autoComplete="email"
              required value={email} onChange={(event) => setEmail(event.target.value)} readOnly={disabled}
              aria-invalid={errorFor('email')} aria-describedby={errorFor('email') ? 'signup-error' : undefined} />
            {errorFor('email') && errorText}
            <PasswordField label="Password" id="signup-password" ref={passwordInput} autoComplete="new-password"
              required readOnly={disabled} aria-invalid={errorFor('password')}
              hint="Use at least 15 characters, and a password you don’t use anywhere else."
              aria-describedby={errorFor('password') ? 'signup-error' : undefined} />
            {feedback && !errorFor('email') && errorText}
            <div id="clerk-captcha" />
            <div className="entry-actions pen-entry-actions">
              <PrimaryAction type="submit" disabled={disabled || Boolean(cooldown)}
                pending={pending} busyLabel="Creating account…">Create account</PrimaryAction>
            </div>
          </form>
          <SocialChoices offered={Boolean(googleOrigin || appleOrigin)}>
            {googleOrigin && <SocialAction provider="google" origin={googleOrigin} busy={disabled} onPending={setSocialPending} />}
            {appleOrigin && <>
              <SocialAction provider="apple" origin={appleOrigin} busy={disabled} onPending={setSocialPending} />
              <p className="entry-hint">Already have a RAFIQ account? Sign in to connect Apple in Profile.</p>
            </>}
          </SocialChoices>
        </>
      )}
      {!complete && <div className="pen-entry-footer"><p>Already have an account? <Link href="/sign-in">Sign in</Link></p></div>}
    </>
  );
}
