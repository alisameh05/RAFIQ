'use client';

import Link from 'next/link';
import QRCode from 'qrcode';
import { createContext, type FormEvent, type Ref, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CodeInput, CompactArcLoader, ShimmerButton, SpotlightCard } from '../pen';
import { AdminProblem, type AdminEntry, type AdminRequest, type Enrollment } from './admin-contract';

/** True only when the local-live API reports that admin authenticator checks are off. */
export const AdminPasswordOnlyContext = createContext(false);

function extractSecretFromUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    return parsed.searchParams.get('secret') ?? '';
  } catch {
    return '';
  }
}

function buildQrGrid(uri: string): { size: number; cells: boolean[][] } | null {
  try {
    const qr = QRCode.create(uri, { errorCorrectionLevel: 'L' });
    const size = qr.modules.size;
    const cells: boolean[][] = [];
    for (let r = 0; r < size; r++) {
      const row: boolean[] = [];
      for (let c = 0; c < size; c++) {
        row.push(Boolean(qr.modules.get(r, c)));
      }
      cells.push(row);
    }
    return { size, cells };
  } catch {
    return null;
  }
}

const STEP_LABELS: Record<1 | 2 | 3, string> = {
  1: 'Connect authenticator',
  2: 'Verify code',
  3: 'Save recovery codes',
};

