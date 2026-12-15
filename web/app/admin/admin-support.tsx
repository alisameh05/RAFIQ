'use client';

import Link from 'next/link';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import {
  APPROVED_LIFECYCLE_REASONS,
  type AdminEntry,
  AdminProblem,
  type AdminRequest,
  type SupportAccount,
  type SupportLifecycleAction,
  type SupportLifecycleRequest,
  type SupportMessageKind,
  type SupportMessageStatus,
} from './admin-contract';
import { AnimatedDialog, CompactArcLoader } from '../pen';
import { AdminStepUpForm } from './admin-mfa';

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

function isSupportAccount(value: unknown): value is SupportAccount {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.accountId === 'string' &&
    typeof candidate.registeredEmail === 'string' &&
    (candidate.verificationStatus === 'verified' || candidate.verificationStatus === 'unverified') &&
    (candidate.accountStatus === 'active' || candidate.accountStatus === 'restricted') &&
    typeof candidate.signedUpAt === 'string'
  );
}

function nextLifecycleAction(account: SupportAccount): SupportLifecycleAction {
  return account.accountStatus === 'active' ? 'suspend' : 'reinstate';
}

function makeIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function findReasonLabel(action: SupportLifecycleAction, reasonCode: string): string {
  return APPROVED_LIFECYCLE_REASONS[action].find((opt) => opt.code === reasonCode)?.label ?? reasonCode;
}

type LifecycleModalPhase = 'review' | 'verify' | 'confirm';

type LifecycleModalState = {
  accountId: string;
  registeredEmail: string;
  accountStatus: 'active' | 'restricted';
  action: SupportLifecycleAction;
  phase: LifecycleModalPhase;
  reasonCode: string;
  idempotencyKey: string;
  reviewError: string | null;
  verifyNotice: string | null;
  commitError: string | null;
  commitPending: boolean;
  verifyingMfa: boolean;
};

type MessageFeedback =
  | { phase: 'idle' }
  | { phase: 'pending'; kind: SupportMessageKind; idempotencyKey: string }
  | { phase: 'accepted'; kind: SupportMessageKind }
  | { phase: 'retryable'; kind: SupportMessageKind; idempotencyKey: string; message: string; isAlert: boolean };

