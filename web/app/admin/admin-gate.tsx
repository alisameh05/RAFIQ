'use client';

import { useAuth, useClerk, useSignIn, useUser } from '@clerk/nextjs';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { clerkAction, useEntryRequest } from '../account-entry/request';
import { VerifyEmail } from '../account-entry/verify-email';
import {
  adminPermissionLabels,
  adminSectionTitles,
  AdminProblem,
  canAccessAdminSection,
  firstPermittedAdminSection,
  listenForAdminAccess,
  notifyAdminAccess,
  parseRetryAfterSeconds,
  type AdminEntry,
  type AdminInvite,
  type AdminPermission,
  type AdminRequest,
  type AdminRouteSection,
  type AdminSection,
  type AdminSessionContext,
} from './admin-contract';
import { AdminServiceHealthPanel } from './admin-health';
import { AdminChallengeFlow, AdminEnrollmentFlow, AdminStepUpForm } from './admin-mfa';
import { AdminReleaseReadinessPanel } from './admin-readiness';
import { AdminPreAuthShell, AdminWorkspaceShell } from './admin-shell';

type PreAuthMode =
  | 'loading'
  | 'signIn'
  | 'inviteChecking'
  | 'inviteEligible'
  | 'inviteAccepting'
  | 'inviteWrongAccount'
  | 'inviteUnavailable'
  | 'inviteFailed'
  | 'inviteAmbiguous'
  | 'noGrant'
  | 'revoked'
  | 'enrollment'
  | 'challenge'
  | 'recovery'
  | 'noPermittedViews'
  | 'sectionDenied'
  | 'workspace';

export function AdminGate({
  apiOrigin,
  requestedSection,
  invitationToken,
}: {
  apiOrigin: string | null;
  requestedSection?: AdminRouteSection;
  invitationToken?: string;
}) {
  const { isLoaded, userId, sessionId } = useAuth();
  if (!isLoaded) {
    return (
      <AdminPreAuthShell>
        <h1>RAFIQ Administration</h1>
        <p className="admin-status" role="status">
          Checking admin access…
        </p>
      </AdminPreAuthShell>
    );
  }
  if (!userId || !sessionId) {
    return <AdminSignedOutView invitationToken={invitationToken} />;
  }
  return (
    <AdminSignedInGate
      key={`${userId}:${sessionId}`}
      apiOrigin={apiOrigin}
      requestedSection={requestedSection}
      invitationToken={invitationToken}
    />
  );
}

function finalizeAdminSignIn(
  signIn: NonNullable<ReturnType<typeof useSignIn>['signIn']>,
  invitationToken?: string,
) {
  return clerkAction(
    signIn.finalize({
      navigate: ({ session, decorateUrl }) => {
        if (!session || session.currentTask) return;
        const dest = invitationToken ? `/admin/invite/${encodeURIComponent(invitationToken)}` : '/admin';
        window.location.assign(decorateUrl(dest));
      },
    }),
  );
}