export function AdminOtpSlots({
  id,
  label,
  value,
  onChange,
  error,
  errorId,
  disabled,
  inputRef,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (next: string) => void;
  error?: string;
  errorId: string;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div>
      <CodeInput
        label={label}
        id={id}
        ref={inputRef}
        value={value}
        fieldClassName="entry-code"
        onValueChange={onChange}
        readOnly={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-hint ${errorId}` : `${id}-hint`}
      />
      <p className="admin-muted" id={id + '-hint'}>
        Enter the 6-digit code from your authenticator app.
      </p>
      {error && (
        <p id={errorId} className="admin-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function useMfaCooldown(
  request: AdminRequest,
  onRevoked: () => void,
  onNotice: (text: string) => void,
) {
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const timerRef = useRef<number | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      controllerRef.current?.abort();
    };
  }, []);

  function startCooldown(seconds: number) {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    const bounded = Math.max(1, Math.min(3600, Math.round(seconds)));
    setRemainingSeconds(bounded);
    timerRef.current = window.setTimeout(async () => {
      timerRef.current = null;
      const controller = new AbortController();
      controllerRef.current = controller;
      try {
        const res = await request<AdminEntry>('/entry', controller.signal);
        if (controller.signal.aborted) return;
        if (res.data.state === 'accessRevoked' || res.data.state === 'invitationRequired') {
          setRemainingSeconds(0);
          onRevoked();
          return;
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof AdminProblem && ['staff_access_revoked', 'staff_access_required'].includes(err.code)) {
          setRemainingSeconds(0);
          onRevoked();
          return;
        }
      }
      setRemainingSeconds(0);
      onNotice('Wait complete. You can try a new code now.');
    }, bounded * 1000);
  }

  return { remainingSeconds, startCooldown };
}

export function AdminEnrollmentFlow({
  request,
  onCompleted,
  onRevoked,
  onSignOut,
}: {
  request: AdminRequest;
  onCompleted: () => void;
  onRevoked: () => void;
  onSignOut: () => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [manual, setManual] = useState(false);
  const [loadingSetup, setLoadingSetup] = useState(true);
  const [setupError, setSetupError] = useState('');
  const [expired, setExpired] = useState(false);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [status, setStatus] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [codesUnavailable, setCodesUnavailable] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [savedAck, setSavedAck] = useState(false);
  const [ackError, setAckError] = useState('');
  const [setupAttempt, setSetupAttempt] = useState(0);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const ackCheckboxRef = useRef<HTMLInputElement>(null);
  const setupControllerRef = useRef<AbortController | null>(null);
  const verifyControllerRef = useRef<AbortController | null>(null);
  const cooldown = useMfaCooldown(request, onRevoked, (msg) => setStatus(msg));

  useEffect(() => {
    const controller = new AbortController();
    setupControllerRef.current = controller;

    async function loadSetup() {
      try {
        const res = await request<Enrollment>('/mfa/enrollment', controller.signal, 'POST');
        if (controller.signal.aborted) return;
        setEnrollment(res.data);
        setLoadingSetup(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        setLoadingSetup(false);
        if (err instanceof AdminProblem && (err.code === 'staff_access_revoked' || err.code === 'staff_access_required')) {
          onRevoked();
          return;
        }
        setSetupError(err instanceof AdminProblem ? err.title : 'Couldn’t prepare authenticator setup.');
      }
    }
    void loadSetup();
    return () => {
      controller.abort();
      setEnrollment(null);
    };
  }, [request, setupAttempt, onRevoked]);

  useEffect(() => {
    if (!enrollment?.expiresAt || step === 3) return;
    const ms = Date.parse(enrollment.expiresAt) - Date.now();
    if (!Number.isFinite(ms)) return;
    const timer = window.setTimeout(() => {
      verifyControllerRef.current?.abort();
      setEnrollment(null);
      setCode('');
      setCodeError('');
      setStatus('');
      setExpired(true);
      setStep(1);
    }, Math.max(0, Math.min(2_147_483_647, ms)));
    return () => window.clearTimeout(timer);
  }, [enrollment, step]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  useEffect(() => () => {
    setupControllerRef.current?.abort();
    verifyControllerRef.current?.abort();
    setCodes(null);
    setEnrollment(null);
  }, []);

  const qrGrid = useMemo(
    () => (enrollment?.setupUri ? buildQrGrid(enrollment.setupUri) : null),
    [enrollment],
  );

  const manualSecret = useMemo(
    () => (enrollment?.setupUri ? extractSecretFromUri(enrollment.setupUri) : ''),
    [enrollment],
  );

  function restartSetup() {
    verifyControllerRef.current?.abort();
    setManual(false);
    setLoadingSetup(true);
    setSetupError('');
    setExpired(false);
    setCode('');
    setCodeError('');
    setSetupAttempt((n) => n + 1);
  }

  async function submitVerify(event: FormEvent) {
    event.preventDefault();
    if (verifying || !enrollment || cooldown.remainingSeconds > 0) return;
    if (!/^\d{6}$/.test(code)) {
      setCodeError('Enter all 6 digits.');
      codeInputRef.current?.focus();
      return;
    }
    setCodeError('');
    setStatus('Verifying code…');
    setVerifying(true);
    const controller = new AbortController();
    verifyControllerRef.current = controller;
    try {
      const res = await request<{ codes: string[] }>(
        '/mfa/enrollment/verification',
        controller.signal,
        'POST',
        { enrollmentId: enrollment.enrollmentId, code },
      );
      if (controller.signal.aborted) return;
      setEnrollment(null);
      setCode('');
      setStatus('');
      setCodes(res.data.codes);
      setStep(3);
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus('');
      if (err instanceof AdminProblem) {
        if (err.code === 'staff_access_revoked' || err.code === 'staff_access_required') {
          setEnrollment(null);
          setCode('');
          onRevoked();
          return;
        }
        if (err.code === 'enrollment_expired' || err.code === 'enrollment_unavailable') {
          setEnrollment(null);
          setCode('');
          setExpired(true);
          setStep(1);
          return;
        }
        if (err.code === 'enrollment_not_required' || err.code === 'enrollment_already_completed') {
          setEnrollment(null);
          setCode('');
          setCodesUnavailable(true);
          setStep(3);
          return;
        }
        if (err.code === 'rate_limited') {
          setCode('');
          const waitSeconds = err.retryAfterSeconds;
          if (waitSeconds) cooldown.startCooldown(waitSeconds);
          setCodeError(
            waitSeconds
              ? `Too many attempts. Try a new code in ${waitSeconds} second${waitSeconds === 1 ? '' : 's'}.`
              : 'Too many attempts. Try a new code later.',
          );
          codeInputRef.current?.focus();
          return;
        }
        setCode('');
        setCodeError('This code didn’t work. Enter a new code from your authenticator app.');
        codeInputRef.current?.focus();
      } else {
        try {
          const entryRes = await request<AdminEntry>('/entry', controller.signal);
          if (controller.signal.aborted) return;
          if (entryRes.data.state === 'accessRevoked' || entryRes.data.state === 'invitationRequired') {
            setEnrollment(null);
            setCode('');
            onRevoked();
            return;
          }
          if (entryRes.data.state === 'active') {
            setEnrollment(null);
            setCode('');
            setCodesUnavailable(true);
            setStep(3);
            return;
          }
        } catch {
          // Stay on Step 2 with generic failure message when /entry cannot be resolved
        }
        setCodeError('Verification outcome could not be confirmed.');
        codeInputRef.current?.focus();
      }
    } finally {
      setVerifying(false);
    }
  }

  async function copyCodes() {
    if (!codes?.length) return;
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopyStatus('Recovery codes copied');
    } catch {
      setCopyStatus('Couldn’t copy. Select the codes to copy them manually.');
    }
  }

  function finishEnrollment(event: FormEvent) {
    event.preventDefault();
    if (!savedAck) {
      setAckError('Confirm that you have saved your recovery codes before continuing.');
      ackCheckboxRef.current?.focus();
      return;
    }
    setAckError('');
    setCodes(null);
    onCompleted();
  }

  return (
    <section aria-label="Authenticator enrollment">
      <p className="admin-muted">
        Step {step} of 3 · {STEP_LABELS[step]}
      </p>
      <ol className="admin-steps" aria-label="Enrollment steps">
        <li aria-current={step === 1 ? 'step' : undefined}>1. Connect authenticator{step === 1 ? ' (current)' : ''}</li>
        <li aria-current={step === 2 ? 'step' : undefined}>2. Verify code{step === 2 ? ' (current)' : ''}</li>
        <li aria-current={step === 3 ? 'step' : undefined}>3. Save recovery codes{step === 3 ? ' (current)' : ''}</li>
      </ol>

      {step === 1 && (
        <div>
          <h2 ref={headingRef} tabIndex={-1}>
            Connect authenticator
          </h2>
          {loadingSetup && (
            <p className="admin-status" role="status">
              <span aria-hidden><CompactArcLoader /></span>Preparing authenticator setup…
            </p>
          )}
          {expired && (
            <div className="admin-panel" role="alert">
              <p>Setup expired.</p>
              <ShimmerButton type="button" className="admin-btn" onClick={restartSetup}>
                Start setup again
              </ShimmerButton>
            </div>
          )}
          {setupError && (
            <div className="admin-panel" role="alert">
              <p>{setupError}</p>
              <ShimmerButton type="button" className="admin-btn" onClick={restartSetup}>
                Try again
              </ShimmerButton>
            </div>
          )}
          {enrollment && !loadingSetup && !expired && (
            <>
              <SpotlightCard>
                {manualSecret && (
                  <details
                    className="admin-setup-method"
                    open={manual || !qrGrid}
                    onToggle={event => setManual(event.currentTarget.open)}
                  >
                    <summary className="admin-btn-link">
                      {!qrGrid ? 'Setup key' : manual ? 'Show QR code instead' : 'Enter a setup key instead'}
                    </summary>
                    <p>Enter this key in your authenticator app on this device if you cannot scan the QR code.</p>
                    <code tabIndex={0} onFocus={event => window.getSelection()?.selectAllChildren(event.currentTarget)}>
                      {manualSecret}
                    </code>
                  </details>
                )}
                {!manual && qrGrid && (
                  <>
                    <p>Add RAFIQ in your authenticator app by scanning this QR code.</p>
                    <div className="admin-qr-wrap">
                      <svg
                        role="img"
                        aria-label="Authenticator setup QR code"
                        width={192}
                        height={192}
                        viewBox={`0 0 ${qrGrid.size + 8} ${qrGrid.size + 8}`}
                      >
                        <rect width={qrGrid.size + 8} height={qrGrid.size + 8} fill="var(--rafiq-ink)" />
                        {qrGrid.cells.map((row, r) =>
                          row.map((on, c) =>
                            on ? <rect key={`${r}-${c}`} x={c + 4} y={r + 4} width={1} height={1} fill="var(--rafiq-canvas)" /> : null,
                          ),
                        )}
                      </svg>
                    </div>
                  </>
                )}
              </SpotlightCard>
              <div className="admin-actions">
                <ShimmerButton type="button" className="admin-btn" onClick={() => setStep(2)}>
                  Continue
                </ShimmerButton>
                <button type="button" className="admin-btn admin-btn-secondary" onClick={onSignOut}>
                  Sign out
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {step === 2 && (
        <form onSubmit={submitVerify} noValidate>
          <h2 ref={headingRef} tabIndex={-1}>
            Verify code
          </h2>
          <AdminOtpSlots
            id="admin-enroll-otp"
            label="Authenticator code"
            value={code}
            onChange={(val) => {
              setCode(val);
              if (codeError) setCodeError('');
            }}
            error={codeError}
            errorId="admin-enroll-otp-error"
            disabled={verifying || cooldown.remainingSeconds > 0}
            inputRef={codeInputRef}
          />
          <p className="admin-status" role="status">
            {verifying && <span aria-hidden><CompactArcLoader /></span>}{status}
          </p>
          <div className="admin-actions">
            <ShimmerButton type="submit" className="admin-btn" disabled={verifying || cooldown.remainingSeconds > 0}>
              Verify
            </ShimmerButton>
            <button
              type="button"
              className="admin-btn admin-btn-secondary"
              disabled={verifying}
              onClick={() => {
                setCodeError('');
                setStep(1);
              }}
            >
              Back
            </button>
          </div>
        </form>
      )}

      {step === 3 && (
        <div>
          <h2 ref={headingRef} tabIndex={-1}>
            Save recovery codes
          </h2>
          {codesUnavailable ? (
            <div className="admin-panel" role="alert">
              <p>Recovery codes unavailable. Ask another RAFIQ Owner to reset your authenticator if needed.</p>
              <ShimmerButton type="button" className="admin-btn" onClick={onCompleted}>
                Continue
              </ShimmerButton>
            </div>
          ) : (
            <form onSubmit={finishEnrollment}>
              <p>
                You’ll only see these codes once. Store them somewhere secure. Each code works once if you lose access to
                your authenticator.
              </p>
              <ul className="admin-recovery-list" aria-label="Single-use recovery codes">
                {(codes ?? []).map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <div className="admin-actions">
                <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void copyCodes()}>
                  Copy recovery codes
                </button>
              </div>
              <p className="admin-status" role="status">
                {copyStatus}
              </p>
              <p className="admin-muted" id="admin-ack-hint">
                Confirm you saved these codes before continuing.
              </p>
              <label className="admin-checkbox-row">
                <input
                  ref={ackCheckboxRef}
                  type="checkbox"
                  checked={savedAck}
                  onChange={(e) => {
                    setSavedAck(e.target.checked);
                    if (ackError) setAckError('');
                  }}
                  aria-invalid={Boolean(ackError)}
                  aria-describedby={ackError ? 'admin-ack-hint admin-ack-error' : 'admin-ack-hint'}
                />
                <span>I’ve saved my recovery codes</span>
              </label>
              {ackError && (
                <p id="admin-ack-error" className="admin-error" role="alert">
                  {ackError}
                </p>
              )}
              <div className="admin-actions">
                <ShimmerButton type="submit" className="admin-btn">
                  Continue
                </ShimmerButton>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}

function AdminTotpVerifyForm({
  id,
  submitLabel,
  verifyingLabel,
  invalidCodeMessage,
  autoFocusInput,
  request,
  onVerified,
  onRevoked,
  onAuthorityLost,
  onVerifyingChange,
  secondaryLabel,
  onSecondary,
  disableSecondaryWhileVerifying,
}: {
  id: string;
  submitLabel: string;
  verifyingLabel?: string;
  invalidCodeMessage?: string;
  autoFocusInput?: boolean;
  request: AdminRequest;
  onVerified: () => void;
  onRevoked: () => void;
  onAuthorityLost?: (err: AdminProblem) => void;
  onVerifyingChange?: (verifying: boolean) => void;
  secondaryLabel: string;
  onSecondary: () => void;
  disableSecondaryWhileVerifying?: boolean;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [verifying, setVerifying] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const cooldown = useMfaCooldown(request, onRevoked, (msg) => setStatus(msg));

  useEffect(() => {
    if (autoFocusInput) inputRef.current?.focus();
    return () => {
      controllerRef.current?.abort();
    };
  }, [autoFocusInput]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (verifying || cooldown.remainingSeconds > 0) return;
    if (!/^\d{6}$/.test(code)) {
      setError('Enter all 6 digits.');
      inputRef.current?.focus();
      return;
    }
    setError('');
    setStatus('Verifying code…');
    setVerifying(true);
    onVerifyingChange?.(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      await request('/mfa/verification', controller.signal, 'POST', { code });
      if (controller.signal.aborted) return;
      setCode('');
      setStatus('');
      onVerified();
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus('');
      setCode('');
      if (err instanceof AdminProblem) {
        if (err.code === 'staff_access_revoked' || err.code === 'staff_access_required') {
          onRevoked();
          return;
        }
        if ((err.status === 401 || err.code === 'insufficient_admin_permissions') && onAuthorityLost) {
          onAuthorityLost(err);
          return;
        }
        if (err.code === 'rate_limited') {
          const waitSeconds = err.retryAfterSeconds;
          if (waitSeconds) cooldown.startCooldown(waitSeconds);
          setError(
            waitSeconds
              ? `Too many attempts. Try a new code in ${waitSeconds} second${waitSeconds === 1 ? '' : 's'}.`
              : 'Too many attempts. Try a new code later.',
          );
          inputRef.current?.focus();
          return;
        }
      }
      setError(invalidCodeMessage ?? 'This code didn’t work. Enter a new code from your authenticator app.');
      inputRef.current?.focus();
    } finally {
      setVerifying(false);
      onVerifyingChange?.(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <AdminOtpSlots
        id={id}
        label="Authenticator code"
        value={code}
        onChange={(val) => {
          setCode(val);
          if (error) setError('');
        }}
        error={error}
        errorId={`${id}-error`}
        disabled={verifying || cooldown.remainingSeconds > 0}
        inputRef={inputRef}
      />
      <p className="admin-status" role="status">
        {verifying && <span aria-hidden><CompactArcLoader /></span>}{status}
      </p>
      <div className="admin-actions">
        <ShimmerButton type="submit" className="admin-btn" disabled={verifying || cooldown.remainingSeconds > 0}>
          {verifying && verifyingLabel ? verifyingLabel : submitLabel}
        </ShimmerButton>
        <button
          type="button"
          className="admin-btn admin-btn-secondary"
          onClick={onSecondary}
          disabled={disableSecondaryWhileVerifying && verifying}
        >
          {secondaryLabel}
        </button>
      </div>
    </form>
  );
}

export function AdminChallengeFlow({
  request,
  onVerified,
  onRevoked,
  onSignOut,
}: {
  request: AdminRequest;
  onVerified: () => void;
  onRevoked: () => void;
  onSignOut: () => void;
}) {
  return (
    <section aria-label="Verify your sign-in">
      <AdminTotpVerifyForm
        id="admin-challenge-otp"
        submitLabel="Verify"
        request={request}
        onVerified={onVerified}
        onRevoked={onRevoked}
        secondaryLabel="Sign out"
        onSecondary={onSignOut}
      />
      <p>
        <Link className="admin-btn-link" href="/admin/recovery" prefetch={false}>
          Can’t use your authenticator?
        </Link>
      </p>
    </section>
  );
}

export function AdminStepUpForm({
  request,
  onVerified,
  onCancel,
  onRevoked,
  onAuthorityLost,
  onVerifyingChange,
  submitLabel = 'Verify to continue',
  verifyingLabel,
  invalidCodeMessage,
  autoFocusInput = true,
}: {
  request: AdminRequest;
  onVerified: () => void;
  onCancel: () => void;
  onRevoked: () => void;
  onAuthorityLost?: (err: AdminProblem) => void;
  onVerifyingChange?: (verifying: boolean) => void;
  submitLabel?: string;
  verifyingLabel?: string;
  invalidCodeMessage?: string;
  autoFocusInput?: boolean;
}) {
  const passwordOnly = useContext(AdminPasswordOnlyContext);
  if (passwordOnly) {
    return (
      <div>
        <p className="admin-muted">Authenticator checks are off on this computer.</p>
        <div className="admin-actions">
          <ShimmerButton type="button" className="admin-btn" onClick={onVerified}>
            Continue
          </ShimmerButton>
          <button type="button" className="admin-btn admin-btn-secondary" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  return (
    <AdminTotpVerifyForm
      id="admin-stepup-otp"
      submitLabel={submitLabel}
      verifyingLabel={verifyingLabel}
      invalidCodeMessage={invalidCodeMessage}
      autoFocusInput={autoFocusInput}
      request={request}
      onVerified={onVerified}
      onRevoked={onRevoked}
      onAuthorityLost={onAuthorityLost}
      onVerifyingChange={onVerifyingChange}
      secondaryLabel="Cancel"
      onSecondary={onCancel}
      disableSecondaryWhileVerifying
    />
  );
}

export function AdminRecoveryFlow({
  request,
  allowBackToAuthenticator,
  onStartEnrollment,
  onRevoked,
  onSignInAgain,
}: {
  request: AdminRequest;
  allowBackToAuthenticator: boolean;
  onStartEnrollment: () => void;
  onRevoked: () => void;
  onSignInAgain: () => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<'form' | 'verified' | 'neutralEnrollment' | 'unknown'>('form');
  const inputRef = useRef<HTMLInputElement>(null);
  const outcomeHeadingRef = useRef<HTMLHeadingElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const cooldown = useMfaCooldown(request, onRevoked, (msg) => setStatus(msg));

  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (outcome === 'verified' || outcome === 'neutralEnrollment') {
      outcomeHeadingRef.current?.focus();
    }
  }, [outcome]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting || cooldown.remainingSeconds > 0) return;
    if (code.length === 0) {
      setError('Enter a recovery code.');
      inputRef.current?.focus();
      return;
    }
    if (code.length > 80) {
      setError('Enter a recovery code of 80 characters or fewer.');
      inputRef.current?.focus();
      return;
    }
    setError('');
    setStatus('Verifying recovery code…');
    setSubmitting(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      const res = await request<AdminEntry>('/mfa/recovery', controller.signal, 'POST', { code });
      if (controller.signal.aborted) return;
      setCode('');
      setStatus('');
      if (res.data.state === 'enrollmentRequired') {
        setOutcome('verified');
      } else {
        setOutcome('unknown');
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus('');
      setCode('');
      if (err instanceof AdminProblem) {
        if (err.code === 'authentication_required') {
          onSignInAgain();
          return;
        }
        if (err.code === 'staff_access_revoked' || err.code === 'staff_access_required') {
          onRevoked();
          return;
        }
        if (err.code === 'enrollment_required') {
          setOutcome('neutralEnrollment');
          return;
        }
        if (err.code === 'recovery_code_used') {
          setError('This recovery code has already been used. Try another unused code.');
          inputRef.current?.focus();
          return;
        }
        if (err.code === 'invalid_recovery_code') {
          setError('We couldn’t verify that recovery code. Try another unused code.');
          inputRef.current?.focus();
          return;
        }
        if (err.code === 'rate_limited') {
          const waitSeconds = err.retryAfterSeconds;
          if (waitSeconds) cooldown.startCooldown(waitSeconds);
          setError(
            waitSeconds
              ? `Too many attempts. Try again in ${waitSeconds} second${waitSeconds === 1 ? '' : 's'}.`
              : 'Too many attempts. Try again later.',
          );
          inputRef.current?.focus();
          return;
        }
      }
      setOutcome('unknown');
    } finally {
      setSubmitting(false);
    }
  }

  async function checkRecoveryStatus() {
    setStatus('Checking recovery status…');
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      const res = await request<AdminEntry>('/entry', controller.signal);
      if (controller.signal.aborted) return;
      setStatus('');
      if (res.data.state === 'accessRevoked' || res.data.state === 'invitationRequired') {
        onRevoked();
        return;
      }
      if (res.data.state === 'enrollmentRequired') {
        setOutcome('neutralEnrollment');
        return;
      }
      setOutcome('form');
    } catch (err) {
      if (controller.signal.aborted) return;
      setStatus('');
      if (err instanceof AdminProblem && err.code === 'authentication_required') {
        onSignInAgain();
        return;
      }
      if (err instanceof AdminProblem && ['staff_access_revoked', 'staff_access_required'].includes(err.code)) {
        onRevoked();
        return;
      }
      setStatus('Still unable to confirm recovery status. Try again.');
    }
  }

  if (outcome === 'verified' || outcome === 'neutralEnrollment') {
    const isVerified = outcome === 'verified';
    return (
      <section aria-label={isVerified ? 'Recovery code verified' : 'Set up your authenticator'}>
        <h2 ref={outcomeHeadingRef} tabIndex={-1}>
          {isVerified ? 'Recovery code verified' : 'Set up your authenticator'}
        </h2>
        <p>
          {isVerified
            ? 'Set up your authenticator again to regain admin access.'
            : 'Complete authenticator setup to regain admin access.'}
        </p>
        <div className="admin-actions">
          <ShimmerButton type="button" className="admin-btn" onClick={onStartEnrollment}>
            Set up authenticator
          </ShimmerButton>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Recover admin access">
      <p>With a verified sign-in, you can use an unused recovery code to set up your authenticator again.</p>
      {outcome === 'unknown' ? (
        <div className="admin-panel" role="alert">
          <p>We couldn’t confirm what happened. Check your recovery status.</p>
          <p className="admin-status" role="status">
            {status}
          </p>
          <div className="admin-actions">
            <ShimmerButton type="button" className="admin-btn" onClick={() => void checkRecoveryStatus()}>
              Check recovery status
            </ShimmerButton>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} noValidate>
          <label htmlFor="admin-recovery-code">Recovery code</label>
          <p className="admin-muted" id="admin-recovery-hint">
            Use one of the recovery codes you saved during authenticator setup. Each code works once.
          </p>
          <input
            id="admin-recovery-code"
            ref={inputRef}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={code}
            readOnly={submitting || cooldown.remainingSeconds > 0}
            onChange={(e) => {
              setCode(e.target.value);
              if (error) setError('');
            }}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'admin-recovery-hint admin-recovery-error' : 'admin-recovery-hint'}
          />
          {error && (
            <p id="admin-recovery-error" className="admin-error" role="alert">
              {error}
            </p>
          )}
          <p className="admin-status" role="status">
            {submitting && <span aria-hidden><CompactArcLoader /></span>}{status}
          </p>
          <div className="admin-actions">
            <ShimmerButton type="submit" className="admin-btn" disabled={submitting || cooldown.remainingSeconds > 0}>
              Verify recovery code
            </ShimmerButton>
          </div>
        </form>
      )}
      <div className="admin-owner-help">
        <SpotlightCard>
          <h2>No recovery code?</h2>
          <p>
            Ask another RAFIQ Owner to reset your authenticator enrollment. After the reset, sign in again to set up
            your authenticator. Keep your recovery codes private.
          </p>
          <p>
            If you’re the last Owner and have lost both factors, follow the audited deployment recovery procedure.
          </p>
        </SpotlightCard>
      </div>
      {allowBackToAuthenticator && (
        <Link className="admin-btn-link" href="/admin" prefetch={false}>
          Back to authenticator
        </Link>
      )}
    </section>
  );
}
