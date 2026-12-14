'use client';

import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ArcLoader, EntryCode, EntryHeading, HandoffScanner, PrimaryAction } from './pen-controls';
import { codeExpired, useEntryRequest, useResendDelay } from './request';
import { verificationCodeLength } from './verification-code';

type Props = {
  address: string;
  send: () => Promise<void>;
  verify: (code: string) => Promise<boolean>;
  changeEmail: () => Promise<void>;
};

const sending = 'Sending code…';
const verifying = 'Verifying…';

export function VerifyEmail({ address, send, verify, changeEmail }: Props) {
  const { run, pending, throttled } = useEntryRequest();
  const resend = useResendDelay();
  const [delivery, setDelivery] = useState<'initial' | 'sent' | 'expired'>('initial');
  const sent = delivery === 'sent';
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState('');
  const [feedback, setFeedback] = useState('');
  const [handoff, setHandoff] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const busy = Boolean(pending);

  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    if (sent && !busy && notice) codeField.current?.focus();
  }, [sent, busy, notice]);

  function sendCode() {
    if (busy || throttled || resend.waiting) return;
    setFeedback('');
    setNotice('');
    void run(sending, async () => {
      await send();
      resend.start();
      setDelivery('sent');
      setCode('');
      setNotice('Verification code sent.');
    }, (failure) => {
      setFeedback(failure === 'rate_limited' ? 'Too many attempts. Wait before trying again.' : 'We couldn’t send a code. Try again.');
    });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!sent || busy || throttled) return;
    setFeedback('');
    setNotice('');
    if (code.length !== verificationCodeLength) {
      setFeedback('Enter the six-digit code.');
      codeField.current?.focus();
      return;
    }
    void run(verifying, async () => {
      if (await verify(code)) {
        setCode('');
        setHandoff(true);
        setNotice('Email verified. Opening RAFIQ…');
      } else setFeedback('We couldn’t finish verification. Return to sign in and try again.');
    }, (failure) => {
      if (codeExpired(failure)) {
        setDelivery('expired');
        setCode('');
        setFeedback('This code has expired. Request a new one.');
        requestAnimationFrame(() => sendButton.current?.focus());
      } else {
        setFeedback(failure === 'rate_limited' ? 'Too many attempts. Wait before trying again.'
          : failure === 'form_code_incorrect' ? 'That code is incorrect. Check the message and try again.'
            : 'We couldn’t verify the code. Try again.');
        codeField.current?.focus();
      }
    });
  }

  const sendLabel = delivery === 'initial' ? 'Send verification code' : 'Resend verification';
  return <>
    <div className="pen-entry-intro">
      <EntryHeading ref={heading}>Verify your email</EntryHeading>
      <p id="driver-verification-help">Verify your email to access your account.</p>
    </div>
    <div className="pen-entry-address">
      <p id="driver-verification-destination">
        {sent ? 'We sent a 6-digit code to' : 'We’ll send a 6-digit code to'} <strong>{address}</strong>
      </p>
      <button className="entry-link" type="button" disabled={busy} onClick={() => {
        void changeEmail().catch(() => setFeedback('We couldn’t restart sign-in. Try again.'));
      }}>Change email</button>
    </div>
    <p role="status" className="entry-status">{pending || notice}</p>
    {handoff && <HandoffScanner />}
    <form method="post" onSubmit={submit}>
      {sent && <EntryCode length={verificationCodeLength} label="Verification code" ref={codeField} id="driver-verification-code" value={code}
        readOnly={busy} onValueChange={setCode} aria-invalid={Boolean(feedback)}
        aria-describedby={'driver-verification-help driver-verification-destination'
          + (feedback ? ' driver-verification-error' : '')} />}
      {feedback && <p id="driver-verification-error" className="entry-error" role="alert">{feedback}</p>}
      {resend.waiting && <p className="entry-hint">Please wait before requesting another code.</p>}
      <div className="entry-actions pen-entry-actions">
        {sent && <PrimaryAction type="submit" disabled={busy || throttled} pending={pending}
          busyLabel={verifying}>Verify email</PrimaryAction>}
        <div className="pen-entry-resend">
          {sent && <span>Didn’t get a code?</span>}
          <button className={sent ? 'entry-link' : 'entry-action pen-entry-primary'} ref={sendButton} type="button"
            aria-disabled={busy || throttled || resend.waiting}
            onClick={sendCode}><ArcLoader active={pending === sending} />{sendLabel}</button>
        </div>
      </div>
    </form>
  </>;
}