function AdminSignedOutView({ invitationToken }: { invitationToken?: string }) {
  const { signIn } = useSignIn();
  const { pending: signInPending, throttled, run: runSignIn } = useEntryRequest();
  const [email, setEmail] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [signInFeedback, setSignInFeedback] = useState('');
  const [emailChallenge, setEmailChallenge] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  async function submitStaffSignIn(event: FormEvent) {
    event.preventDefault();
    if (!signIn || signInPending || throttled || !passwordRef.current) return;
    const secret = passwordRef.current.value;
    passwordRef.current.value = '';
    setSignInFeedback('');
    void runSignIn(
      'Signing in…',
      async () => {
        await clerkAction(signIn.reset());
        await clerkAction(signIn.password({ emailAddress: email.trim(), password: secret }));
        if (signIn.status === 'needs_second_factor' || signIn.status === 'needs_client_trust') {
          const factor = signIn.supportedSecondFactors.find((f) => f.strategy === 'email_code');
          if (factor) {
            setEmailChallenge(factor.safeIdentifier || email.trim());
            return;
          }
        }
        if (signIn.status === 'complete') {
          await finalizeAdminSignIn(signIn, invitationToken);
          return;
        }
        setSignInFeedback('We couldn’t complete sign-in. Try again.');
      },
      (failure) => {
        setSignInFeedback(
          failure === 'rate_limited'
            ? 'Too many attempts. Wait before trying again.'
            : 'Check your email and password, then try again.',
        );
        passwordRef.current?.focus();
      },
    );
  }

  if (emailChallenge && signIn) {
    return (
      <AdminPreAuthShell>
        <VerifyEmail
          address={emailChallenge}
          send={() => clerkAction(signIn.mfa.sendEmailCode())}
          verify={async (code) => {
            await clerkAction(signIn.mfa.verifyEmailCode({ code }));
            if (signIn.status === 'complete') {
              await finalizeAdminSignIn(signIn, invitationToken);
              return true;
            }
            return false;
          }}
          changeEmail={async () => {
            await clerkAction(signIn.reset());
            setEmailChallenge(null);
          }}
        />
      </AdminPreAuthShell>
    );
  }

  return (
    <AdminPreAuthShell>
      <h1>Staff sign in</h1>
      <p className="admin-muted">
        Staff access is by invitation.
        {invitationToken ? ' Sign in with the email that received the invitation.' : ''}
      </p>
      <p className="admin-status" role="status">
        {signInPending}
      </p>
      <form method="post" onSubmit={submitStaffSignIn}>
        <label htmlFor="admin-sign-in-email">Email address</label>
        <input
          id="admin-sign-in-email"
          type="email"
          autoComplete="username"
          required
          readOnly={Boolean(signInPending)}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <label htmlFor="admin-sign-in-password">Password</label>
        <div className="admin-password-wrap">
          <input
            id="admin-sign-in-password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="current-password"
            ref={passwordRef}
            required
            readOnly={Boolean(signInPending)}
            aria-describedby={signInFeedback ? 'admin-sign-in-error' : undefined}
          />
          <button
            type="button"
            className="admin-btn admin-btn-secondary"
            aria-pressed={showPassword}
            onClick={() => setShowPassword((prev) => !prev)}
          >
            {showPassword ? 'Hide' : 'Show'}
          </button>
        </div>
        {signInFeedback && (
          <p id="admin-sign-in-error" className="admin-error" role="alert">
            {signInFeedback}
          </p>
        )}
        <div className="admin-actions">
          <button type="submit" className="admin-btn" disabled={Boolean(signInPending)}>
            Sign in
          </button>
        </div>
      </form>
    </AdminPreAuthShell>
  );
}

function AdminInviteCue({ state }: { state: 'checking' | 'eligible' }) {
  const reducedMotion = useReducedMotion();
  const duration = reducedMotion ? 0 : 0.14;
  return (
    <span className="admin-cue-frame" aria-hidden="true">
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={state}
          className="admin-cue-glyph"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration, ease: 'easeOut' }}
        >
          {state === 'checking' ? <span className="admin-arc" /> : '✓'}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

