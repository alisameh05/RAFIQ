'use client';

import { motion, useReducedMotion } from 'motion/react';
import { Fragment, type FormEvent, type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  adminPermissionLabels,
  AdminProblem,
  type AdminInvite,
  type AdminPermission,
  type AdminRequest,
  type AdminRole,
  type StaffPage,
  type StaffPrincipal,
} from './admin-contract';
import { AnimatedDialog, CompactArcLoader, FaceScannerLoader, StaggerList } from '../pen';
import { AdminStepUpForm } from './admin-mfa';

const ALL_PERMS: AdminPermission[] = ['viewMetrics', 'accountSupport', 'suspension'];

const PERM_HELP: Record<AdminPermission, string> = {
  viewMetrics: 'View Service Health, Release Readiness and approved Adoption aggregates.',
  accountSupport: 'Find an exact driver account and request eligible verification or recovery messages.',
  suspension: 'Suspend and reinstate driver accounts with fresh verification. Suspend and reinstate require Account support as well as Suspension.',
};

const ROLE_LABELS: Record<AdminRole, string> = {
  owner: 'Owner',
  staff: 'Staff',
};

const STATE_LABELS: Record<StaffPrincipal['state'], string> = {
  active: 'Active',
  enrollmentRequired: 'Enrollment required',
  revoked: 'Access revoked',
};

function isActingAuthorityLoss(err: unknown): err is AdminProblem {
  return (
    err instanceof AdminProblem &&
    err.status === 403 &&
    ['staff_access_revoked', 'staff_access_required', 'owner_required'].includes(err.code)
  );
}

function formatPermissionsList(perms: AdminPermission[]): string {
  if (!perms.length) return 'None';
  return perms.map((p) => adminPermissionLabels[p]).join(', ');
}

function formatAbsoluteExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

function VerifiedBadge() {
  const reducedMotion = useReducedMotion();
  if (reducedMotion) {
    return (
      <span className="admin-verified-icon" aria-hidden="true">
        ✓
      </span>
    );
  }
  return (
    <motion.span
      className="admin-verified-icon"
      aria-hidden="true"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.12, ease: 'easeOut' }}
    >
      ✓
    </motion.span>
  );
}

type ConfirmKind =
  | { kind: 'permissions'; target: StaffPrincipal; draftPerms: AdminPermission[] }
  | { kind: 'role'; target: StaffPrincipal; nextRole: AdminRole }
  | { kind: 'revoke'; target: StaffPrincipal }
  | { kind: 'resetMfa'; target: StaffPrincipal };

function useDialogFocusTrap(
  open: boolean,
  committing: boolean,
  onClose: () => void,
  headingRef: React.RefObject<HTMLHeadingElement | null>,
  dialogRef: React.RefObject<HTMLDivElement | null>,
  triggerRef: React.RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (open) headingRef.current?.focus();
  }, [open, headingRef]);

  const handleClose = useCallback(() => {
    onClose();
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, [onClose, triggerRef]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape' && !committing) {
        event.preventDefault();
        handleClose();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusables = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [committing, dialogRef, handleClose],
  );

  return { handleClose, onKeyDown };
}

