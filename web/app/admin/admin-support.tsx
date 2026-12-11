'use client';

import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  AdminProblem,
  type AdminRequest,
  type SupportAccount,
  type SupportMessageKind,
  type SupportMessageStatus,
} from './admin-contract';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]{1,189}(?:\.[^\s@.]{1,63})+$/;

type LookupInputKind =
  | { kind: 'accountId'; value: string }
  | { kind: 'registeredEmail'; value: string }
  | null;

function parseLookupInput(raw: string): LookupInputKind {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (UUID_RE.test(trimmed)) return { kind: 'accountId', value: trimmed.toLowerCase() };
  if (EMAIL_RE.test(trimmed)) return { kind: 'registeredEmail', value: trimmed };
  return null;
}

function formatSignupDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function isSupportAuthorityLoss(err: unknown): err is AdminProblem {
  return (
    err instanceof AdminProblem &&
    ((err.status === 401) ||
      (err.status === 403 &&
        ['staff_access_revoked', 'staff_access_required', 'insufficient_admin_permissions', 'mfa_required'].includes(
          err.code,
        )))
  );
}

function eligibleMessageKind(account: SupportAccount): SupportMessageKind | null {
  if (account.accountStatus !== 'active') return null;
  return account.verificationStatus === 'unverified' ? 'verification' : 'recovery';
}

type MessageFeedback =
  | { phase: 'idle' }
  | { phase: 'pending'; kind: SupportMessageKind; idempotencyKey: string }
  | { phase: 'accepted'; kind: SupportMessageKind }
  | { phase: 'retryable'; kind: SupportMessageKind; idempotencyKey: string; message: string; isAlert: boolean };