function AdminSignedInGate({
  apiOrigin,
  requestedSection,
  invitationToken,
}: {
  apiOrigin: string | null;
  requestedSection?: AdminRouteSection;
  invitationToken?: string;
}) {
  const { user } = useUser();
  const clerk = useClerk();
  const router = useRouter();

  const [mode, setMode] = useState<PreAuthMode>(invitationToken ? 'inviteChecking' : 'loading');
  const [entry, setEntry] = useState<AdminEntry | null>(null);
  const [inviteStatusReason, setInviteStatusReason] = useState<'expired' | 'used' | 'invalid'>('invalid');
  const [entryError, setEntryError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  const scopeRef = useRef<AbortController | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const clearProtectedState = useCallback((nextMode: PreAuthMode) => {
    scopeRef.current?.abort();
    scopeRef.current = new AbortController();
    setEntry(null);
    setMode(nextMode);
  }, []);

  const adminRequest: AdminRequest = useCallback(
    async <T = Record<string, unknown>,>(
      path: string,
      signal: AbortSignal,
      method = 'GET',
      body?: unknown,
      extraHeaders?: Record<string, string>,
    ) => {
      if (!apiOrigin || !clerk.session) {
        throw new AdminProblem('authentication_required', 401, 'Sign in to continue');
      }
      const token = await clerk.session.getToken();
      if (!token) throw new AdminProblem('authentication_required', 401, 'Sign in to continue');
      const scopeSignal = scopeRef.current?.signal;
      const merged = scopeSignal ? AbortSignal.any([scopeSignal, signal]) : signal;
      const response = await fetch(`${apiOrigin}/api/v1/admin${path}`, {
        method,
        signal: merged,
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(extraHeaders ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      merged.throwIfAborted();
      if (response.status === 401) {
        throw new AdminProblem('authentication_required', 401, 'Sign in to continue');
      }
      const parsed = response.status === 204 ? {} : await response.json().catch(() => ({}));
      merged.throwIfAborted();
      if (!response.ok) {
        const retry = parseRetryAfterSeconds(response.headers.get('Retry-After'));
        throw new AdminProblem(
          parsed?.code ?? 'request_failed',
          response.status,
          parsed?.title ?? 'Request failed',
          retry.retryAt,
          retry.seconds,
          parsed?.current,
          Array.isArray(parsed?.errors) ? parsed.errors : [],
        );
      }
      return { data: parsed as T, headers: response.headers };
    },
    [apiOrigin, clerk.session],
  );

  const signOutAdmin = useCallback(async () => {
    clearProtectedState('loading');
    notifyAdminAccess({ type: 'signedOut' });
    const redirectUrl = invitationToken ? `/admin/invite/${encodeURIComponent(invitationToken)}` : '/admin';
    await clerk.signOut({ redirectUrl });
  }, [clerk, clearProtectedState, invitationToken]);

  const handleRevoked = useCallback(() => {
    clearProtectedState('revoked');
    notifyAdminAccess({ type: 'revoked' });
  }, [clearProtectedState]);

  useEffect(() => {
    return listenForAdminAccess((msg) => {
      if (msg.type === 'signedOut' || msg.type === 'revoked') {
        clearProtectedState(msg.type === 'revoked' ? 'revoked' : 'signIn');
      }
    });
  }, [clearProtectedState]);

  useEffect(() => {
    const controller = new AbortController();
    scopeRef.current?.abort();
    scopeRef.current = controller;

    async function resolveEntry() {
      try {
        if (invitationToken) {
          const chk = await adminRequest<{ status: 'eligible' | 'wrongAccount' | 'expired' | 'used' | 'invalid' }>(
            '/invitations/check',
            controller.signal,
            'POST',
            { invitationToken },
          );
          if (controller.signal.aborted) return;
          if (chk.data.status === 'eligible') {
            setMode('inviteEligible');
            return;
          }
          if (chk.data.status === 'wrongAccount') {
            setMode('inviteWrongAccount');
            return;
          }
          setInviteStatusReason(chk.data.status);
          setMode('inviteUnavailable');
          return;
        }

        const res = await adminRequest<AdminEntry>('/entry', controller.signal);
        if (controller.signal.aborted) return;
        const data = res.data;
        setEntry(data);

        if (data.state === 'accessRevoked') {
          setMode('revoked');
          return;
        }
        if (data.state === 'invitationRequired') {
          setMode('noGrant');
          return;
        }
        if (data.state === 'enrollmentRequired') {
          setMode('enrollment');
          return;
        }
        if (data.state === 'challengeRequired') {
          setMode(requestedSection === 'recovery' ? 'recovery' : 'challenge');
          return;
        }

        await adminRequest<AdminSessionContext>('/session', controller.signal);
        if (controller.signal.aborted) return;

        const defaultSection = firstPermittedAdminSection(data);
        if (!defaultSection) {
          setMode('noPermittedViews');
          return;
        }
        if (requestedSection === 'recovery') {
          setMode('recovery');
          return;
        }
        if (requestedSection && !canAccessAdminSection(data, requestedSection)) {
          setMode('sectionDenied');
          return;
        }
        if (!requestedSection) {
          router.replace(`/admin/${defaultSection}`);
          return;
        }
        setMode('workspace');
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof AdminProblem && err.code === 'authentication_required') {
          setMode('signIn');
          return;
        }
        if (invitationToken) {
          setMode('inviteFailed');
        } else {
          setEntryError('We couldn’t verify your admin access.');
        }
      }
    }

    void resolveEntry();
    return () => controller.abort();
  }, [invitationToken, requestedSection, refreshTick, adminRequest, router]);

  useEffect(() => {
    const watching = mode === 'enrollment' || mode === 'challenge' || entry?.state === 'active';
    if (!watching) return;

    const checkAuthority = async () => {
      const controller = new AbortController();
      try {
        const res = await adminRequest<AdminEntry>('/entry', controller.signal);
        if (controller.signal.aborted) return;
        if (res.data.state === 'accessRevoked' || res.data.state === 'invitationRequired') {
          handleRevoked();
          return;
        }
        if (entry?.state === 'active' && (res.data.state === 'enrollmentRequired' || res.data.state === 'challengeRequired')) {
          clearProtectedState(res.data.state === 'enrollmentRequired' ? 'enrollment' : 'challenge');
          return;
        }
        if (res.data.state === 'active') {
          const activeSection =
            requestedSection && requestedSection !== 'recovery'
              ? requestedSection
              : firstPermittedAdminSection(res.data);
          setEntry(res.data);
          if (!firstPermittedAdminSection(res.data)) {
            setMode('noPermittedViews');
          } else if (activeSection && !canAccessAdminSection(res.data, activeSection)) {
            setMode('sectionDenied');
          }
        }
      } catch (err) {
        if (err instanceof AdminProblem && err.code === 'authentication_required') {
          clearProtectedState('signIn');
        }
      }
    };

    const timer = window.setInterval(() => void checkAuthority(), 5000);
    const onFocus = () => void checkAuthority();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [mode, entry?.state, requestedSection, adminRequest, clearProtectedState, handleRevoked]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [mode, requestedSection]);

  async function acceptInvitation() {
    if (!invitationToken || mode === 'inviteAccepting') return;
    setMode('inviteAccepting');
    const controller = new AbortController();
    try {
      await adminRequest<AdminEntry>('/invitations/redemption', controller.signal, 'POST', { invitationToken });
      if (controller.signal.aborted) return;
      router.replace('/admin');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof AdminProblem) {
        if (err.code === 'authentication_required') {
          setMode('signIn');
          return;
        }
        if (err.code === 'invitation_email_mismatch') {
          setMode('inviteWrongAccount');
          return;
        }
        if (err.code === 'invitation_used' || err.code === 'invitation_expired' || err.code === 'resource_unavailable') {
          setInviteStatusReason(
            err.code === 'invitation_used' ? 'used' : err.code === 'invitation_expired' ? 'expired' : 'invalid',
          );
          setMode('inviteUnavailable');
          return;
        }
        if (err.code === 'admin_already_exists') {
          router.replace('/admin');
          return;
        }
      }
      setMode('inviteAmbiguous');
    }
  }

  async function resolveAmbiguousInvitation() {
    if (!invitationToken) {
      router.replace('/admin');
      return;
    }
    setMode('inviteChecking');
    const controller = new AbortController();
    try {
      const entryRes = await adminRequest<AdminEntry>('/entry', controller.signal);
      if (controller.signal.aborted) return;
      if (entryRes.data.state !== 'invitationRequired') {
        router.replace('/admin');
        return;
      }
      const chk = await adminRequest<{ status: 'eligible' | 'wrongAccount' | 'expired' | 'used' | 'invalid' }>(
        '/invitations/check',
        controller.signal,
        'POST',
        { invitationToken },
      );
      if (controller.signal.aborted) return;
      if (chk.data.status === 'eligible') {
        setMode('inviteEligible');
        return;
      }
      if (chk.data.status === 'wrongAccount') {
        setMode('inviteWrongAccount');
        return;
      }
      setInviteStatusReason(chk.data.status);
      setMode('inviteUnavailable');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof AdminProblem && err.code === 'authentication_required') {
        setMode('signIn');
        return;
      }
      setMode('inviteFailed');
    }
  }

  if (mode === 'loading') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          RAFIQ Administration
        </h1>
        <p className="admin-status" role="status">
          Checking admin access…
        </p>
        {entryError && (
          <div className="admin-panel" role="alert">
            <p>{entryError}</p>
            <button
              type="button"
              className="admin-btn"
              onClick={() => {
                setEntryError('');
                setRefreshTick((n) => n + 1);
              }}
            >
              Try again
            </button>
          </div>
        )}
      </AdminPreAuthShell>
    );
  }

  if (mode === 'signIn') {
    return <AdminSignedOutView invitationToken={invitationToken} />;
  }

  if (
    mode === 'inviteChecking'
    || mode === 'inviteEligible'
    || mode === 'inviteAccepting'
    || mode === 'inviteWrongAccount'
    || mode === 'inviteUnavailable'
    || mode === 'inviteFailed'
    || mode === 'inviteAmbiguous'
  ) {
    const signedEmail = user?.primaryEmailAddress?.emailAddress ?? 'Verified account';
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          Staff invitation
        </h1>
        <p className="admin-muted">Signed in as {signedEmail}</p>

        {mode === 'inviteChecking' && (
          <div className="admin-cue-slot" role="status">
            <AdminInviteCue state="checking" />
            <span>Checking invitation…</span>
          </div>
        )}

        {mode === 'inviteEligible' && (
          <div className="admin-panel">
            <div className="admin-cue-slot" role="status">
              <AdminInviteCue state="eligible" />
              <strong>Invitation ready to accept</strong>
            </div>
            <p className="admin-muted">Next, set up your authenticator app.</p>
            <div className="admin-actions">
              <button type="button" className="admin-btn" onClick={() => void acceptInvitation()}>
                Accept invitation
              </button>
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Use a different account
              </button>
            </div>
          </div>
        )}

        {mode === 'inviteAccepting' && (
          <p className="admin-status" role="status">
            Accepting invitation…
          </p>
        )}

        {mode === 'inviteWrongAccount' && (
          <div className="admin-panel" role="alert">
            <h2>Use the account that received this invitation</h2>
            <p className="admin-muted">You are currently signed in as {signedEmail}.</p>
            <div className="admin-actions">
              <button type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
                Use a different account
              </button>
            </div>
          </div>
        )}

        {mode === 'inviteUnavailable' && (
          <div className="admin-panel" role="alert">
            <h2>This invitation is unavailable</h2>
            <p>Contact a RAFIQ Owner for help with your invitation.</p>
            <div className="admin-actions">
              {inviteStatusReason === 'used' && (
                <button
                  type="button"
                  className="admin-btn"
                  onClick={() => router.replace('/admin')}
                >
                  Staff sign in
                </button>
              )}
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Use a different account
              </button>
            </div>
          </div>
        )}

        {mode === 'inviteFailed' && (
          <div className="admin-panel" role="alert">
            <h2>We couldn’t check the invitation</h2>
            <div className="admin-actions">
              <button type="button" className="admin-btn" onClick={() => setRefreshTick((n) => n + 1)}>
                Try again
              </button>
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Sign out
              </button>
            </div>
          </div>
        )}

        {mode === 'inviteAmbiguous' && (
          <div className="admin-panel" role="alert">
            <h2>We couldn’t confirm acceptance</h2>
            <p className="admin-muted">Check the current invitation status before trying again.</p>
            <div className="admin-actions">
              <button type="button" className="admin-btn" onClick={() => void resolveAmbiguousInvitation()}>
                Check invitation status
              </button>
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Sign out
              </button>
            </div>
          </div>
        )}
      </AdminPreAuthShell>
    );
  }

  if (mode === 'noGrant') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          Staff access required
        </h1>
        <p>This account does not have internal RAFIQ administration access.</p>
        <div className="admin-actions">
          <button type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
            Sign out
          </button>
        </div>
      </AdminPreAuthShell>
    );
  }

  if (mode === 'revoked') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          Staff access has been removed
        </h1>
        <p>Your internal administration access is no longer active.</p>
        <div className="admin-actions">
          <button type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
            Sign out
          </button>
        </div>
      </AdminPreAuthShell>
    );
  }

  if (mode === 'noPermittedViews') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          You don’t have access to any admin views
        </h1>
        <p>Ask a RAFIQ Owner to assign a permission before opening the dashboard.</p>
        <div className="admin-actions">
          <button type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
            Sign out
          </button>
        </div>
      </AdminPreAuthShell>
    );
  }

  if (mode === 'enrollment') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          Set up authenticator
        </h1>
        <AdminEnrollmentFlow
          request={adminRequest}
          onCompleted={() => setRefreshTick((n) => n + 1)}
          onRevoked={handleRevoked}
          onSignOut={() => void signOutAdmin()}
        />
      </AdminPreAuthShell>
    );
  }

  if (mode === 'challenge') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          Verify your sign-in
        </h1>
        <AdminChallengeFlow
          request={adminRequest}
          onVerified={() => setRefreshTick((n) => n + 1)}
          onRevoked={handleRevoked}
          onSignOut={() => void signOutAdmin()}
        />
      </AdminPreAuthShell>
    );
  }

  if (mode === 'recovery') {
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          Recover admin access
        </h1>
        <p>Use an unused recovery code or ask another RAFIQ Owner to reset your authenticator enrollment.</p>
        <div className="admin-actions">
          <Link className="admin-btn admin-btn-secondary" href="/admin" prefetch={false}>
            Back to authenticator
          </Link>
        </div>
      </AdminPreAuthShell>
    );
  }

  if (mode === 'sectionDenied' && entry) {
    const fallback = firstPermittedAdminSection(entry);
    const deniedName =
      requestedSection === 'release-readiness'
        ? 'Release Readiness'
        : requestedSection && requestedSection !== 'recovery'
          ? adminSectionTitles[requestedSection]
          : 'this view';
    return (
      <AdminPreAuthShell>
        <h1 ref={headingRef} tabIndex={-1}>
          You no longer have access to {deniedName}.
        </h1>
        <div className="admin-actions">
          {fallback && (
            <button type="button" className="admin-btn" onClick={() => router.replace(`/admin/${fallback}`)}>
              Open {adminSectionTitles[fallback]}
            </button>
          )}
          <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
            Sign out
          </button>
        </div>
      </AdminPreAuthShell>
    );
  }

  if (!entry || entry.state !== 'active') {
    return null;
  }

  const activeRouteSection: AdminSection | 'release-readiness' =
    requestedSection && requestedSection !== 'recovery' && canAccessAdminSection(entry, requestedSection)
      ? requestedSection
      : (firstPermittedAdminSection(entry) ?? 'health');

  const navCurrent: AdminSection = activeRouteSection === 'release-readiness' ? 'health' : activeRouteSection;
  const pageTitle =
    activeRouteSection === 'release-readiness' ? 'Release Readiness' : adminSectionTitles[activeRouteSection];

  const handleAuthorityLost = () => {
    router.replace('/admin');
    setRefreshTick((n) => n + 1);
  };

  return (
    <AdminWorkspaceShell
      entry={entry}
      current={navCurrent}
      headingRef={headingRef}
      title={pageTitle}
      beforeTitle={
        activeRouteSection === 'release-readiness' ? (
          <div className="admin-readiness-back">
            <Link
              href="/admin/health"
              prefetch={false}
              className="admin-btn admin-btn-secondary"
              onClick={() => {
                if (typeof window !== 'undefined') {
                  window.sessionStorage.setItem('rafiq.admin.health.returnFocus', 'readiness');
                }
              }}
            >
              Back to Service Health
            </Link>
          </div>
        ) : undefined
      }
      onSignOut={() => void signOutAdmin()}
    >
      {activeRouteSection === 'health' && (
        <AdminServiceHealthPanel
          request={adminRequest}
          onRevoked={handleRevoked}
          onAuthorityLost={handleAuthorityLost}
        />
      )}
      {activeRouteSection === 'release-readiness' && (
        <AdminReleaseReadinessPanel
          request={adminRequest}
          onRevoked={handleRevoked}
          onAuthorityLost={handleAuthorityLost}
        />
      )}
      {activeRouteSection === 'support' && (
        <section className="admin-panel" aria-label="Account Support summary">
          <p>Account support view enabled for your assigned permissions.</p>
        </section>
      )}
      {activeRouteSection === 'staff' && (
        <AdminInviteStepUpPanel request={adminRequest} onRevoked={handleRevoked} />
      )}
    </AdminWorkspaceShell>
  );
}