export function AdminStaffAccessPanel({
  request,
  currentAdminId,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  currentAdminId: string;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const [items, setItems] = useState<StaffPrincipal[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [readError, setReadError] = useState('');
  const [staleRead, setStaleRead] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  // Inline editor state (single open editor at a time)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftPerms, setDraftPerms] = useState<AdminPermission[]>([]);

  // Invite dialog state
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invitePhase, setInvitePhase] = useState<'review' | 'verify' | 'confirm' | 'receipt'>('review');
  const [inviteEmail, setInviteEmail] = useState('');
  const [invitePerms, setInvitePerms] = useState<AdminPermission[]>(['accountSupport']);
  const [inviteError, setInviteError] = useState('');
  const [inviteCommitting, setInviteCommitting] = useState(false);
  const [inviteReceipt, setInviteReceipt] = useState<AdminInvite | null>(null);
  const [inviteExpired, setInviteExpired] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');

  // Mutation confirmation dialog state
  const [confirmOp, setConfirmOp] = useState<ConfirmKind | null>(null);
  const [confirmPhase, setConfirmPhase] = useState<'verify' | 'confirm' | 'conflict' | 'lastOwner' | 'uncertain'>('verify');
  const [confirmError, setConfirmError] = useState('');
  const [confirmCommitting, setConfirmCommitting] = useState(false);
  const [conflictCurrent, setConflictCurrent] = useState<StaffPrincipal | null>(null);

  const inviteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const inviteDialogRef = useRef<HTMLDivElement>(null);
  const inviteHeadingRef = useRef<HTMLHeadingElement>(null);

  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  const confirmHeadingRef = useRef<HTMLHeadingElement>(null);

  const loadControllerRef = useRef<AbortController | null>(null);

  const clearAllProtected = useCallback(() => {
    loadControllerRef.current?.abort();
    setItems([]);
    setNextCursor(null);
    setEditingId(null);
    setInviteOpen(false);
    setInviteReceipt(null);
    setConfirmOp(null);
    setConflictCurrent(null);
  }, []);

  const handleAuthFailure = useCallback(
    (code: string) => {
      clearAllProtected();
      if (code === 'owner_required') {
        onAuthorityLost();
      } else {
        onRevoked();
      }
    },
    [clearAllProtected, onAuthorityLost, onRevoked],
  );

  const loadRoster = useCallback(
    async (cursor?: string | null) => {
      const controller = new AbortController();
      loadControllerRef.current?.abort();
      loadControllerRef.current = controller;
      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setReadError('');
      try {
        const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        const res = await request<StaffPage>(`/staff${qs}`, controller.signal);
        if (controller.signal.aborted) return;
        setStaleRead(false);
        setItems((prev) => (cursor ? [...prev, ...res.data.items] : res.data.items));
        setNextCursor(res.data.nextCursor);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isActingAuthorityLoss(err)) {
          handleAuthFailure(err.code);
          return;
        }
        setStaleRead(items.length > 0);
        setReadError('Couldn’t load administrators.');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [handleAuthFailure, items.length, request],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadControllerRef.current = controller;
    void (async () => {
      try {
        const res = await request<StaffPage>('/staff', controller.signal);
        if (controller.signal.aborted) return;
        setStaleRead(false);
        setItems(res.data.items);
        setNextCursor(res.data.nextCursor);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isActingAuthorityLoss(err)) {
          handleAuthFailure(err.code);
          return;
        }
        setReadError('Couldn’t load administrators.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Teardown invitation receipt on expiry
  useEffect(() => {
    if (!inviteOpen || invitePhase !== 'receipt' || !inviteReceipt) return;
    const ms = Date.parse(inviteReceipt.expiresAt) - Date.now();
    if (!Number.isFinite(ms)) return;
    const timer = window.setTimeout(() => {
      setInviteExpired(true);
      setInviteReceipt(null);
    }, Math.max(0, ms));
    return () => window.clearTimeout(timer);
  }, [inviteOpen, invitePhase, inviteReceipt]);

  const closeInviteModal = useCallback(() => {
    setInviteOpen(false);
    setInviteError('');
    setInviteReceipt(null);
    setInviteExpired(false);
    setCopyStatus('');
  }, []);

  const inviteTrap = useDialogFocusTrap(
    inviteOpen,
    inviteCommitting,
    closeInviteModal,
    inviteHeadingRef,
    inviteDialogRef,
    inviteTriggerRef,
  );

  const closeConfirmModal = useCallback(() => {
    setConfirmOp(null);
    setConfirmError('');
    setConflictCurrent(null);
  }, []);

  const confirmTrap = useDialogFocusTrap(
    Boolean(confirmOp),
    confirmCommitting,
    closeConfirmModal,
    confirmHeadingRef,
    confirmDialogRef,
    confirmTriggerRef,
  );

  useEffect(() => {
    if (inviteOpen) inviteHeadingRef.current?.focus();
  }, [inviteOpen, invitePhase]);

  useEffect(() => {
    if (confirmOp) confirmHeadingRef.current?.focus();
  }, [confirmOp, confirmPhase]);

  const activeOwnerCount = items.filter((i) => i.role === 'owner' && i.state === 'active').length;
  const staffCount = items.filter((i) => i.role === 'staff').length;

  function openEditor(principal: StaffPrincipal) {
    if (editingId === principal.adminId) {
      setEditingId(null);
      return;
    }
    setEditingId(principal.adminId);
    setDraftPerms([...principal.permissions]);
  }

  function startConfirm(op: ConfirmKind, trigger: HTMLElement) {
    confirmTriggerRef.current = trigger;
    setConfirmOp(op);
    setConfirmPhase('verify');
    setConfirmError('');
    setConflictCurrent(null);
  }

  function submitInviteReview(event: FormEvent) {
    event.preventDefault();
    const trimmed = inviteEmail.trim().toLowerCase();
    if (!/^[^@\s]{1,64}@[^@\s.]{1,189}(?:\.[^@\s.]{1,63})+$/.test(trimmed)) {
      setInviteError('Enter a valid registered email address.');
      return;
    }
    setInviteError('');
    setInvitePhase('verify');
  }

  async function commitInvite() {
    if (inviteCommitting) return;
    setInviteCommitting(true);
    setInviteError('');
    const controller = new AbortController();
    try {
      const res = await request<AdminInvite>('/invitations', controller.signal, 'POST', {
        registeredEmail: inviteEmail.trim().toLowerCase(),
        permissions: invitePerms,
      });
      if (controller.signal.aborted) return;
      setInviteReceipt(res.data);
      setInviteExpired(false);
      setInvitePhase('receipt');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (isActingAuthorityLoss(err)) {
        handleAuthFailure(err.code);
        return;
      }
      if (err instanceof AdminProblem) {
        if (err.code === 'fresh_mfa_required') {
          setInvitePhase('verify');
          setInviteError('Verify again to continue');
          return;
        }
        setInviteError(err.title);
      } else {
        setInviteError('Couldn’t confirm the result. Check administrator status before trying again.');
      }
    } finally {
      setInviteCommitting(false);
    }
  }

  async function copyInviteLink() {
    if (!inviteReceipt) return;
    const fullUrl =
      typeof window !== 'undefined' ? `${window.location.origin}${inviteReceipt.invitationPath}` : inviteReceipt.invitationPath;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopyStatus('Invitation link copied.');
    } catch {
      setCopyStatus('Copy failed. Select the link above and copy it manually.');
    }
  }

  async function commitOperation() {
    if (!confirmOp || confirmCommitting) return;
    setConfirmCommitting(true);
    setConfirmError('');
    const controller = new AbortController();
    try {
      if (confirmOp.kind === 'resetMfa') {
        await request(`/staff/${confirmOp.target.adminId}/mfa/reset`, controller.signal, 'POST');
        if (controller.signal.aborted) return;
        setItems((prev) =>
          prev.map((row) =>
            row.adminId === confirmOp.target.adminId ? { ...row, state: 'enrollmentRequired' } : row,
          ),
        );
        setAnnouncement(`Authenticator reset for ${confirmOp.target.adminId}.`);
        setEditingId(null);
        confirmTrap.handleClose();
        void loadRoster();
        return;
      }

      const nextRole: AdminRole =
        confirmOp.kind === 'role' ? confirmOp.nextRole : confirmOp.target.role;
      const nextPerms: AdminPermission[] =
        confirmOp.kind === 'permissions' ? confirmOp.draftPerms : confirmOp.target.permissions;
      const enabled = confirmOp.kind !== 'revoke';

      const res = await request<StaffPrincipal>(
        `/staff/${confirmOp.target.adminId}/access`,
        controller.signal,
        'PUT',
        {
          role: nextRole,
          permissions: nextPerms,
          enabled,
          ...(confirmOp.target.version !== undefined ? { expectedVersion: confirmOp.target.version } : {}),
        },
      );
      if (controller.signal.aborted) return;

      setItems((prev) => prev.map((row) => (row.adminId === res.data.adminId ? res.data : row)));
      if (confirmOp.kind === 'permissions') {
        const removed = confirmOp.target.permissions.filter((p) => !nextPerms.includes(p));
        setAnnouncement(
          removed.length
            ? `Permissions updated. Removed ${removed.map((p) => adminPermissionLabels[p]).join(', ')}.`
            : 'Permissions updated.',
        );
      } else if (confirmOp.kind === 'revoke') {
        setAnnouncement(`Access revoked for ${res.data.adminId}.`);
      } else {
        setAnnouncement(`Role updated to ${ROLE_LABELS[res.data.role]}.`);
      }

      if (res.data.adminId === currentAdminId && (res.data.state === 'revoked' || res.data.role !== 'owner')) {
        handleAuthFailure(res.data.state === 'revoked' ? 'staff_access_revoked' : 'owner_required');
        return;
      }

      setEditingId(null);
      confirmTrap.handleClose();
    } catch (err) {
      if (controller.signal.aborted) return;
      if (isActingAuthorityLoss(err)) {
        handleAuthFailure(err.code);
        return;
      }
      if (err instanceof AdminProblem) {
        if (err.code === 'fresh_mfa_required') {
          setConfirmPhase('verify');
          setConfirmError('Verify again to continue');
          return;
        }
        if (err.code === 'staff_access_conflict') {
          const current = (err.current as StaffPrincipal | undefined) ?? null;
          setConflictCurrent(current);
          setConfirmPhase('conflict');
          return;
        }
        if (err.code === 'last_owner_required') {
          setConfirmPhase('lastOwner');
          void loadRoster();
          return;
        }
        if (err.code === 'target_unavailable' || err.code === 'resource_unavailable') {
          setConfirmError('Administrator unavailable');
          void loadRoster();
          return;
        }
        setConfirmError(err.title);
      } else {
        setConfirmPhase('uncertain');
      }
    } finally {
      setConfirmCommitting(false);
    }
  }

  async function reloadAndReviewConflict() {
    if (!confirmOp) return;
    await loadRoster();
    if (conflictCurrent) {
      setDraftPerms([...conflictCurrent.permissions]);
      setConfirmOp((prev) => (prev ? { ...prev, target: conflictCurrent } : null));
    }
    setConfirmError('');
    setConfirmPhase('verify');
  }

  function renderEditor(principal: StaffPrincipal) {
    const isLastActiveOwner = principal.role === 'owner' && principal.state === 'active' && activeOwnerCount <= 1;
    const suspensionWithoutSupport = draftPerms.includes('suspension') && !draftPerms.includes('accountSupport');
    const removedSupportWithSuspension =
      principal.permissions.includes('accountSupport') &&
      !draftPerms.includes('accountSupport') &&
      draftPerms.includes('suspension');

    return (
      <div className="admin-inline-editor" aria-label={`Edit access for ${principal.adminId}`}>
        <p className="admin-mono">
          <strong>Admin ID:</strong> {principal.adminId}
        </p>
        <p className="admin-muted">
          Current role: {ROLE_LABELS[principal.role]} · Access: {STATE_LABELS[principal.state]}
        </p>
        <p className="admin-muted">
          Current grants:{' '}
          {principal.role === 'owner'
            ? `Included with Owner role${principal.permissions.length ? ` (Explicit: ${formatPermissionsList(principal.permissions)})` : ''}`
            : formatPermissionsList(principal.permissions)}
        </p>

        {principal.state !== 'revoked' && (
          <fieldset className="admin-fieldset">
            <legend>Permissions</legend>
            {ALL_PERMS.map((perm) => (
              <div key={perm} className="admin-perm-option">
                <label className="admin-checkbox-row">
                  <input
                    type="checkbox"
                    checked={draftPerms.includes(perm)}
                    onChange={() =>
                      setDraftPerms((prev) =>
                        prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
                      )
                    }
                  />
                  <span>{adminPermissionLabels[perm]}</span>
                </label>
                <p className="admin-muted">{PERM_HELP[perm]}</p>
              </div>
            ))}
            {suspensionWithoutSupport && (
              <p className="admin-notice" role="status">
                Assigned · Account support required to use
              </p>
            )}
            {removedSupportWithSuspension && (
              <p className="admin-notice" role="status">
                Removed · Account support — Suspend and reinstate will become unavailable.
              </p>
            )}
            <div className="admin-actions">
              <button
                type="button"
                className="admin-btn"
                onClick={(e) =>
                  startConfirm({ kind: 'permissions', target: principal, draftPerms: [...draftPerms] }, e.currentTarget)
                }
              >
                Review changes
              </button>
            </div>
          </fieldset>
        )}

        <div className="admin-editor-actions-group">
          {isLastActiveOwner && (
            <p className="admin-muted">At least one active Owner is required.</p>
          )}
          <div className="admin-actions">
            {principal.role === 'staff' && principal.state === 'active' && (
              <button
                type="button"
                className="admin-btn admin-btn-secondary"
                onClick={(e) =>
                  startConfirm({ kind: 'role', target: principal, nextRole: 'owner' }, e.currentTarget)
                }
              >
                Appoint Owner
              </button>
            )}
            {principal.role === 'owner' && principal.state === 'active' && (
              <button
                type="button"
                className="admin-btn admin-btn-secondary"
                disabled={isLastActiveOwner}
                onClick={(e) =>
                  startConfirm({ kind: 'role', target: principal, nextRole: 'staff' }, e.currentTarget)
                }
              >
                Change to Staff
              </button>
            )}
            {principal.state !== 'revoked' && (
              <button
                type="button"
                className="admin-btn admin-btn-secondary"
                disabled={isLastActiveOwner}
                onClick={(e) => startConfirm({ kind: 'revoke', target: principal }, e.currentTarget)}
              >
                Revoke admin access
              </button>
            )}
            {principal.adminId !== currentAdminId && principal.state !== 'revoked' && (
              <button
                type="button"
                className="admin-btn admin-btn-secondary"
                disabled={isLastActiveOwner}
                onClick={(e) => startConfirm({ kind: 'resetMfa', target: principal }, e.currentTarget)}
              >
                Reset authenticator
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <section aria-label="Staff Access management">
      <div className="admin-staff-toolbar">
        <h2>Administrators</h2>
        <button
          type="button"
          className="admin-btn"
          onClick={(e) => {
            inviteTriggerRef.current = e.currentTarget;
            setInviteEmail('');
            setInvitePerms(['accountSupport']);
            setInviteError('');
            setInviteReceipt(null);
            setInviteExpired(false);
            setCopyStatus('');
            setInvitePhase('review');
            setInviteOpen(true);
          }}
        >
          Invite staff
        </button>
      </div>

      <p className="admin-status" role="status">
        {loading ? <FaceScannerLoader label="Loading administrators…" /> : announcement}
      </p>

      {readError && (
        <div className="admin-panel" role="alert">
          <p>{readError}</p>
          <button type="button" className="admin-btn" onClick={() => void loadRoster()}>
            Retry
          </button>
        </div>
      )}

      {staleRead && <p className="admin-muted">Last loaded results</p>}

      {!loading && !readError && items.length === 0 && (
        <div className="admin-panel">
          <p>No administrators returned.</p>
          <button type="button" className="admin-btn" onClick={() => void loadRoster()}>
            Reload
          </button>
        </div>
      )}

      {items.length > 0 && (
        <>
          {staffCount === 0 && !loading && (
            <p className="admin-muted">No staff administrators yet.</p>
          )}
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th scope="col">Administrator</th>
                  <th scope="col">Role</th>
                  <th scope="col">Access</th>
                  <th scope="col">Assigned permissions</th>
                  <th scope="col">Manage</th>
                </tr>
              </thead>
              <StaggerList table>
                {items.map((principal) => {
                  const isOpen = editingId === principal.adminId;
                  const permText =
                    principal.role === 'owner'
                      ? `Included with Owner role${principal.permissions.length ? ` (${formatPermissionsList(principal.permissions)})` : ''}`
                      : principal.permissions.includes('suspension') && !principal.permissions.includes('accountSupport')
                        ? `${formatPermissionsList(principal.permissions)} · Account support required to use`
                        : formatPermissionsList(principal.permissions);

                  return (
                    <Fragment key={principal.adminId}>
                      <tr className={isOpen ? 'admin-row-expanded' : undefined}>
                        <td className="admin-mono" data-label="Administrator">
                          {principal.adminId}
                        </td>
                        <td data-label="Role">{ROLE_LABELS[principal.role]}</td>
                        <td data-label="Access">{STATE_LABELS[principal.state]}</td>
                        <td data-label="Assigned permissions">{permText}</td>
                        <td data-label="Manage">
                          <button
                            type="button"
                            className="admin-btn admin-btn-secondary"
                            disabled={staleRead}
                            aria-expanded={isOpen}
                            aria-label={`Manage access for ${principal.adminId}`}
                            onClick={() => openEditor(principal)}
                          >
                            Manage access
                          </button>
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="admin-editor-row">
                          <td colSpan={5}>{renderEditor(principal)}</td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </StaggerList>
            </table>
          </div>

          {nextCursor && (
            <div className="admin-actions">
              <button
                type="button"
                className="admin-btn admin-btn-secondary"
                disabled={loadingMore}
                onClick={() => void loadRoster(nextCursor)}
              >
                {loadingMore && <CompactArcLoader decorative />}
                {loadingMore ? 'Loading more…' : 'Load more'}
              </button>
            </div>
          )}
        </>
      )}

      {inviteOpen && (
        <div className="admin-dialog-backdrop">
          <AnimatedDialog
            ref={inviteDialogRef}
            aria-labelledby="admin-invite-dialog-title"
            className="admin-dialog admin-step-dialog rafiq-theme"
            onKeyDown={inviteTrap.onKeyDown}
          >
            <h2 id="admin-invite-dialog-title" ref={inviteHeadingRef} tabIndex={-1}>
              {invitePhase === 'receipt'
                ? inviteExpired
                  ? 'Invitation expired'
                  : 'Invitation created'
                : invitePhase === 'review'
                  ? 'Invite staff'
                  : 'Create staff invitation?'}
            </h2>

            {invitePhase === 'review' && (
              <form onSubmit={submitInviteReview}>
                <label htmlFor="invite-email-input">Registered email</label>
                <input
                  id="invite-email-input"
                  type="email"
                  value={inviteEmail}
                  onChange={(e) => {
                    setInviteEmail(e.target.value);
                    if (inviteError) setInviteError('');
                  }}
                  aria-invalid={Boolean(inviteError)}
                />
                {inviteError && (
                  <p className="admin-error" role="alert">
                    {inviteError}
                  </p>
                )}
                <fieldset>
                  <legend>Permissions</legend>
                  {ALL_PERMS.map((perm) => (
                    <div key={perm} className="admin-perm-option">
                      <label className="admin-checkbox-row">
                        <input
                          type="checkbox"
                          checked={invitePerms.includes(perm)}
                          onChange={() =>
                            setInvitePerms((prev) =>
                              prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
                            )
                          }
                        />
                        <span>{adminPermissionLabels[perm]}</span>
                      </label>
                      {perm === 'suspension' && (
                        <p className="admin-muted">Suspend and reinstate require Account support as well as Suspension.</p>
                      )}
                    </div>
                  ))}
                  {invitePerms.includes('suspension') && !invitePerms.includes('accountSupport') && (
                    <p className="admin-notice" role="status">
                      Assigned · Account support required to use
                    </p>
                  )}
                </fieldset>
                <div className="admin-actions">
                  <button type="submit" className="admin-btn">
                    Review invitation
                  </button>
                  <button type="button" className="admin-btn admin-btn-secondary" onClick={inviteTrap.handleClose}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {invitePhase === 'verify' && (
              <div>
                <p className="admin-muted">Action: Invite staff</p>
                <p className="admin-muted">Target: {inviteEmail.trim().toLowerCase()}</p>
                <p className="admin-muted">Permissions: {formatPermissionsList(invitePerms)}</p>
                <p className="admin-muted">
                  Consequence: Grants staff access once the invitee verifies their identity and authenticator. This link
                  is single-use and expires.
                </p>
                {inviteError && (
                  <p className="admin-error" role="alert">
                    {inviteError}
                  </p>
                )}
                <AdminStepUpForm
                  request={request}
                  onVerified={() => {
                    setInviteError('');
                    setInvitePhase('confirm');
                  }}
                  onCancel={inviteTrap.handleClose}
                  onRevoked={() => handleAuthFailure('staff_access_revoked')}
                />
              </div>
            )}

            {invitePhase === 'confirm' && (
              <div>
                <p className="admin-muted">Target: {inviteEmail.trim().toLowerCase()}</p>
                <p className="admin-muted">Permissions: {formatPermissionsList(invitePerms)}</p>
                <p className="admin-notice" role="status">
                  <VerifiedBadge /> Identity verified
                </p>
                {inviteError && (
                  <p className="admin-error" role="alert">
                    {inviteError}
                  </p>
                )}
                <div className="admin-actions">
                  <button
                    type="button"
                    className="admin-btn"
                    disabled={inviteCommitting}
                    onClick={() => void commitInvite()}
                  >
                    {inviteCommitting && <CompactArcLoader decorative />}
                    {inviteCommitting ? 'Creating invitation…' : 'Create invitation'}
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    disabled={inviteCommitting}
                    onClick={inviteTrap.handleClose}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {invitePhase === 'receipt' && (
              <div>
                {inviteExpired || !inviteReceipt ? (
                  <p role="alert">This invitation link has expired and has been cleared.</p>
                ) : (
                  <>
                    <p className="admin-panel admin-mono">
                      <code>{inviteReceipt.invitationPath}</code>
                    </p>
                    <p className="admin-muted">Expires: {formatAbsoluteExpiry(inviteReceipt.expiresAt)}</p>
                    <div className="admin-actions">
                      <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void copyInviteLink()}>
                        Copy invitation link
                      </button>
                    </div>
                    <p className="admin-status" role="status">
                      {copyStatus}
                    </p>
                  </>
                )}
                <div className="admin-actions">
                  <button type="button" className="admin-btn" onClick={inviteTrap.handleClose}>
                    Done
                  </button>
                </div>
              </div>
            )}
          </AnimatedDialog>
        </div>
      )}

      {confirmOp && (
        <div className="admin-dialog-backdrop">
          <AnimatedDialog
            ref={confirmDialogRef}
            aria-labelledby="admin-confirm-dialog-title"
            className="admin-dialog admin-step-dialog rafiq-theme"
            onKeyDown={confirmTrap.onKeyDown}
          >
            <h2 id="admin-confirm-dialog-title" ref={confirmHeadingRef} tabIndex={-1}>
              {confirmPhase === 'conflict'
                ? 'Permissions changed while you were editing'
                : confirmPhase === 'lastOwner'
                  ? 'This is the last active Owner'
                  : confirmPhase === 'uncertain'
                    ? 'Couldn’t confirm the result'
                    : confirmOp.kind === 'permissions'
                      ? 'Save permissions?'
                      : confirmOp.kind === 'revoke'
                        ? 'Revoke admin access?'
                        : confirmOp.kind === 'resetMfa'
                          ? 'Reset authenticator?'
                          : confirmOp.nextRole === 'owner'
                            ? 'Appoint Owner?'
                            : 'Change to Staff?'}
            </h2>

            {confirmPhase === 'conflict' && (
              <div>
                <p>Compare the current server state with your draft before reapplying changes.</p>
                <div className="admin-conflict-grid">
                  <div className="admin-panel">
                    <h3>Current permissions</h3>
                    <p className="admin-muted">
                      Role: {conflictCurrent ? ROLE_LABELS[conflictCurrent.role] : ROLE_LABELS[confirmOp.target.role]}
                    </p>
                    <p className="admin-muted">
                      Access: {conflictCurrent ? STATE_LABELS[conflictCurrent.state] : STATE_LABELS[confirmOp.target.state]}
                    </p>
                    <p>{conflictCurrent ? formatPermissionsList(conflictCurrent.permissions) : 'Unknown'}</p>
                  </div>
                  <div className="admin-panel">
                    <h3>Your draft</h3>
                    <p className="admin-muted">
                      Role:{' '}
                      {confirmOp.kind === 'role'
                        ? ROLE_LABELS[confirmOp.nextRole]
                        : ROLE_LABELS[confirmOp.target.role]}
                    </p>
                    <p>
                      {confirmOp.kind === 'permissions'
                        ? formatPermissionsList(confirmOp.draftPerms)
                        : formatPermissionsList(confirmOp.target.permissions)}
                    </p>
                  </div>
                </div>
                <div className="admin-actions">
                  <button type="button" className="admin-btn" onClick={() => void reloadAndReviewConflict()}>
                    Reload and review
                  </button>
                  <button type="button" className="admin-btn admin-btn-secondary" onClick={confirmTrap.handleClose}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {confirmPhase === 'lastOwner' && (
              <div>
                <p>At least one active Owner is required. Appoint another eligible MFA-protected administrator first.</p>
                <div className="admin-actions">
                  <button type="button" className="admin-btn" onClick={confirmTrap.handleClose}>
                    Back to staff access
                  </button>
                </div>
              </div>
            )}

            {confirmPhase === 'uncertain' && (
              <div>
                <p>We couldn’t confirm whether this change completed. Reload the roster before trying again.</p>
                <div className="admin-actions">
                  <button
                    type="button"
                    className="admin-btn"
                    onClick={() => {
                      void loadRoster();
                      confirmTrap.handleClose();
                    }}
                  >
                    Reload roster
                  </button>
                </div>
              </div>
            )}

            {(confirmPhase === 'verify' || confirmPhase === 'confirm') && (
              <div>
                <p className="admin-mono">
                  <strong>Target:</strong> {confirmOp.target.adminId}
                </p>
                {confirmOp.kind === 'permissions' && (
                  <PermissionChangeSummary current={confirmOp.target.permissions} draft={confirmOp.draftPerms} />
                )}
                {confirmOp.kind === 'revoke' && (
                  <p className="admin-muted">
                    Role: {ROLE_LABELS[confirmOp.target.role]}. Access to the internal dashboard ends immediately, including in open sessions.
                  </p>
                )}
                {confirmOp.kind === 'role' && confirmOp.nextRole === 'owner' && (
                  <p className="admin-muted">
                    Owner includes all dashboard permissions, Staff Access, and Audit.
                  </p>
                )}
                {confirmOp.kind === 'role' && confirmOp.nextRole === 'staff' && (
                  <p className="admin-muted">
                    Removes Owner privileges. Resulting Staff grants: {formatPermissionsList(confirmOp.target.permissions)}.
                  </p>
                )}
                {confirmOp.kind === 'resetMfa' && (
                  <p className="admin-muted">
                    Current admin sessions lose authority immediately. The administrator must sign in and enroll a new authenticator.
                  </p>
                )}

                {confirmError && (
                  <p className="admin-error" role="alert">
                    {confirmError}
                  </p>
                )}

                {confirmPhase === 'verify' ? (
                  <AdminStepUpForm
                    request={request}
                    onVerified={() => {
                      setConfirmError('');
                      setConfirmPhase('confirm');
                    }}
                    onCancel={confirmTrap.handleClose}
                    onRevoked={() => handleAuthFailure('staff_access_revoked')}
                  />
                ) : (
                  <div>
                    <p className="admin-notice" role="status">
                      <VerifiedBadge /> Identity verified
                    </p>
                    <div className="admin-actions">
                      <button
                        type="button"
                        className="admin-btn"
                        disabled={confirmCommitting}
                        onClick={() => void commitOperation()}
                      >
                        {confirmCommitting && <CompactArcLoader decorative />}
                        {confirmCommitting
                          ? 'Saving…'
                          : confirmOp.kind === 'permissions'
                            ? 'Save permissions'
                            : confirmOp.kind === 'revoke'
                              ? 'Revoke admin access'
                              : confirmOp.kind === 'resetMfa'
                                ? 'Reset authenticator'
                                : confirmOp.nextRole === 'owner'
                                  ? 'Appoint Owner'
                                  : 'Change to Staff'}
                      </button>
                      <button
                        type="button"
                        className="admin-btn admin-btn-secondary"
                        disabled={confirmCommitting}
                        onClick={confirmTrap.handleClose}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </AnimatedDialog>
        </div>
      )}
    </section>
  );
}

function PermissionChangeSummary({ current, draft }: { current: AdminPermission[]; draft: AdminPermission[] }) {
  const added = draft.filter(permission => !current.includes(permission));
  const removed = current.filter(permission => !draft.includes(permission));
  return (
    <section className="admin-panel" aria-label="Permission change summary">
      <p className="admin-tone-ok">Added: {formatPermissionsList(added)}</p>
      <p className="admin-tone-error">Removed: {formatPermissionsList(removed)}</p>
      {removed.length > 0 && <p className="admin-muted">Removed permissions end access immediately.</p>}
    </section>
  );
}
