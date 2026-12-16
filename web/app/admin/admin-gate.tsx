'use client';

import { useAuth, useClerk, useSignIn, useUser } from '@clerk/nextjs';
import { AnimatePresence, motion } from 'motion/react';
import { Banner, CompactArcLoader, FaceScannerLoader, ShimmerButton, SpotlightCard } from '../pen';
import { useCalmMotion } from '../pen/safety';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { clerkAction, useEntryRequest } from '../account-entry/request';
import { VerifyEmail } from '../account-entry/verify-email';
import {
  adminSectionTitles,
  AdminProblem,
  canAccessAdminSection,
  firstPermittedAdminSection,
  listenForAdminAccess,
  notifyAdminAccess,
  parseRetryAfterSeconds,
  type AdminEntry,
  type AdminRequest,
  type AdminRouteSection,
  type AdminSection,
  type AdminSessionContext,
} from './admin-contract';
import { AdminAdoptionPanel } from './admin-adoption';
import { AdminAuditPanel } from './admin-audit';
import { AdminServiceHealthPanel } from './admin-health';
import { AdminChallengeFlow, AdminEnrollmentFlow, AdminPasswordOnlyContext, AdminRecoveryFlow } from './admin-mfa';
import { AdminReleaseReadinessPanel } from './admin-readiness';
import { AdminPreAuthShell, AdminWorkspaceShell } from './admin-shell';
import { AdminStaffAccessPanel } from './admin-staff';
import { AdminSupportPanel } from './admin-support';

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
        {signInPending && <span aria-hidden><CompactArcLoader /></span>}
        {signInPending}
      </p>
      <form className="admin-signin" method="post" onSubmit={submitStaffSignIn}>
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
          <ShimmerButton type="submit" className="admin-btn" disabled={Boolean(signInPending)}>
            Sign in
          </ShimmerButton>
        </div>
      </form>
    </AdminPreAuthShell>
  );
}