export function AdminSupportPanel({
  request,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const [query, setQuery] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [matchedAccount, setMatchedAccount] = useState<SupportAccount | null>(null);
  const [messageFeedback, setMessageFeedback] = useState<MessageFeedback>({ phase: 'idle' });

  const lookupSeqRef = useRef(0);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const messageAbortRef = useRef<AbortController | null>(null);

  const inputId = useId();
  const hintId = useId();
  const errorId = useId();

  useEffect(() => {
    return () => {
      lookupAbortRef.current?.abort();
      messageAbortRef.current?.abort();
    };
  }, []);

  function clearMatchedAndDraft() {
    lookupSeqRef.current += 1;
    lookupAbortRef.current?.abort();
    lookupAbortRef.current = null;
    messageAbortRef.current?.abort();
    messageAbortRef.current = null;
    setLookingUp(false);
    setLookupError(null);
    setMatchedAccount(null);
    setMessageFeedback({ phase: 'idle' });
  }

  function handleQueryChange(next: string) {
    setQuery(next);
    clearMatchedAndDraft();
  }

  function handleAuthorityError(err: unknown): boolean {
    if (err instanceof AdminProblem && err.code === 'staff_access_revoked') {
      setQuery('');
      clearMatchedAndDraft();
      onRevoked();
      return true;
    }
    if (isSupportAuthorityLoss(err)) {
      setQuery('');
      clearMatchedAndDraft();
      onAuthorityLost();
      return true;
    }
    return false;
  }

  async function handleLookupSubmit(event: FormEvent) {
    event.preventDefault();
    clearMatchedAndDraft();

    const parsed = parseLookupInput(query);
    if (!parsed) {
      setLookupError('Enter a valid registered email or account ID.');
      return;
    }

    const seq = ++lookupSeqRef.current;
    const controller = new AbortController();
    lookupAbortRef.current = controller;
    setLookingUp(true);

    try {
      const body =
        parsed.kind === 'accountId' ? { accountId: parsed.value } : { registeredEmail: parsed.value };
      const { data } = await request<SupportAccount>(
        '/support/accounts/lookup',
        controller.signal,
        'POST',
        body,
      );
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;
      setMatchedAccount(data);
    } catch (err) {
      if (seq !== lookupSeqRef.current || controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (handleAuthorityError(err)) return;
      if (err instanceof AdminProblem && err.status === 404) {
        setLookupError('No account matches that email or account ID.');
        return;
      }
      if (err instanceof AdminProblem && err.status === 429) {
        const wait = err.retryAfterSeconds > 0 ? ` Retry in ${err.retryAfterSeconds}s.` : '';
        setLookupError(`Too many lookup attempts. Try again later.${wait}`);
        return;
      }
      if (err instanceof AdminProblem && err.status === 422) {
        setLookupError('Enter a valid registered email or account ID.');
        return;
      }
      setLookupError('Couldn’t look up the account. Try again.');
    } finally {
      if (seq === lookupSeqRef.current && !controller.signal.aborted) {
        setLookingUp(false);
      }
    }
  }

  async function sendSupportMessage(kind: SupportMessageKind, existingKey?: string) {
    if (!matchedAccount) return;
    if (messageFeedback.phase === 'pending') return;

    const preservedKey =
      existingKey ??
      (messageFeedback.phase === 'retryable' && messageFeedback.kind === kind
        ? messageFeedback.idempotencyKey
        : undefined);

    const idempotencyKey =
      preservedKey ??
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    const controller = new AbortController();
    messageAbortRef.current?.abort();
    messageAbortRef.current = controller;

    setMessageFeedback({ phase: 'pending', kind, idempotencyKey });

    try {
      await request<SupportMessageStatus>(
        `/support/accounts/${matchedAccount.accountId}/messages`,
        controller.signal,
        'POST',
        { kind },
        { 'Idempotency-Key': idempotencyKey },
      );
      if (controller.signal.aborted) return;
      setMessageFeedback({ phase: 'accepted', kind });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (handleAuthorityError(err)) return;
      if (err instanceof AdminProblem && err.status === 429) {
        const wait = err.retryAfterSeconds > 0 ? ` Retry in ${err.retryAfterSeconds}s.` : '';
        setMessageFeedback({
          phase: 'retryable',
          kind,
          idempotencyKey,
          message: `Too many message requests. Try again later.${wait}`,
          isAlert: true,
        });
        return;
      }
      if (err instanceof AdminProblem && err.status === 404) {
        clearMatchedAndDraft();
        setLookupError('No account matches that email or account ID.');
        return;
      }
      if (err instanceof AdminProblem && err.status === 409 && err.code === 'message_not_eligible') {
        setMessageFeedback({
          phase: 'retryable',
          kind,
          idempotencyKey,
          message: 'This support action is no longer eligible for the account.',
          isAlert: true,
        });
        return;
      }
      setMessageFeedback({
        phase: 'retryable',
        kind,
        idempotencyKey,
        message: 'We couldn’t confirm the email request',
        isAlert: true,
      });
    }
  }

  const actionKind = matchedAccount ? eligibleMessageKind(matchedAccount) : null;

  return (
    <div className="admin-support-column">
      <section className="admin-panel" aria-label="Driver account lookup">
        <form onSubmit={(e) => void handleLookupSubmit(e)} noValidate>
          <label htmlFor={inputId}>Registered email or account ID</label>
          <p id={hintId} className="admin-muted">
            Enter the full registered email or account ID.
          </p>
          <div className="admin-support-search-row">
            <input
              id={inputId}
              type="text"
              value={query}
              onChange={(e) => handleQueryChange(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={lookupError ? 'true' : undefined}
              aria-describedby={lookupError ? `${hintId} ${errorId}` : hintId}
            />
            <button type="submit" className="admin-btn" disabled={lookingUp}>
              Find account
            </button>
          </div>
          {lookingUp && (
            <p className="admin-muted" role="status" aria-live="polite">
              Searching…
            </p>
          )}
          {lookupError && (
            <p id={errorId} className="admin-error" role="alert">
              {lookupError}
            </p>
          )}
        </form>
      </section>

      {matchedAccount && (
        <section className="admin-panel" aria-label="Account record">
          <h2>Account record</h2>
          <dl className="admin-support-dl">
            <div className="admin-support-dl-row">
              <dt>Account ID</dt>
              <dd className="admin-mono admin-support-selectable">{matchedAccount.accountId}</dd>
            </div>
            <div className="admin-support-dl-row">
              <dt>Registered email</dt>
              <dd className="admin-support-selectable">{matchedAccount.registeredEmail}</dd>
            </div>
            <div className="admin-support-dl-row">
              <dt>Verification status</dt>
              <dd>{matchedAccount.verificationStatus === 'verified' ? 'Verified' : 'Unverified'}</dd>
            </div>
            <div className="admin-support-dl-row">
              <dt>Account status</dt>
              <dd>{matchedAccount.accountStatus === 'active' ? 'Active' : 'Restricted'}</dd>
            </div>
            <div className="admin-support-dl-row">
              <dt>Signup date</dt>
              <dd>{formatSignupDate(matchedAccount.signedUpAt)}</dd>
            </div>
          </dl>

          <hr className="admin-divider" />

          <div className="admin-support-actions" aria-label="Support actions">
            <h3>Support actions</h3>
            {actionKind === null ? (
              <p className="admin-muted">No support actions are available for this account.</p>
            ) : (
              <>
                <p className="admin-support-destination">
                  Registered destination: <strong className="admin-support-selectable">{matchedAccount.registeredEmail}</strong>
                </p>
                <div className="admin-actions">
                  <button
                    type="button"
                    className="admin-btn"
                    disabled={messageFeedback.phase === 'pending' || messageFeedback.phase === 'accepted'}
                    onClick={() => void sendSupportMessage(actionKind)}
                  >
                    {actionKind === 'verification' ? 'Request verification email' : 'Request recovery email'}
                  </button>
                  {messageFeedback.phase === 'retryable' && (
                    <button
                      type="button"
                      className="admin-btn admin-btn-secondary"
                      onClick={() =>
                        void sendSupportMessage(messageFeedback.kind, messageFeedback.idempotencyKey)
                      }
                    >
                      Retry request
                    </button>
                  )}
                </div>

                {messageFeedback.phase === 'pending' && (
                  <p className="admin-muted" role="status" aria-live="polite">
                    {messageFeedback.kind === 'verification'
                      ? 'Requesting verification email…'
                      : 'Requesting recovery email…'}
                  </p>
                )}
                {messageFeedback.phase === 'accepted' && (
                  <p className="admin-ok" role="status" aria-live="polite">
                    {messageFeedback.kind === 'verification'
                      ? 'Verification email request accepted'
                      : 'Recovery email request accepted'}
                  </p>
                )}
                {messageFeedback.phase === 'retryable' && (
                  <p className="admin-error" role={messageFeedback.isAlert ? 'alert' : 'status'}>
                    {messageFeedback.message}
                  </p>
                )}
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