const INVITE_PERMS: AdminPermission[] = ['viewMetrics', 'accountSupport', 'suspension'];

function AdminInviteStepUpPanel({
  request,
  onRevoked,
}: {
  request: AdminRequest;
  onRevoked: () => void;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [phase, setPhase] = useState<'review' | 'verify' | 'confirm' | 'receipt'>('review');
  const [email, setEmail] = useState('');
  const [perms, setPerms] = useState<AdminPermission[]>(['accountSupport']);
  const [error, setError] = useState('');
  const [committing, setCommitting] = useState(false);
  const [receipt, setReceipt] = useState<AdminInvite | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (modalOpen) headingRef.current?.focus();
  }, [modalOpen, phase]);

  function closeModal() {
    setModalOpen(false);
    setError('');
    setReceipt(null);
    triggerRef.current?.focus();
  }

  function onDialogKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !committing) {
      event.preventDefault();
      closeModal();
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
  }

  function submitReview(event: FormEvent) {
    event.preventDefault();
    const trimmed = email.trim().toLowerCase();
    if (!/^[^@\s]{1,64}@[^@\s.]{1,189}(?:\.[^@\s.]{1,63})+$/.test(trimmed)) {
      setError('Enter a valid registered email address.');
      return;
    }
    setError('');
    setPhase('verify');
  }

  async function commitInvite() {
    if (committing) return;
    setCommitting(true);
    setError('');
    const controller = new AbortController();
    try {
      const res = await request<AdminInvite>('/invitations', controller.signal, 'POST', {
        registeredEmail: email.trim().toLowerCase(),
        permissions: perms,
      });
      if (controller.signal.aborted) return;
      setReceipt(res.data);
      setPhase('receipt');
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof AdminProblem) {
        if (['staff_access_revoked', 'staff_access_required', 'owner_required'].includes(err.code)) {
          closeModal();
          onRevoked();
          return;
        }
        if (err.code === 'fresh_mfa_required') {
          setPhase('verify');
          setError('Verify again to continue');
          return;
        }
        setError(err.title);
      } else {
        setError('Couldn’t create the invitation.');
      }
    } finally {
      setCommitting(false);
    }
  }

  return (
    <section aria-label="Staff invitations">
      <div className="admin-actions">
        <button
          type="button"
          className="admin-btn"
          onClick={(e) => {
            triggerRef.current = e.currentTarget;
            setEmail('');
            setPerms(['accountSupport']);
            setError('');
            setReceipt(null);
            setPhase('review');
            setModalOpen(true);
          }}
        >
          Invite staff
        </button>
      </div>

      {modalOpen && (
        <div className="admin-dialog-backdrop">
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="admin-invite-dialog-title"
            className="admin-dialog"
            onKeyDown={onDialogKeyDown}
          >
            <h2 id="admin-invite-dialog-title" ref={headingRef} tabIndex={-1}>
              {phase === 'receipt' ? 'Invitation created' : phase === 'review' ? 'Invite staff' : 'Create staff invitation?'}
            </h2>

            {phase === 'review' && (
              <form onSubmit={submitReview}>
                <label htmlFor="invite-email-input">Registered email</label>
                <input
                  id="invite-email-input"
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError('');
                  }}
                  aria-invalid={Boolean(error)}
                />
                {error && (
                  <p className="admin-error" role="alert">
                    {error}
                  </p>
                )}
                <fieldset>
                  <legend>Permissions</legend>
                  {INVITE_PERMS.map((perm) => (
                    <label key={perm} className="admin-checkbox-row">
                      <input
                        type="checkbox"
                        checked={perms.includes(perm)}
                        onChange={() =>
                          setPerms((prev) =>
                            prev.includes(perm) ? prev.filter((p) => p !== perm) : [...prev, perm],
                          )
                        }
                      />
                      <span>{adminPermissionLabels[perm]}</span>
                    </label>
                  ))}
                </fieldset>
                <div className="admin-actions">
                  <button type="submit" className="admin-btn">
                    Review invitation
                  </button>
                  <button type="button" className="admin-btn admin-btn-secondary" onClick={closeModal}>
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {phase === 'verify' && (
              <div>
                <p className="admin-muted">Action: Invite staff</p>
                <p className="admin-muted">Target: {email.trim().toLowerCase()}</p>
                <p className="admin-muted">
                  Permissions: {perms.length ? perms.map((p) => adminPermissionLabels[p]).join(', ') : 'None (viewless)'}
                </p>
                <p className="admin-muted">
                  Consequence: Grants staff access once the invitee verifies their identity and authenticator.
                </p>
                {error && (
                  <p className="admin-error" role="alert">
                    {error}
                  </p>
                )}
                <AdminStepUpForm
                  request={request}
                  onVerified={() => {
                    setError('');
                    setPhase('confirm');
                  }}
                  onCancel={closeModal}
                  onRevoked={onRevoked}
                />
              </div>
            )}

            {phase === 'confirm' && (
              <div>
                <p className="admin-muted">Target: {email.trim().toLowerCase()}</p>
                <p className="admin-notice" role="status">
                  Identity verified
                </p>
                {error && (
                  <p className="admin-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="admin-actions">
                  <button
                    type="button"
                    className="admin-btn"
                    disabled={committing}
                    onClick={() => void commitInvite()}
                  >
                    Create invitation
                  </button>
                  <button
                    type="button"
                    className="admin-btn admin-btn-secondary"
                    disabled={committing}
                    onClick={closeModal}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {phase === 'receipt' && receipt && (
              <div>
                <p className="admin-panel">
                  <code>{receipt.invitationPath}</code>
                </p>
                <button type="button" className="admin-btn" onClick={closeModal}>
                  Done
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