function AdminInviteCue({ state }: { state: 'checking' | 'eligible' }) {
  const reducedMotion = useCalmMotion();
  const duration = reducedMotion ? 0 : 0.14;
  return (
    <span className="admin-cue-frame" aria-hidden="true">
      <AnimatePresence initial={false}>
        <motion.span
          key={state}
          className="admin-cue-glyph"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration, ease: 'easeOut' }}
        >
          {state === 'checking' ? <CompactArcLoader /> : '✓'}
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
  const [passwordOnly, setPasswordOnly] = useState(false);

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

        const session = await adminRequest<AdminSessionContext>('/session', controller.signal);
        if (controller.signal.aborted) return;
        setPasswordOnly(session.data.passwordOnly === true);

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
    const watching = mode === 'enrollment' || mode === 'challenge' || mode === 'recovery' || entry?.state === 'active';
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
            scopeRef.current?.abort();
            scopeRef.current = new AbortController();
            setMode('noPermittedViews');
          } else if (activeSection && !canAccessAdminSection(res.data, activeSection)) {
            scopeRef.current?.abort();
            scopeRef.current = new AbortController();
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
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearProtectedState('loading');
        setRefreshTick((n) => n + 1);
      }
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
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
          <Banner warning>
            <p>{entryError}</p>
            <ShimmerButton
              type="button"
              className="admin-btn"
              onClick={() => {
                setEntryError('');
                setRefreshTick((n) => n + 1);
              }}
            >
              Try again
            </ShimmerButton>
          </Banner>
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

        {(mode === 'inviteChecking' || mode === 'inviteEligible') && (
          <SpotlightCard>
            <div
              className={mode === 'inviteChecking' ? 'admin-cue-slot admin-checking' : 'admin-cue-slot'}
              role={mode === 'inviteEligible' ? 'status' : undefined}
              aria-hidden={mode === 'inviteChecking' || undefined}
            >
              <AdminInviteCue state={mode === 'inviteChecking' ? 'checking' : 'eligible'} />
              {mode === 'inviteChecking' ? <span>Checking invitation…</span> : <strong>Invitation ready to accept</strong>}
            </div>
            {mode === 'inviteChecking' ? (
              <FaceScannerLoader label="Checking invitation" />
            ) : (
              <>
                <p>Next, set up your authenticator app.</p>
                <div className="admin-actions">
                  <ShimmerButton className="admin-btn" onClick={() => void acceptInvitation()}>
                    Accept invitation
                  </ShimmerButton>
                  <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                    Use a different account
                  </button>
                </div>
              </>
            )}
          </SpotlightCard>
        )}

        {mode === 'inviteAccepting' && (
          <p className="admin-status" role="status">
            <span aria-hidden><CompactArcLoader /></span>Accepting invitation…
          </p>
        )}

        {mode === 'inviteWrongAccount' && (
          <Banner warning>
            <h2>Use the account that received this invitation</h2>
            <p className="admin-muted">Sign in with the email that received the invitation.</p>
            <div className="admin-actions">
              <ShimmerButton type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
                Use a different account
              </ShimmerButton>
            </div>
          </Banner>
        )}

        {mode === 'inviteUnavailable' && (
          <Banner warning>
            <h2>This invitation is unavailable</h2>
            {inviteStatusReason === 'expired' && <p>This invitation has expired.</p>}
            {inviteStatusReason === 'used' && <p>This invitation has already been used.</p>}
            <p>Contact a RAFIQ Owner for help with your invitation.</p>
            <div className="admin-actions">
              {inviteStatusReason === 'used' && (
                <ShimmerButton
                  type="button"
                  className="admin-btn"
                  onClick={() => router.replace('/admin')}
                >
                  Staff sign in
                </ShimmerButton>
              )}
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Use a different account
              </button>
            </div>
          </Banner>
        )}

        {mode === 'inviteFailed' && (
          <Banner warning>
            <h2>We couldn’t check the invitation</h2>
            <div className="admin-actions">
              <ShimmerButton type="button" className="admin-btn" onClick={() => {
                setMode('inviteChecking');
                setRefreshTick((n) => n + 1);
              }}>
                Try again
              </ShimmerButton>
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Sign out
              </button>
            </div>
          </Banner>
        )}

        {mode === 'inviteAmbiguous' && (
          <Banner warning>
            <h2>We couldn’t confirm acceptance</h2>
            <p className="admin-muted">Check the current invitation status before trying again.</p>
            <div className="admin-actions">
              <ShimmerButton type="button" className="admin-btn" onClick={() => void resolveAmbiguousInvitation()}>
                Check invitation status
              </ShimmerButton>
              <button type="button" className="admin-btn admin-btn-secondary" onClick={() => void signOutAdmin()}>
                Sign out
              </button>
            </div>
          </Banner>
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
          <ShimmerButton type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
            Sign out
          </ShimmerButton>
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
        <Banner warning>Your internal administration access is no longer active.</Banner>
        <div className="admin-actions">
          <ShimmerButton type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
            Sign out
          </ShimmerButton>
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
          <ShimmerButton type="button" className="admin-btn" onClick={() => void signOutAdmin()}>
            Sign out
          </ShimmerButton>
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
        <AdminRecoveryFlow
          request={adminRequest}
          allowBackToAuthenticator={entry?.state === 'challengeRequired'}
          onStartEnrollment={() => {
            setMode('enrollment');
            if (requestedSection === 'recovery') {
              router.replace('/admin');
            } else {
              setRefreshTick((n) => n + 1);
            }
          }}
          onRevoked={handleRevoked}
          onSignInAgain={() => clearProtectedState('signIn')}
        />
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
            <ShimmerButton type="button" className="admin-btn" onClick={() => router.replace(`/admin/${fallback}`)}>
              Open {adminSectionTitles[fallback]}
            </ShimmerButton>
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

  const pageTitle =
    activeRouteSection === 'release-readiness' ? 'Release Readiness' : adminSectionTitles[activeRouteSection];

  const handleAuthorityLost = () => {
    router.replace('/admin');
    setRefreshTick((n) => n + 1);
  };

  return (
    <AdminPasswordOnlyContext.Provider value={passwordOnly}>
    <AdminWorkspaceShell
      entry={entry}
      current={activeRouteSection}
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
      {activeRouteSection === 'adoption' && (
        <AdminAdoptionPanel
          request={adminRequest}
          onRevoked={handleRevoked}
          onAuthorityLost={handleAuthorityLost}
        />
      )}
      {activeRouteSection === 'support' && (
        <AdminSupportPanel
          request={adminRequest}
          canSuspend={
            entry.role === 'owner'
            || (entry.permissions.includes('accountSupport') && entry.permissions.includes('suspension'))
          }
          onRefreshAuthority={() => setRefreshTick((n) => n + 1)}
          onRevoked={handleRevoked}
          onAuthorityLost={handleAuthorityLost}
        />
      )}
      {activeRouteSection === 'staff' && (
        <AdminStaffAccessPanel
          request={adminRequest}
          currentAdminId={entry.adminId ?? ''}
          onRevoked={handleRevoked}
          onAuthorityLost={handleAuthorityLost}
        />
      )}
      {activeRouteSection === 'audit' && (
        <AdminAuditPanel
          request={adminRequest}
          onRevoked={handleRevoked}
          onAuthorityLost={handleAuthorityLost}
        />
      )}
    </AdminWorkspaceShell>
    </AdminPasswordOnlyContext.Provider>
  );
}