export function AdminSupportPanel({
  request,
  canSuspend = false,
  onRefreshAuthority,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  canSuspend?: boolean;
  onRefreshAuthority?: () => void;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const [query, setQuery] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [matchedAccount, setMatchedAccount] = useState<SupportAccount | null>(null);
  const [messageFeedback, setMessageFeedback] = useState<MessageFeedback>({ phase: 'idle' });
  const [lifecycleModal, setLifecycleModal] = useState<LifecycleModalState | null>(null);
  const [lifecycleSuccess, setLifecycleSuccess] = useState<string | null>(null);
  const [lifecycleNotice, setLifecycleNotice] = useState<string | null>(null);

  const lookupSeqRef = useRef(0);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const messageAbortRef = useRef<AbortController | null>(null);
  const lifecycleAbortRef = useRef<AbortController | null>(null);
  const authorityCheckAbortRef = useRef<AbortController | null>(null);

  const lookupInputRef = useRef<HTMLInputElement>(null);
  const supportActionsHeadingRef = useRef<HTMLHeadingElement>(null);
  const lifecycleTriggerRef = useRef<HTMLButtonElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const modalHeadingRef = useRef<HTMLHeadingElement>(null);
  const reasonSelectRef = useRef<HTMLSelectElement>(null);

  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const modalHeadingId = useId();
  const modalDescId = useId();
  const reasonSelectId = useId();
  const reasonErrorId = useId();

  useEffect(() => {
    return () => {
      lookupAbortRef.current?.abort();
      messageAbortRef.current?.abort();
      lifecycleAbortRef.current?.abort();
      authorityCheckAbortRef.current?.abort();
    };
  }, []);

  function dismissPrivilegedDialogForPermissionLoss() {
    lifecycleAbortRef.current?.abort();
    lifecycleAbortRef.current = null;
    setLifecycleModal(null);
    setLifecycleNotice('Your suspension permission was removed. Account support tools remain available.');
    window.requestAnimationFrame(() => supportActionsHeadingRef.current?.focus());
  }

  function handleAccountUnavailable() {
    clearMatchedAndDraft();
    setLookupError('No account matches that email or account ID.');
    window.requestAnimationFrame(() => lookupInputRef.current?.focus());
  }

  useEffect(() => {
    if (!canSuspend && lifecycleModal) {
      dismissPrivilegedDialogForPermissionLoss();
    }
  }, [canSuspend, lifecycleModal]);

  const modalOpen = Boolean(lifecycleModal);
  const modalPhase = lifecycleModal?.phase;

  useEffect(() => {
    if (!modalOpen) return;
    const raf = window.requestAnimationFrame(() => {
      modalHeadingRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [modalOpen, modalPhase]);

  useEffect(() => {
    if (!lifecycleModal) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!lifecycleModal) return;
      if (event.key === 'Escape') {
        if (lifecycleModal.commitPending || lifecycleModal.verifyingMfa) return;
        event.preventDefault();
        closeLifecycleModal(true);
        return;
      }
      if (event.key === 'Tab' && modalRef.current) {
        const focusables = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.getClientRects().length > 0);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (active === first || active === modalHeadingRef.current || !modalRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !modalRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [lifecycleModal]);

  function clearMatchedAndDraft() {
    lookupSeqRef.current += 1;
    lookupAbortRef.current?.abort();
    lookupAbortRef.current = null;
    messageAbortRef.current?.abort();
    messageAbortRef.current = null;
    lifecycleAbortRef.current?.abort();
    lifecycleAbortRef.current = null;
    setLookingUp(false);
    setLookupError(null);
    setMatchedAccount(null);
    setMessageFeedback({ phase: 'idle' });
    setLifecycleModal(null);
    setLifecycleSuccess(null);
    setLifecycleNotice(null);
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
      preservedKey ?? makeIdempotencyKey('msg');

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

  function closeLifecycleModal(restoreFocus = true) {
    lifecycleAbortRef.current?.abort();
    lifecycleAbortRef.current = null;
    setLifecycleModal(null);
    if (restoreFocus) {
      window.requestAnimationFrame(() => lifecycleTriggerRef.current?.focus());
    }
  }

  function openLifecycleModal(action: SupportLifecycleAction) {
    if (!matchedAccount || !canSuspend) return;
    setLifecycleSuccess(null);
    setLifecycleNotice(null);
    setLifecycleModal({
      accountId: matchedAccount.accountId,
      registeredEmail: matchedAccount.registeredEmail,
      accountStatus: matchedAccount.accountStatus,
      action,
      phase: 'review',
      reasonCode: '',
      idempotencyKey: makeIdempotencyKey('life'),
      reviewError: null,
      verifyNotice: null,
      commitError: null,
      commitPending: false,
      verifyingMfa: false,
    });
  }

  function handleContinueToVerify(event: FormEvent) {
    event.preventDefault();
    if (!lifecycleModal) return;
    const valid = APPROVED_LIFECYCLE_REASONS[lifecycleModal.action].some(
      (opt) => opt.code === lifecycleModal.reasonCode,
    );
    if (!valid) {
      setLifecycleModal((prev) =>
        prev
          ? {
              ...prev,
              reviewError: 'Select an approved reason before continuing.',
            }
          : null,
      );
      reasonSelectRef.current?.focus();
      return;
    }
    setLifecycleModal((prev) =>
      prev
        ? {
            ...prev,
            phase: 'verify',
            reviewError: null,
            verifyNotice: null,
            commitError: null,
          }
        : null,
    );
  }

  async function refreshAccountRecord(accountId: string, controller: AbortController): Promise<SupportAccount | null> {
    try {
      const { data } = await request<SupportAccount>(
        '/support/accounts/lookup',
        controller.signal,
        'POST',
        { accountId },
      );
      return data;
    } catch (lookupErr) {
      if (handleAuthorityError(lookupErr)) return null;
      if (lookupErr instanceof AdminProblem && lookupErr.status === 404) {
        handleAccountUnavailable();
      }
      return null;
    }
  }

  async function handleSuspensionPermissionCheck(fallbackErr: AdminProblem) {
    const controller = new AbortController();
    authorityCheckAbortRef.current?.abort();
    authorityCheckAbortRef.current = controller;
    try {
      const { data } = await request<AdminEntry>('/entry', controller.signal);
      if (controller.signal.aborted) return;
      if (
        data.state === 'active' &&
        (data.role === 'owner' || data.permissions.includes('accountSupport'))
      ) {
        if (!data.permissions.includes('suspension') && data.role !== 'owner') {
          dismissPrivilegedDialogForPermissionLoss();
          onRefreshAuthority?.();
          return;
        }
      }
    } catch (entryErr) {
      if (controller.signal.aborted) return;
      if (handleAuthorityError(entryErr)) return;
    }
    handleAuthorityError(fallbackErr);
  }

  async function submitLifecycleCommit() {
    if (!lifecycleModal || lifecycleModal.commitPending) return;
    const snapshot = lifecycleModal;
    const controller = new AbortController();
    lifecycleAbortRef.current?.abort();
    lifecycleAbortRef.current = controller;

    setLifecycleModal((prev) =>
      prev ? { ...prev, commitPending: true, commitError: null } : null,
    );

    const payload: SupportLifecycleRequest = {
      action: snapshot.action,
      reasonCode: snapshot.reasonCode,
    };

    try {
      const { data } = await request<SupportAccount>(
        `/support/accounts/${snapshot.accountId}/status`,
        controller.signal,
        'PUT',
        payload,
        { 'Idempotency-Key': snapshot.idempotencyKey },
      );
      if (controller.signal.aborted) return;
      setMatchedAccount(data);
      setMessageFeedback({ phase: 'idle' });
      setLifecycleModal(null);
      setLifecycleSuccess(snapshot.action === 'suspend' ? 'Account suspended' : 'Account reinstated');
      setLifecycleNotice(null);
      window.requestAnimationFrame(() => lifecycleTriggerRef.current?.focus());
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;

      if (err instanceof AdminProblem && err.status === 403 && err.code === 'fresh_mfa_required') {
        setLifecycleModal((prev) =>
          prev
            ? {
                ...prev,
                commitPending: false,
                phase: 'verify',
                commitError: null,
                verifyNotice: 'Verify your authenticator code to confirm this account change.',
              }
            : null,
        );
        return;
      }

      if (err instanceof AdminProblem && err.status === 403 && err.code === 'insufficient_admin_permissions') {
        setLifecycleModal((prev) => (prev ? { ...prev, commitPending: false } : null));
        await handleSuspensionPermissionCheck(err);
        return;
      }

      if (handleAuthorityError(err)) return;

      if (err instanceof AdminProblem && err.status === 404) {
        handleAccountUnavailable();
        return;
      }

      if (err instanceof AdminProblem && err.status === 409) {
        const updated = isSupportAccount(err.current)
          ? err.current
          : await refreshAccountRecord(snapshot.accountId, controller);
        if (controller.signal.aborted) return;
        if (updated) {
          setMatchedAccount(updated);
          const refreshedAction = nextLifecycleAction(updated);
          setLifecycleModal({
            accountId: updated.accountId,
            registeredEmail: updated.registeredEmail,
            accountStatus: updated.accountStatus,
            action: refreshedAction,
            phase: 'review',
            reasonCode: '',
            idempotencyKey: makeIdempotencyKey('life'),
            reviewError:
              'Account status changed while you were working. Review the updated status and select a reason before continuing.',
            verifyNotice: null,
            commitError: null,
            commitPending: false,
            verifyingMfa: false,
          });
        } else {
          setLifecycleModal((prev) =>
            prev ? { ...prev, commitPending: false, commitError: err.title } : null,
          );
        }
        return;
      }

      if (err instanceof AdminProblem && err.status === 422) {
        setLifecycleModal((prev) =>
          prev
            ? {
                ...prev,
                commitPending: false,
                phase: 'review',
                reasonCode: '',
                idempotencyKey: makeIdempotencyKey('life'),
                reviewError: 'Select an approved reason from the catalog before continuing.',
              }
            : null,
        );
        return;
      }

      if (err instanceof AdminProblem && err.status === 429) {
        const wait = err.retryAfterSeconds > 0 ? ` Retry in ${err.retryAfterSeconds}s.` : '';
        setLifecycleModal((prev) =>
          prev
            ? {
                ...prev,
                commitPending: false,
                commitError: `Too many confirmation attempts. Try again shortly.${wait}`,
              }
            : null,
        );
        return;
      }

      setLifecycleModal((prev) =>
        prev
          ? {
              ...prev,
              commitPending: false,
              commitError:
                'We couldn’t confirm the account change. Retry safely — your verification and confirmation key remain intact.',
            }
          : null,
      );
    }
  }

  const actionKind = matchedAccount ? eligibleMessageKind(matchedAccount) : null;
  const lifecycleAction = matchedAccount && canSuspend ? nextLifecycleAction(matchedAccount) : null;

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
              ref={lookupInputRef}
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
              {lookingUp && <CompactArcLoader decorative />} Find account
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
            <h3 ref={supportActionsHeadingRef} tabIndex={-1}>
              Support actions
            </h3>
            {actionKind === null && lifecycleAction === null && (
              <p className="admin-muted">No support actions are available for this account.</p>
            )}
            {actionKind !== null && (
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

            {lifecycleAction !== null && (
              <div className="admin-support-lifecycle-block">
                <div className="admin-actions">
                  <button
                    ref={lifecycleTriggerRef}
                    type="button"
                    className={
                      lifecycleAction === 'suspend' ? 'admin-btn admin-btn-danger' : 'admin-btn'
                    }
                    onClick={() => openLifecycleModal(lifecycleAction)}
                  >
                    {lifecycleAction === 'suspend' ? 'Suspend account' : 'Reinstate account'}
                  </button>
                </div>
              </div>
            )}

            {lifecycleSuccess && (
              <p className="admin-ok" role="status" aria-live="polite">
                {lifecycleSuccess}
              </p>
            )}
            {lifecycleNotice && (
              <p className="admin-error" role="alert">
                {lifecycleNotice}
              </p>
            )}
          </div>
        </section>
      )}

      {lifecycleModal && (
        <div className="admin-modal-backdrop">
          <AnimatedDialog
            ref={modalRef}
            className="admin-panel admin-modal admin-step-dialog rafiq-theme"
            aria-labelledby={modalHeadingId}
            aria-describedby={modalDescId}
          >
            <h2 id={modalHeadingId} ref={modalHeadingRef} tabIndex={-1}>
              {lifecycleModal.action === 'suspend' ? 'Suspend account?' : 'Reinstate account?'}
            </h2>

            <dl className="admin-support-dl admin-modal-target">
              <div className="admin-support-dl-row">
                <dt>Registered email</dt>
                <dd className="admin-support-selectable">{lifecycleModal.registeredEmail}</dd>
              </div>
              <div className="admin-support-dl-row">
                <dt>Account ID</dt>
                <dd className="admin-mono admin-support-selectable">{lifecycleModal.accountId}</dd>
              </div>
            </dl>

            <p id={modalDescId} className="admin-muted">
              {lifecycleModal.action === 'suspend'
                ? 'This removes hosted access immediately, stops sync, and invalidates existing hosted sessions and grants. A monitoring session already running offline keeps its local warnings within its existing limits.'
                : 'The driver must sign in again to regain eligible hosted access and sync. Reconnecting an MCP client requires fresh consent.'}
            </p>

            {lifecycleModal.phase === 'review' && (
              <form className="admin-form" onSubmit={handleContinueToVerify} noValidate>
                <label htmlFor={reasonSelectId}>Reason</label>
                <select
                  ref={reasonSelectRef}
                  id={reasonSelectId}
                  value={lifecycleModal.reasonCode}
                  onChange={(e) =>
                    setLifecycleModal((prev) =>
                      prev ? { ...prev, reasonCode: e.target.value, reviewError: null } : null,
                    )
                  }
                  aria-invalid={lifecycleModal.reviewError ? 'true' : undefined}
                  aria-describedby={lifecycleModal.reviewError ? reasonErrorId : undefined}
                >
                  <option value="">Select a reason.</option>
                  {APPROVED_LIFECYCLE_REASONS[lifecycleModal.action].map((opt) => (
                    <option key={opt.code} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                {lifecycleModal.reviewError && (
                  <p id={reasonErrorId} className="admin-error" role="alert">
                    {lifecycleModal.reviewError}
                  </p>
                )}
                <div className="admin-actions">
                  <button
                    type="submit"
                    className={
                      lifecycleModal.action === 'suspend' ? 'admin-btn admin-btn-danger' : 'admin-btn'
                    }
                  >
                    Continue to verification
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    onClick={() => closeLifecycleModal(true)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {lifecycleModal.phase === 'verify' && (
              <div className="admin-modal-step">
                <p className="admin-support-reason-summary">
                  Reason: <strong>{findReasonLabel(lifecycleModal.action, lifecycleModal.reasonCode)}</strong>
                </p>
                {lifecycleModal.verifyNotice && (
                  <p className="admin-error" role="alert">
                    {lifecycleModal.verifyNotice}
                  </p>
                )}
                <AdminStepUpForm
                  request={request}
                  autoFocusInput={false}
                  submitLabel="Verify to continue"
                  verifyingLabel="Verifying…"
                  invalidCodeMessage="That code couldn’t be verified. Enter a new code from your authenticator app."
                  onVerified={() =>
                    setLifecycleModal((prev) =>
                      prev
                        ? {
                            ...prev,
                            phase: 'confirm',
                            verifyingMfa: false,
                            verifyNotice: null,
                            commitError: null,
                          }
                        : null,
                    )
                  }
                  onCancel={() => closeLifecycleModal(true)}
                  onRevoked={() => {
                    setQuery('');
                    clearMatchedAndDraft();
                    onRevoked();
                  }}
                  onAuthorityLost={(err) => {
                    if (err.code === 'insufficient_admin_permissions') {
                      setLifecycleModal((prev) => (prev ? { ...prev, verifyingMfa: false } : null));
                      void handleSuspensionPermissionCheck(err);
                      return;
                    }
                    handleAuthorityError(err);
                  }}
                  onVerifyingChange={(verifying) =>
                    setLifecycleModal((prev) => (prev ? { ...prev, verifyingMfa: verifying } : null))
                  }
                />
                <p className="admin-muted">
                  <Link href="/admin/recovery">Can’t use your authenticator?</Link>
                </p>
              </div>
            )}

            {lifecycleModal.phase === 'confirm' && (
              <div className="admin-modal-step">
                <p className="admin-support-reason-summary">
                  Reason: <strong>{findReasonLabel(lifecycleModal.action, lifecycleModal.reasonCode)}</strong>
                </p>
                <p className="admin-ok" role="status">
                  Identity verified
                </p>
                {lifecycleModal.commitError && (
                  <p className="admin-error" role="alert">
                    {lifecycleModal.commitError}
                  </p>
                )}
                <div className="admin-actions">
                  <button
                    type="button"
                    className={
                      lifecycleModal.action === 'suspend' ? 'admin-btn admin-btn-danger' : 'admin-btn'
                    }
                    disabled={lifecycleModal.commitPending}
                    onClick={() => void submitLifecycleCommit()}
                  >
                    {lifecycleModal.commitPending && <CompactArcLoader decorative />}
                    {lifecycleModal.action === 'suspend'
                      ? lifecycleModal.commitPending
                        ? 'Suspending account…'
                        : 'Suspend account'
                      : lifecycleModal.commitPending
                        ? 'Reinstating account…'
                        : 'Reinstate account'}
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    disabled={lifecycleModal.commitPending}
                    onClick={() => closeLifecycleModal(true)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </AnimatedDialog>
        </div>
      )}
    </div>
  );
}
