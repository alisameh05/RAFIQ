'use client';

import { useAuth, useClerk, useUser } from '@clerk/nextjs';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { accountPath, privateDestination, privatePath, privateTitles, signInPath, type EntryContext, type PrivateDestination } from '../account-entry/return';
import { ControlledUse, RestrictedAccount, SignOutStatus, UnavailableLink, sections, type Conditions } from '../account-entry/guards';
import { VerifyEmail } from '../account-entry/verify-email';
import { hasPendingSignOut, listenForPrivateAccess, notifyPrivateAccess, rememberPendingSignOut, setPendingSignOut } from './private-access';
import type { AppleLinkResult } from '../account-entry/apple-link-return';
import { DriverProfile, type ProfileAccount } from './driver-profile';
import { AnalysisNavigation, DriverNavigation, SettingsLayout } from './settings-layout';
import { DashboardReview } from './dashboard-review';
import { Banner, BlurText, PenIcon, ShimmerButton } from '../pen';
import { PersonalOverview } from './personal-overview';
import { forgetOverviewReturn, pendingOverviewReturn } from './overview-contract';
import { Benchmark } from './benchmark';
import { ExperimentStudio } from './experiment-studio';
import { WhatIfSources } from './what-if-sources';
import { forgetPendingReplay, reconcilePendingReplay } from './what-if-pending';
import { parseRecordingConsent, RecordingRevisionConflict, type RecordingChange } from './recording-consent';
import { clearPrivateMemory, clearPrivateStores, clearPrivateStoreForOwner } from './private-store';
import { clearLocalClips } from './clip-private-store';
import { PrivacySettings } from './privacy-settings';
import { ConnectionsSettings } from './connections-settings';
import { McpAuthorization } from './mcp-authorization';
import { ReportsList } from './reports-list';
import { ReportDetail } from './report-detail';
import { boundedReportExport } from './report-contract';
import { ChatConnectionSettings } from './chat-connection-settings';
import { TemporaryChat } from './temporary-chat';
import { isChatProvider, rememberReturnProvider } from './chat-connection-contract';
import { EmergencyContactsSettings } from './emergency-contacts-settings';
import { MonitoringSettings, ReadinessPreferences, parsePreferences, type Preferences } from './monitoring-preferences';
import { SessionReadiness, type RequestAdmission } from './session-readiness';
import { LiveSession, MonitoringNotice } from './live-session';
import { OutcomeHeader } from './session-outcome';
import { SessionSummary } from './session-summary';
import { SessionDetail } from './session-detail';
import { ClipLibrary } from './clip-library';
import { ClipPlaceholder, ClipPlayer } from './clip-player';
import { boundedClipBlob, clearClipOrigin, clipUuid } from './clip-playback-contract';
import { boundedDatasetCsv } from './dataset-export-contract';
import { boundedStudyAggregate, jobIdFromExportPath } from './study-export-contract';
import { clearHistoryReturn, historyBackHref, RecentSessions, SessionHistory } from './session-history';
import { GateProblem, requestDeadline, retryAfterTime, sessionHref, sessionIdFromLocation, type GateRequest, type GateRequestOptions } from './session-contract';
import { offerVisionHandoff } from './vision-handoff';
import { offerSupervisorHandoff, takeSupervisorHandoff } from './supervisor-handoff';

type View = PrivateDestination | 'checking' | 'onboarding' | 'restricted' | 'verification' | 'signIn'
  | 'detail' | 'unavailable' | 'unavailableLink' | 'signingOut' | 'signOutFailed' | 'accountDeleted';
type GateProps = {
  apiOrigin: string | null;
  entry: EntryContext;
  destination?: PrivateDestination;
  linkId?: string;
  identityManagementEnabled: boolean;
  appleOrigin?: string;
  appleLinkResult?: AppleLinkResult;
  monitoringFixture?: boolean;
  liveRuntime?: boolean;
  fromReadiness?: boolean;
  whatIfSourceId?: string;
  whatIfRunId?: string;
  benchmarkReleaseId?: string;
  chatProvider?: string;
  mcpTicket?: string;
  reportId?: string;
  defaultSupportContact?: string;
};

function isAnalysisEntry(view: View) {
  return view === 'analysis' || view === 'what-if' || view === 'studio' || view === 'benchmark';
}

function isSettingsEntry(view: View) {
  return view === 'profile' || view === 'monitoring' || view === 'privacy' || view === 'connections'
    || view === 'chat-connection' || view === 'chat' || view === 'mcp-authorize'
    || view === 'reports' || view === 'report' || view === 'sessions'
    || view === 'clips' || view === 'replay' || view === 'emergency-contacts' || view === 'overview' || isAnalysisEntry(view);
}

function profileAccount(result: Record<string, unknown>): ProfileAccount {
  if (typeof result.accountId !== 'string'
      || typeof result.registeredEmail !== 'string' || !result.registeredEmail
      || (result.displayName !== null && typeof result.displayName !== 'string')) throw new Error();
  return { accountId: result.accountId, displayName: result.displayName, registeredEmail: result.registeredEmail };
}
const returnKey = 'rafiq-readiness-return-driver';
const returnFocusKey = 'rafiq-readiness-return-focus';
const accountDeletionAcknowledgment = 'rafiq-account-deletion-acknowledged';
const destinationRecheckInterval = 10_000;

function forgetReadinessReturn() {
  try {
    sessionStorage.removeItem(returnKey);
  } catch {
    // Restricted storage has no return context available to clear.
  }
}

const titles: Record<View, string> = {
  ...privateTitles,
  checking: 'Checking account status',
  onboarding: 'Controlled-use onboarding',
  restricted: 'Account restricted',
  verification: 'Verify your email',
  signIn: 'Sign in to continue',
  unavailable: 'Account status unavailable',
  unavailableLink: 'Unavailable link',
  signingOut: 'Signing out…',
  signOutFailed: 'Couldn’t sign out',
  accountDeleted: 'Account access removed',
};

export function AccountGate(props: GateProps) {
  const { isLoaded, userId, sessionId } = useAuth();
  const previousAuthority = useRef<{ userId: string; sessionId: string } | null>(null);
  useLayoutEffect(() => {
    if (!isLoaded) return;
    reconcilePendingReplay(sessionId ?? null);
    const previous = previousAuthority.current;
    if (previous && (previous.userId !== userId || previous.sessionId !== sessionId)) {
      clearHistoryReturn();
      clearClipOrigin();
      notifyPrivateAccess({ type: 'identityChanged', sessionId: previous.sessionId });
    }
    if (!userId || !sessionId) {
      clearHistoryReturn();
      clearClipOrigin();
    }
    previousAuthority.current = userId && sessionId ? { userId, sessionId } : null;
  }, [isLoaded, sessionId, userId]);

  if (!isLoaded) return <p role="status">Checking account status…</p>;
  if (!userId || !sessionId) return <><h1>Sign in to continue</h1><Link href={signInPath(props.entry, false, props.whatIfRunId, props.mcpTicket)}>Sign in</Link></>;
  return <SignedInGate key={JSON.stringify([sessionId, userId, props.entry, props.destination, props.linkId])}
    {...props} userId={userId} sessionId={sessionId} />;
}

function SignedInGate({ apiOrigin, entry, destination, linkId, userId, sessionId, identityManagementEnabled,
  appleOrigin, appleLinkResult, monitoringFixture = false, liveRuntime = false, fromReadiness, whatIfSourceId, whatIfRunId, benchmarkReleaseId, chatProvider, mcpTicket, reportId, defaultSupportContact }: GateProps & {
  userId: string;
  sessionId: string;
}) {
  const { user } = useUser();
  const clerk = useClerk();
  const router = useRouter();
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>('checking');
  const activeViewRef = useRef<View>('checking');
  activeViewRef.current = view;
  const [verified, setVerified] = useState(false);
  const [profile, setProfile] = useState<ProfileAccount | null>(null);
  const [profileDraft, setProfileDraft] = useState<{ accountId: string; value: string } | null>(null);
  const [preferencesDraft, setPreferencesDraft] = useState<{ accountId: string; value: Preferences } | null>(null);
  const [preferencesResume, setPreferencesResume] = useState(0);
  const [settingsAccountId, setSettingsAccountId] = useState<string>();
  const [privacyEmail, setPrivacyEmail] = useState('');
  const confirmingAccountDeletion = useRef(false);
  const endingSession = useRef(false);
  const [sessionReadsActive, setSessionReadsActive] = useState(true);
  const [privateReadGeneration, setPrivateReadGeneration] = useState(0);
  const [conditions, setConditions] = useState<Conditions | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [acceptedVersion, setAcceptedVersion] = useState('');
  const [contextDeviceId, setContextDeviceId] = useState('');
  const [supervision, setSupervision] = useState<'stationary' | 'supervised' | 'interrupted'>('stationary');
  const [syntheticDispatch, setSyntheticDispatch] = useState(false);
  const admittedSupervision = useRef<{ sessionId: string; signal: AbortSignal } | null>(null);
  const accepted = conditions !== null && selectedVersion === conditions.version;
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [supportContact, setSupportContact] = useState<string | undefined>();
  const [monitoringStopped, setMonitoringStopped] = useState(false);
  const [previousVersion, setPreviousVersion] = useState<string>();
  const panel = useRef<HTMLDivElement>(null);
  const linkExpiryTimer = useRef<number | undefined>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const startSessionLink = useRef<HTMLAnchorElement>(null);
  const restoreStartFocus = useRef(false);
  const dashboardFocus = useRef<HTMLElement | null>(null);
  const requestScope = useRef<AbortController>(null);
  const inFlight = useRef(false);
  const scopedEntry = useRef<EntryContext>('account');
  const conditionsChanged = useRef(false);
  const displayedVersion = useRef<string | null>(null);
  const currentAccount = useRef<string | null>(null);
  const editingProfile = useRef(false);
  const profileRequestVersion = useRef(0);
  const signingOut = useRef(false);
  const signOutRedirect = useRef('/');
  const suspendedPage = useRef(false);
  const closeChatAction = useRef<(() => void) | null>(null);

  // Abort before a changed identity or URL can paint its replacement gate.
  useLayoutEffect(() => () => {
    requestScope.current?.abort();
    window.clearTimeout(linkExpiryTimer.current);
  }, []);

  useLayoutEffect(() => {
    if (panel.current && !suspendedPage.current) panel.current.hidden = false;
  }, [view, attempt]);

  useEffect(() => {
    if (view === 'profile' && appleLinkResult && panel.current?.contains(document.activeElement)) return;
    if (view === 'dashboard' && (restoreStartFocus.current || sessionStorage.getItem(returnFocusKey) === '1')) {
      restoreStartFocus.current = false;
      sessionStorage.removeItem(returnFocusKey);
      startSessionLink.current?.focus();
      return;
    }
    if (view !== 'checking') heading.current?.focus();
  }, [view, conditions?.version, appleLinkResult, whatIfRunId]);

  useEffect(() => {
    const controller = new AbortController();
    requestScope.current = controller;
    const signal = controller.signal;
    let target = privateDestination(entry) ?? 'dashboard';
    if (entry === 'readiness') {
      const boundDriver = sessionStorage.getItem(returnKey);
      if (boundDriver && boundDriver !== userId) {
        target = 'dashboard';
        window.history.replaceState(window.history.state, '', accountPath('account'));
        if (destination) {
          window.location.replace(accountPath('account'));
          return () => controller.abort();
        }
      } else {
        sessionStorage.setItem(returnKey, userId);
      }
    }
    scopedEntry.current = target === 'dashboard' ? 'account' : target;
    if (hasPendingSignOut(sessionId)) {
      clearPrivateView('signOutFailed');
      return () => controller.abort();
    }

    async function resolve() {
      try {
        const account = await request('/account', signal);
        if (account.verified !== true) throw new Error();
        if (new URL(window.location.href).searchParams.get('verified') === '1') {
          window.history.replaceState(window.history.state, '', accountPath(scopedEntry.current));
          setVerified(true);
        }
        if (account.status === 'active') {
          if (typeof account.accountId !== 'string' || !account.accountId) throw new Error();
          currentAccount.current = account.accountId;
          if (!pendingOverviewReturn(account.accountId, sessionId)) forgetOverviewReturn();
          if (isSettingsEntry(target)) setSettingsAccountId(account.accountId);
          if (target === 'privacy' || target === 'mcp-authorize') {
            setPrivacyEmail(typeof account.registeredEmail === 'string' ? account.registeredEmail : '');
          }
          if (target === 'monitoring') {
            setPreferencesDraft((current) => current?.accountId === account.accountId ? current : null);
          }
          if (target === 'profile' && destination === 'profile') applyProfile(profileAccount(account));
          await openDestination(target, account.accountId, signal);
          if (!signal.aborted && !suspendedPage.current) setSessionReadsActive(true);
        } else if (account.status === 'onboardingRequired') {
          clearHistoryReturn();
          setPreviousVersion(typeof account.acceptedVersion === 'string' ? account.acceptedVersion : undefined);
          await loadConditions(signal);
        } else {
          throw new Error();
        }
      } catch (error) {
        if (!signal.aborted && !showAccessProblem(error)) clearPrivateView('unavailable');
      }
    }

    void resolve();
    return () => controller.abort();
    // Requests are scoped to this Clerk session, destination and explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiOrigin, attempt, destination, entry, clerk, sessionId, userId]);

  async function request(path: string, signal: AbortSignal, method = 'GET', body?: unknown, options?: GateRequestOptions, responseMode: 'json' | 'clip' | 'studyAggregate' | 'datasetCsv' | 'reportPdf' | 'reportDocx' = 'json') {
    if (hasPendingSignOut(sessionId)) throw new GateProblem('authentication_required');
    if (!apiOrigin) throw new Error();
    const chatInference = method === 'POST' && path.startsWith('/connections/chat/') && path.endsWith('/messages');
    const deadline = requestDeadline(signal, options,
      responseMode !== 'json' || body instanceof Blob || chatInference ? 65_000 : undefined);
    deadline.throwIfAborted();
    const session = clerk.session;
    if (session?.id !== sessionId) throw new GateProblem('authentication_required');
    const token = await Promise.race([
      session.getToken(),
      new Promise<never>((_, reject) => {
        deadline.addEventListener('abort', () => reject(deadline.reason), { once: true });
      }),
    ]);
    deadline.throwIfAborted();
    if (!token || clerk.session?.id !== sessionId || hasPendingSignOut(sessionId)) {
      throw new GateProblem('authentication_required');
    }
    const binary = body instanceof Blob;
    options?.onDispatched?.();
    const response = await fetch(apiOrigin + '/api/v1' + path, {
      method, signal: deadline, cache: 'no-store', redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + token,
        ...(options?.idempotencyKey && { 'Idempotency-Key': options.idempotencyKey }),
        ...(body !== undefined && { 'Content-Type': binary ? body.type : 'application/json' }),
      },
      body: binary ? body : body === undefined ? undefined : JSON.stringify(body),
    });
    deadline.throwIfAborted();
    if (response.status === 401) throw new GateProblem('authentication_required');
    const result = response.ok && responseMode === 'studyAggregate'
      ? await boundedStudyAggregate(response, deadline, jobIdFromExportPath(path))
      : response.ok && responseMode === 'datasetCsv'
        ? await boundedDatasetCsv(response, deadline)
      : response.ok && (responseMode === 'reportPdf' || responseMode === 'reportDocx')
        ? await boundedReportExport(response, deadline, responseMode === 'reportPdf' ? 'pdf' : 'docx')
      : responseMode === 'clip' && response.ok ? await boundedClipBlob(response, deadline)
      : response.status === 204 ? {} : await response.json().catch((error) => {
      if (response.ok) throw error;
      return {};
    });
    deadline.throwIfAborted();
    if (clerk.session?.id !== sessionId || hasPendingSignOut(sessionId)) throw new GateProblem('authentication_required');
    if (!response.ok) {
      const fallbackCode = response.status === 403 || response.status === 404 ? 'resource_unavailable' : 'request_failed';
      const fields: string[] = Array.isArray(result?.errors)
        ? result.errors.flatMap((field: { pointer?: unknown } | null) =>
          typeof field?.pointer === 'string' ? [field.pointer] : []) : [];
      throw new GateProblem(result?.code ?? fallbackCode, result?.supportContact,
        response.status, retryAfterTime(response.headers.get('Retry-After')), fields);
    }
    options?.onRetryAfter?.(response.headers.get('Retry-After'));
    return result;
  }

  async function requestPrivateView(path: string, signal: AbortSignal, method?: string, body?: unknown, options?: GateRequestOptions, responseMode: 'json' | 'clip' | 'studyAggregate' | 'datasetCsv' | 'reportPdf' | 'reportDocx' = 'json') {
    const scope = requestScope.current?.signal;
    if (!scope || suspendedPage.current) throw new DOMException('Private view is inactive', 'AbortError');
    const scopedSignal = AbortSignal.any([scope, signal]);
    try {
      return await request(path, scopedSignal, method, body, options, responseMode);
    } catch (error) {
      // A collection 404 stays in the authorized Sessions view, including stale cursors.
      const historyList = path === '/sessions' || path.startsWith('/sessions?');
      const unavailablePage = historyList && error instanceof GateProblem
        && error.status === 404 && error.code === 'resource_unavailable';
      const unavailableDashboardSession = view === 'dashboard' && /^\/sessions\/[^/?]+(?:\/analytics)?$/.test(path)
        && error instanceof GateProblem && error.status === 404;
      const missingLocalKey = path === '/device-keys/unwrap' && error instanceof GateProblem
        && error.status === 404 && error.code === 'resource_unavailable';
      const optionalClipUnavailable = (path.startsWith('/clips/') || path.endsWith('/clip')) && error instanceof GateProblem
        && ['resource_unavailable', 'capture_expired'].includes(error.code);
      const optionalEvidenceUnavailable = error instanceof GateProblem && error.status === 404
        && (path.startsWith('/analysis/what-if/') || path.endsWith('/emergency/sequences')
          || path.startsWith('/analysis/studio/'));
      const rejectedDeletion = (method === 'DELETE' || path.endsWith('/deletion'))
        && error instanceof GateProblem && error.status === 404;
      const optionalConnectionError = (
          path === '/connections/mcp'
          || path.startsWith('/connections/mcp/')
          || path.startsWith('/connections/chat')
          || path.startsWith('/mcp/')
          || path === '/reports'
          || path.startsWith('/reports?')
          || path.startsWith('/reports/')
        )
        && error instanceof GateProblem && error.status !== 401
        && !['authentication_required', 'verification_required', 'account_restricted', 'controlled_use_required'].includes(error.code);
      if (!scopedSignal.aborted && !unavailablePage && !unavailableDashboardSession
        && !missingLocalKey && !optionalClipUnavailable && !optionalEvidenceUnavailable && !rejectedDeletion
        && !optionalConnectionError) {
        showAccessProblem(error);
      }
      throw error;
    }
  };
  const requestSessionView: GateRequest = requestPrivateView;
  const requestClipMedia = (path: string, signal: AbortSignal): Promise<Blob> =>
    requestPrivateView(path, signal, 'GET', undefined, undefined, 'clip');
  const requestStudyDownload = (path: string, signal: AbortSignal): Promise<Blob> =>
    requestPrivateView(path, signal, 'GET', undefined, undefined, 'studyAggregate');
  const requestDatasetDownload = (path: string, signal: AbortSignal): Promise<Blob> =>
    requestPrivateView(path, signal, 'GET', undefined, undefined, 'datasetCsv');
  const requestReportDownload = (path: string, signal: AbortSignal, format: 'pdf' | 'docx'): Promise<Blob> =>
    requestPrivateView(path, signal, 'GET', undefined, undefined, format === 'pdf' ? 'reportPdf' : 'reportDocx');

  function clearPrivateView(next: View, contact?: string) {
    if (next === 'restricted' && activeViewRef.current !== 'restricted') {
      setMonitoringStopped(activeViewRef.current === 'session');
    }
    if (next === 'signIn' || next === 'signingOut' || next === 'restricted' || next === 'accountDeleted') forgetOverviewReturn();
    if (view === 'readiness' || view === 'session') window.dispatchEvent(new Event('rafiq:camera-cleanup'));
    requestScope.current?.abort();
    window.clearTimeout(linkExpiryTimer.current);
    if (panel.current && activeViewRef.current !== next) panel.current.hidden = true;
    if (next === 'signIn' || next === 'verification' || next === 'restricted'
      || next === 'signingOut' || next === 'signOutFailed' || next === 'accountDeleted') {
      clearHistoryReturn();
      clearClipOrigin();
      forgetPendingReplay();
    }
    currentAccount.current = null;
    setSettingsAccountId(undefined);
    setPrivacyEmail('');
    inFlight.current = false;
    endingSession.current = false;
    setVerified(false);
    setProfile(null);
    if (next !== 'unavailable' && next !== 'checking') {
      setProfileDraft(null);
      setPreferencesDraft(null);
    }
    setConditions(null);
    setSelectedVersion(null);
    setSaving(false);
    setMessage('');
    setSupportContact(contact);
    setView(next);
  }

  function showAccessProblem(error: unknown): boolean {
    if (!(error instanceof GateProblem)) return false;
    switch (error.code) {
      case 'authentication_required':
        clearPrivateView('signIn');
        notifyPrivateAccess({ type: 'authorityExpired', sessionId });
        return true;
      case 'verification_required':
        clearPrivateView('verification');
        notifyPrivateAccess({ type: 'authorityExpired', sessionId });
        return true;
      case 'account_restricted': {
        const contact = error.supportContact ?? defaultSupportContact;
        sessionStorage.removeItem(returnKey);
        clearPrivateMemory(currentAccount.current ?? undefined);
        clearPrivateView('restricted', contact);
        notifyPrivateAccess({ type: 'restricted', userId, sessionId, supportContact: contact });
        return true;
      }
      case 'controlled_use_required':
        clearHistoryReturn();
        clearClipOrigin();
        setProfileDraft(null);
        setPreferencesDraft(null);
        clearPrivateView('checking');
        window.location.replace(accountPath(scopedEntry.current, false, mcpTicket));
        return true;
      case 'resource_unavailable':
        clearPrivateView('unavailableLink');
        return true;
      default:
        return false;
    }
  }

  async function loadConditions(signal: AbortSignal) {
    if (destination) {
      window.location.replace(accountPath(scopedEntry.current, false, mcpTicket));
      return;
    }
    setView('onboarding');
    try {
      const result = await request('/account/controlled-use', signal);
      if (typeof result.version !== 'string' || !sections.every(([key]) => typeof result[key] === 'string')) throw new Error();
      if (displayedVersion.current && displayedVersion.current !== result.version) {
        setSelectedVersion(null);
        conditionsChanged.current = true;
      }
      displayedVersion.current = result.version;
      setConditions(result);
      setMessage(conditionsChanged.current ? 'The conditions changed. Review this version and accept it to continue.' : '');
    } catch (error) {
      if (signal.aborted) return;
      if (!showAccessProblem(error)) {
        setMessage('The current conditions could not be loaded. Try again or sign out.');
      }
    }
  }

  async function openDestination(target: PrivateDestination, accountId: string, signal: AbortSignal) {
    if (isSettingsEntry(target)) {
      if (destination === target) setView(target);
      else {
        const suffix = target === 'mcp-authorize' && mcpTicket ? `?ticket=${encodeURIComponent(mcpTicket)}`
          : target === 'report' && reportId ? `?id=${encodeURIComponent(reportId)}`
            : '';
        window.location.replace(privatePath(target) + suffix);
      }
      return;
    }
    const method = linkId === undefined && target === 'readiness' ? 'POST' : 'GET';
    const routeSession = target === 'session' || target === 'summary' || target === 'detail' ? sessionIdFromLocation() : null;
    if ((target === 'session' || target === 'summary' || target === 'detail') && !routeSession) throw new Error();
    const path = linkId !== undefined ? '/account/links/' + encodeURIComponent(linkId)
      : method === 'POST' ? '/account/readiness'
        : routeSession ? '/account/session-context?' + new URLSearchParams({
          sessionId: routeSession, destination: target === 'detail' ? 'summary' : target,
        })
        : '/account/workspace';
    try {
      const requestStarted = performance.now();
      const context = await request(path, signal, method);
      const contextDestination = target === 'detail' ? 'summary' : target;
      if (context.destination !== contextDestination || !accountId || !context.accountId || !context.acceptedVersion) throw new Error();
      if (context.accountId !== accountId) throw new GateProblem('authentication_required');
      if (typeof context.deviceId === 'string' && /^[0-9a-f-]{36}$/i.test(context.deviceId)) {
        setContextDeviceId(context.deviceId);
      }
      setAcceptedVersion(context.acceptedVersion);
      if (linkId !== undefined) {
        if (!Number.isSafeInteger(context.expiresInMs)) throw new Error();
        const remaining = context.expiresInMs - (performance.now() - requestStarted);
        if (remaining <= 0) throw new GateProblem('resource_unavailable');
        window.clearTimeout(linkExpiryTimer.current);
        if (remaining <= 2_147_483_647) {
          linkExpiryTimer.current = window.setTimeout(() => {
            if (!signal.aborted) clearPrivateView('unavailableLink');
          }, Math.floor(remaining));
        }
      }
      if (destination !== target) {
        window.location.replace(privatePath(target));
        return;
      }
      if (target === 'dashboard') sessionStorage.removeItem(returnKey);
      const monitoringActive = monitoringFixture || liveRuntime;
      setSyntheticDispatch(monitoringActive && (context.syntheticDispatch === true || context.emergencyDispatch === true));
      if (target === 'session') {
        if (endingSession.current) return;
        const mode = context.operatingMode;
        if (mode !== undefined && mode !== 'stationary' && mode !== 'supervised') throw new Error();
        const admitted = admittedSupervision.current;
        const active = monitoringActive && routeSession && mode === 'supervised'
          && context.sessionId === routeSession && context.state === 'active' && !signal.aborted
          && ((admitted?.sessionId === routeSession && admitted.signal === signal)
            || takeSupervisorHandoff(accountId, routeSession, sessionId));
        admittedSupervision.current = active ? { sessionId: routeSession, signal } : null;
        setSupervision(active ? 'supervised' : mode === 'supervised' || admitted ? 'interrupted' : 'stationary');
      }
      setView(target);
    } catch (error) {
      if (error instanceof GateProblem && error.code === 'controlled_use_required') {
        conditionsChanged.current = true;
        if (destination) clearPrivateView('checking');
        setConditions(null);
        setSelectedVersion(null);
        await loadConditions(signal);
      } else {
        throw error;
      }
    }
  }

  function checkSettingsAccount(account: Record<string, unknown>, owner: string | null) {
    if (account.accountId !== owner || !owner) throw new GateProblem('authentication_required');
    if (account.status === 'onboardingRequired') throw new GateProblem('controlled_use_required');
    if (account.status !== 'active' || account.verified !== true) throw new Error();
  }

  function applyProfile(account: ProfileAccount) {
    setProfile(account);
    setProfileDraft((current) => current?.accountId === account.accountId && current.value === (account.displayName ?? '')
      ? null : current);
  }

  async function requestProfile(displayName?: string) {
    const signal = requestScope.current?.signal;
    const owner = currentAccount.current;
    if (!signal || signal.aborted || !owner) throw new Error();
    const version = ++profileRequestVersion.current;
    editingProfile.current = true;
    try {
      const result = await request('/account', signal, displayName === undefined ? 'GET' : 'PATCH',
        displayName === undefined ? undefined : { displayName });
      checkSettingsAccount(result, owner);
      const refreshed = profileAccount(result);
      if (version === profileRequestVersion.current) applyProfile(refreshed);
    } catch (error) {
      if (!signal.aborted && showAccessProblem(error)) signal.throwIfAborted();
      throw error;
    } finally {
      if (version === profileRequestVersion.current) editingProfile.current = false;
    }
  }

  async function requestPreferences(localSignal: AbortSignal, draft?: Preferences) {
    const scope = requestScope.current;
    const owner = currentAccount.current;
    if (!scope || !owner) throw new Error();
    const signal = AbortSignal.any([scope.signal, localSignal]);
    try {
      const result = await request('/account/preferences', signal, draft === undefined ? 'GET' : 'PUT', draft);
      if (owner !== currentAccount.current) throw new GateProblem('authentication_required');
      return parsePreferences(result);
    } catch (error) {
      if (!signal.aborted) showAccessProblem(error);
      throw error;
    }
  }

  async function requestRecordingConsent(localSignal: AbortSignal, change?: RecordingChange) {
    const scope = requestScope.current;
    const owner = currentAccount.current;
    if (!scope || !owner) throw new Error();
    const signal = AbortSignal.any([scope.signal, localSignal]);
    try {
      const result = await request('/recording-consent', signal, change ? 'PUT' : 'GET', change);
      if (owner !== currentAccount.current) throw new GateProblem('authentication_required');
      return parseRecordingConsent(result);
    } catch (error) {
      if (error instanceof GateProblem && error.code === 'recording_consent_changed') {
        throw new RecordingRevisionConflict();
      }
      if (!signal.aborted) showAccessProblem(error);
      throw error;
    }
  }

  async function requestAcceptedVersion(localSignal: AbortSignal) {
    const scope = requestScope.current;
    const owner = currentAccount.current;
    if (!scope || !owner) throw new Error();
    const signal = AbortSignal.any([scope.signal, localSignal]);
    try {
      const result = await request('/account/workspace', signal);
      if (owner !== currentAccount.current || result.accountId !== owner) throw new GateProblem('authentication_required');
      if (typeof result.acceptedVersion !== 'string' || !result.acceptedVersion) throw new Error();
      setAcceptedVersion(result.acceptedVersion);
      return result.acceptedVersion;
    } catch (error) {
      if (!signal.aborted) showAccessProblem(error);
      throw error;
    }
  }

  const requestAdmission: RequestAdmission = async (sessionId, localSignal, payload) => {
    const scope = requestScope.current;
    const owner = currentAccount.current;
    if (!scope || !owner) throw new Error();
    const signal = AbortSignal.any([scope.signal, localSignal]);
    try {
      const value = await request('/sessions/' + sessionId, signal, 'PUT', payload);
      if (owner !== currentAccount.current) throw new GateProblem('authentication_required');
      return { state: 'received', value };
    } catch (error) {
      if (!signal.aborted && showAccessProblem(error)) signal.throwIfAborted();
      if (error instanceof GateProblem && error.status !== undefined && error.status >= 400 && error.status < 500
        && error.status !== 408 && error.status !== 429
        && typeof error.code === 'string') return { state: 'rejected', code: error.code };
      throw error;
    }
  };

  async function recheckSettings(view: View, owner: string | null, signal: AbortSignal) {
    if (view === 'privacy' && confirmingAccountDeletion.current) return;
    const version = profileRequestVersion.current;
    const canRefresh = view === 'profile' && !editingProfile.current;
    const account = await request('/account', signal);
    checkSettingsAccount(account, owner);
    if (canRefresh && version === profileRequestVersion.current) applyProfile(profileAccount(account));
  }

  function leaveReadiness() {
    window.dispatchEvent(new Event('rafiq:camera-cleanup'));
    restoreStartFocus.current = true;
    try { sessionStorage.setItem(returnFocusKey, '1'); } catch { /* session storage may be unavailable */ }
    window.location.assign(privatePath('dashboard'));
  }

  function retry() {
    clearPrivateView('checking');
    setAttempt((value) => value + 1);
  }

  const onPrivateAccessChange = useEffectEvent((change: Parameters<typeof notifyPrivateAccess>[0]) => {
    if (signingOut.current) return;
    if (change.type === 'accountDeleted') {
      if (change.userId !== userId) return;
      void finishAccountDeletion(change.accountId, false);
      return;
    }
    if ('resourceId' in change) {
      if (change.accountId !== currentAccount.current) return;
      if (change.type === 'sessionDeleted' && sessionIdFromLocation() === change.resourceId) {
        clearPrivateView('unavailableLink');
      } else if (view === 'replay' || view === 'clips' || view === 'sessions' || view === 'detail' || isAnalysisEntry(view)) {
        retry();
      }
      return;
    }
    const clearCurrent = () => {
      void (currentAccount.current
        ? clearPrivateStoreForOwner(currentAccount.current)
        : clearPrivateStores());
    };
    if (change.type === 'identityChanged' && sessionIdFromLocation() === change.sessionId) {
      void clearPrivateStoreForOwner(currentAccount.current ?? '');
      sessionStorage.removeItem(returnKey);
      clearPrivateView('signIn');
      return;
    }
    if (change.type === 'restricted') {
      if (change.userId !== userId || view === 'signIn') return;
      clearHistoryReturn();
      clearCurrent();
      sessionStorage.removeItem(returnKey);
      if (change.sessionId === sessionId) clearPrivateView('restricted', change.supportContact);
      else retry();
      return;
    }
    if (change.sessionId !== sessionId) return;
    clearCurrent();
    if (change.type === 'signedOut') {
      forgetReadinessReturn();
      // Preserve a local fence when the initiating tab could not write shared storage.
      rememberPendingSignOut(sessionId, true);
    }
    if (view !== 'restricted' && view !== 'verification' || change.type !== 'authorityExpired') {
      clearPrivateView('signIn');
    }
  });

  function restoreDashboardFocus() {
    const previous = dashboardFocus.current;
    dashboardFocus.current = null;
    if (previous?.isConnected && document.activeElement === document.body) previous.focus({ preventScroll: true });
  }

  const resumePage = useEffectEvent(async () => {
    if (document.hidden || !suspendedPage.current) return;
    suspendedPage.current = false;
    if (view === 'restricted' || view === 'signIn' || view === 'signingOut' || view === 'signOutFailed') {
      if (panel.current) panel.current.hidden = false;
      return;
    }
    if (isSettingsEntry(view) || view === 'summary' || view === 'detail' || view === 'dashboard') {
      const controller = new AbortController();
      requestScope.current = controller;
      const { signal } = controller;
      try {
        const accountId = currentAccount.current;
        await recheckSettings(view, accountId, signal);
        if ((view === 'summary' || view === 'detail' || view === 'dashboard') && accountId) {
          await openDestination(view, accountId, signal);
        }
        if (signal.aborted) return;
        if (view === 'monitoring' || view === 'privacy') setPreferencesResume((count) => count + 1);
        setPrivateReadGeneration((generation) => generation + 1);
        setSessionReadsActive(true);
        if (panel.current) panel.current.hidden = false;
      } catch (error) {
        if (!signal.aborted && !showAccessProblem(error)) clearPrivateView('unavailable');
      }
      return;
    }
    retry();
  });

  useEffect(() => {
    const unsubscribe = listenForPrivateAccess((change) => onPrivateAccessChange(change));
    const conceal = () => {
      suspendedPage.current = true;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && panel.current?.contains(focused)) dashboardFocus.current = focused;
      if (window.location.pathname === privatePath('readiness')) {
        window.dispatchEvent(new Event('rafiq:camera-cleanup'));
      }
      if (panel.current) panel.current.hidden = true;
      requestScope.current?.abort();
      setSessionReadsActive(false);
      window.clearTimeout(linkExpiryTimer.current);
    };
    const onVisibility = () => {
      if (document.hidden) conceal();
      else void resumePage();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void resumePage();
    };
    window.addEventListener('pagehide', conceal);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibility);
    if (document.hidden) conceal();
    return () => {
      unsubscribe();
      window.removeEventListener('pagehide', conceal);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const recheckDestination = useEffectEvent(async () => {
    const signal = requestScope.current?.signal;
    const accountId = currentAccount.current;
    if (!signal || signal.aborted || !accountId) return;
    if (view === 'privacy' && confirmingAccountDeletion.current) return;
    if (view === 'session' && endingSession.current) return;
    if (view === 'session' && typeof navigator !== 'undefined' && navigator.onLine === false) return;
    try {
      if (isSettingsEntry(view)) {
        await recheckSettings(view, accountId, signal);
      } else if (view === 'dashboard' || view === 'readiness' || view === 'session'
        || view === 'summary' || view === 'detail') {
        await openDestination(view, accountId, signal);
      }
    } catch (error) {
      if (view === 'privacy' && confirmingAccountDeletion.current) return;
      if (view === 'session' && endingSession.current) return;
      if (signal.aborted || showAccessProblem(error)) return;
      if (view === 'session' && !(error instanceof GateProblem)) return;
      clearPrivateView('unavailable');
    }
  });

  useEffect(() => {
    if (view !== 'dashboard' && view !== 'readiness' && view !== 'session' && view !== 'summary'
      && view !== 'detail' && !isSettingsEntry(view)) return;
    // Bound the lifetime of a visible view while Clerk and resource state can change remotely.
    const timer = window.setInterval(() => void recheckDestination(), destinationRecheckInterval);
    if (view !== 'session') {
      return () => window.clearInterval(timer);
    }
    const onOnline = () => void recheckDestination();
    window.addEventListener('online', onOnline);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [view]);

  async function accept() {
    const signal = requestScope.current?.signal;
    if (!conditions || !accepted || !signal || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setMessage('');
    try {
      const account = await request('/account/controlled-use', signal, 'PUT', { version: conditions.version, accepted: true });
      currentAccount.current = account.accountId;
      await openDestination(privateDestination(scopedEntry.current) ?? 'dashboard', account.accountId, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GateProblem && error.code === 'controlled_use_changed') {
        conditionsChanged.current = true;
        setSelectedVersion(null);
        setConditions(null);
        heading.current?.focus();
        await loadConditions(signal);
      } else if (!showAccessProblem(error)) {
        setMessage('We could not confirm acceptance. Try again. It is safe to retry this version.');
        submit.current?.focus();
      }
    } finally {
      if (!signal.aborted) {
        inFlight.current = false;
        setSaving(false);
      }
    }
  }

  async function exit(redirectUrl: string, preserveReturn = false) {
    if (signingOut.current) return;
    void clearPrivateStoreForOwner(currentAccount.current ?? '');
    signingOut.current = true;
    signOutRedirect.current = redirectUrl;
    if (!preserveReturn) forgetReadinessReturn();
    clearPrivateView('signingOut');
    setPendingSignOut(sessionId, true);
    try {
      notifyPrivateAccess({ type: 'signedOut', sessionId });
    } catch {
      // Other tabs can still observe the storage marker.
    }
    try {
      await clerk.signOut({ sessionId, redirectUrl });
      setPendingSignOut(sessionId, false);
    } catch {
      signingOut.current = false;
      setView('signOutFailed');
    }
  }

  async function finishAccountDeletion(accountId: string, broadcast = true) {
    if (signingOut.current) return;
    signingOut.current = true;
    rememberPendingSignOut(sessionId, true);
    forgetReadinessReturn();
    clearPrivateView('accountDeleted');
    try {
      if (broadcast && userId) notifyPrivateAccess({ type: 'accountDeleted', userId, accountId });
    } catch { /* authoritative revocation still applies across sessions */ }
    await Promise.allSettled([clearPrivateStoreForOwner(accountId), clearLocalClips(accountId)]);
    if (!broadcast) return;
    try { sessionStorage.setItem(accountDeletionAcknowledgment, '1'); } catch { /* optional storage */ }
    try {
      await clerk.signOut({ sessionId, redirectUrl: '/account/deleted' });
      setPendingSignOut(sessionId, false);
    } catch {
      // Access is already revoked and the browser remains fenced.
    }
  }

  const primaryEmail = user?.primaryEmailAddress;
  if (view === 'verification' && primaryEmail) {
    return <div ref={panel}><VerifyEmail key={primaryEmail.id} address={primaryEmail.emailAddress}
      send={async () => { await primaryEmail.prepareVerification({ strategy: 'email_code' }); }}
      verify={async (code) => {
        const email = await primaryEmail.attemptVerification({ code });
        if (email.verification.status !== 'verified') return false;
        setVerified(true);
        retry();
        return true;
      }}
      changeEmail={() => exit(signInPath('account'))} /></div>;
  }

  if (view === 'profile' && profile) {
    return <div ref={panel} className="driver-private">
      <SettingsLayout current="profile" heading={heading}>
        <DriverProfile account={profile} requestProfile={requestProfile} signOut={() => void exit('/')}
          draftValue={profileDraft?.accountId === profile.accountId ? profileDraft.value : undefined}
          changeDraft={(value) => setProfileDraft(value === undefined ? null : { accountId: profile.accountId, value })}
          canManageIdentity={identityManagementEnabled && user?.deleteSelfEnabled === false}
          appleOrigin={appleOrigin} appleLinkResult={appleLinkResult} />
      </SettingsLayout>
    </div>;
  }

  if (destination === 'session' && (view === 'session' || view === 'checking' || view === 'unavailable')) {
    const id = sessionIdFromLocation();
    return <div ref={panel} className="driver-private">
      {view === 'session' && id && supervision === 'interrupted' ? <MonitoringNotice>
        <h1 ref={heading} tabIndex={-1}>Supervised session interrupted</h1>
        <div className="monitor-card">
          <p className="monitor-label"><PenIcon name="shield-off" size={19} />Live observation ended</p>
          <p>Supervisor authorization ended with the monitoring tab. Open session recovery while stationary.</p>
          <Link className="monitor-button" data-tone="primary" href={sessionHref('summary', id)}>Open session recovery</Link>
        </div>
      </MonitoringNotice> : view === 'session' && id ? <LiveSession sessionId={id} accountId={currentAccount.current ?? ''}
        boundDeviceId={contextDeviceId} fixture={monitoringFixture} liveRuntime={liveRuntime} supervised={supervision === 'supervised'}
        syntheticDispatch={syntheticDispatch}
        request={(async (path, signal, method, body, options) => {
          try {
            return await request(path, signal, method, body, options);
          } catch (error) {
            if (error instanceof GateProblem && error.code === 'account_restricted') {
              showAccessProblem(error);
            }
            throw error;
          }
        }) as GateRequest}
        headingRef={heading}
        onEndingChange={(active) => { endingSession.current = active; }}
        onEnded={(sessionId) => window.location.assign(sessionHref('summary', sessionId))} />
        : <MonitoringNotice>
          <h1 ref={heading} tabIndex={-1}>{titles[view]}</h1>
          <div className="monitor-card">{view === 'checking' ? <p role="status">Checking account status…</p>
            : <>
              <p role="alert">This session is unavailable.</p>
              <button className="monitor-button" type="button" onClick={retry}>Retry</button>
            </>}</div>
        </MonitoringNotice>}
    </div>;
  }

  if (destination === 'summary' && (view === 'summary' || view === 'checking' || view === 'unavailable')) {
    const id = sessionIdFromLocation();
    return <div ref={panel} className="driver-private outcome-shell rafiq-theme">
      <a className="driver-skip" href="#driver-content">Skip to content</a>
      <DriverNavigation current="sessions" startAction />
      {view === 'summary' && id ? <SessionSummary sessionId={id} accountId={currentAccount.current ?? ''} boundDeviceId={contextDeviceId}
        request={requestSessionView} active={sessionReadsActive} fixture={monitoringFixture} liveRuntime={liveRuntime} headingRef={heading} />
        : <div className="session-outcome">
          <OutcomeHeader title={titles[view]} headingRef={heading} working={view === 'checking' ? 'Checking account status' : ''}>
            {view === 'checking' ? <p role="status">Checking account status…</p>
              : <>
                <p role="alert">This summary is unavailable.</p>
                <button className="outcome-button" type="button" onClick={retry}>
                  <PenIcon name="rotate-ccw" />Retry</button>
              </>}
          </OutcomeHeader>
        </div>}
    </div>;
  }

  if (destination === 'detail' && (view === 'detail' || view === 'checking' || view === 'unavailable')) {
    const id = sessionIdFromLocation();
    return <div ref={panel} className="driver-private">
      <SettingsLayout current="sessions" heading={heading} title="Session Detail"
        beforeHeading={<Link className="review-back" href={historyBackHref()} prefetch={false}>Back to Sessions</Link>}>
        {view === 'detail' && id ? <SessionDetail key={sessionId + ':' + id} sessionId={id} accountId={currentAccount.current ?? ''} authorityId={sessionId}
          request={requestSessionView} download={requestDatasetDownload} active={sessionReadsActive} headingRef={heading} syntheticDispatch={syntheticDispatch}
          fixtureAnalytics={monitoringFixture || liveRuntime} />
          : view === 'checking' ? <p role="status">Checking account status…</p>
            : <><p role="alert">This session detail is unavailable.</p>
              <button className="entry-action" type="button" onClick={retry}>Retry</button></>}
      </SettingsLayout>
    </div>;
  }

  if (destination === 'overview' && (view === 'overview' || view === 'checking' || view === 'unavailable')) {
    return <div ref={panel} className="driver-private">
      <SettingsLayout current="overview" heading={heading}>
        {view === 'overview' && settingsAccountId ? (monitoringFixture || liveRuntime)
          ? <PersonalOverview key={sessionId + ':' + settingsAccountId}
            accountId={settingsAccountId} authorityId={sessionId} active={sessionReadsActive}
            generation={privateReadGeneration} request={requestSessionView} />
          : <p>Personal Overview is unavailable in this environment.{' '}
            <Link href={privatePath('dashboard')} prefetch={false}>Return to Dashboard</Link></p>
          : view === 'checking' ? <p role="status">Checking account status…</p>
            : <><p role="alert">Couldn’t check account access.</p>
              <button type="button" onClick={retry}>Retry</button></>}
      </SettingsLayout>
    </div>;
  }

  if ((destination === 'clips' || destination === 'replay')
    && (view === destination || view === 'checking' || view === 'unavailable')) {
    const value = view === 'replay' ? new URL(window.location.href).searchParams.get('clip') : null;
    const clipId = clipUuid(value) ? value : null;
    if (view === 'replay' && settingsAccountId) return <div ref={panel} className="driver-private">
      <ClipPlayer key={clipId} clipId={clipId} accountId={settingsAccountId} heading={heading}
        authorityId={sessionId} active={sessionReadsActive} generation={privateReadGeneration}
        request={requestSessionView} media={requestClipMedia} onUnavailable={unavailableResource} />
    </div>;
    const loadingClip = destination === 'replay' && view === 'checking';
    return <div ref={panel} className="driver-private">
      <SettingsLayout current="clips" heading={heading} title={loadingClip ? 'Loading clip' : privateTitles[destination]}
        beforeHeading={destination === 'replay' && <Link className="review-back" href={privatePath('clips')} prefetch={false}>
          <PenIcon name="arrow-left" />Back to clips</Link>}>
        {view === 'clips' && settingsAccountId ? <ClipLibrary accountId={settingsAccountId} authorityId={sessionId}
          active={sessionReadsActive} generation={privateReadGeneration} request={requestSessionView} />
          : loadingClip ? <ClipPlaceholder />
            : view === 'checking' ? <p role="status">Checking account status…</p>
              : <><p role="alert">Couldn’t check account access.</p>
                <button type="button" onClick={retry}>Retry</button></>}
      </SettingsLayout>
    </div>;
  }

  if (destination && isAnalysisEntry(destination) && (view === destination || view === 'checking' || view === 'unavailable')) {
    return <div ref={panel} className="driver-private analysis-shell rafiq-theme">
      <SettingsLayout current="analysis" heading={heading} showStart={view === destination}
        title={destination === 'what-if' && whatIfRunId ? 'What-If comparison' : privateTitles[destination]}>
        <AnalysisNavigation current={destination} />
        {view === 'what-if' && <WhatIfSources key={sessionId} sourceId={whatIfSourceId} runId={whatIfRunId}
          authority={sessionId} request={requestSessionView} active={sessionReadsActive} generation={privateReadGeneration} />}
        {view === 'studio' && <ExperimentStudio key={sessionId} active={sessionReadsActive} request={requestSessionView}
          download={requestStudyDownload} />}
        {view === 'benchmark' && <Benchmark key={sessionId} releaseId={benchmarkReleaseId}
          request={requestSessionView} active={sessionReadsActive} generation={privateReadGeneration} />}
        {view === 'analysis' && <p>Choose What-If, Experiment Studio, or Benchmark above to inspect validated analysis evidence.</p>}
        {view === 'checking' && <p role="status">Checking account status…</p>}
        {view === 'unavailable' && <><p role="alert">Couldn’t check account access.</p>
          <button type="button" onClick={retry}>Retry</button></>}
      </SettingsLayout>
    </div>;
  }

  if (destination === 'monitoring' && (view === 'monitoring' || view === 'checking' || view === 'unavailable')) {
    return <div ref={panel} className="driver-private">
      <SettingsLayout current="monitoring" heading={heading}>
        {view === 'monitoring' && settingsAccountId ? <MonitoringSettings request={requestPreferences}
          recording={{ accountId: settingsAccountId, request: requestRecordingConsent }} resume={preferencesResume}
          draft={preferencesDraft?.value} changeDraft={(value) => {
            const accountId = currentAccount.current;
            setPreferencesDraft(value && accountId ? { accountId, value } : null);
          }} />
          : view === 'checking' ? <p role="status">Checking account status…</p>
          : <>
            <p role="alert">Couldn’t check account access.</p>
            <button className="entry-action" type="button" onClick={retry}>Retry</button>
          </>}
      </SettingsLayout>
    </div>;
  }

  if (destination === 'emergency-contacts' && (view === destination || view === 'checking' || view === 'unavailable')) {
    return <div className="driver-private" ref={panel}>
      <SettingsLayout current={destination} heading={heading}>
        {fromReadiness && <p><Link href={privatePath('readiness')} prefetch={false}>Return to stationary readiness</Link></p>}
        {view === destination && settingsAccountId
          ? <EmergencyContactsSettings key={settingsAccountId} active={sessionReadsActive} request={requestSessionView} />
          : view === 'unavailable' ? <p><button className="entry-action" onClick={retry}>Retry account check</button></p>
            : <p role="status">Checking account status…</p>}
      </SettingsLayout>
    </div>;
  }

  if ((destination === 'connections' || destination === 'chat-connection' || destination === 'chat')
    && (view === destination || view === 'checking' || view === 'unavailable')) {
    const layoutCurrent = destination === 'chat' ? 'chat' : destination === 'chat-connection' ? 'chat-connection' : 'connections';
    const beforeHeading = destination === 'chat' ? (
      <div className="chat-topbar">
        <p className="connections-back">
          <Link
            href={privatePath('connections')}
            prefetch={false}
            onClick={() => { if (isChatProvider(chatProvider)) rememberReturnProvider(chatProvider); }}
          >
            <PenIcon name="arrow-left" />Back to Connections
          </Link>
        </p>
        {isChatProvider(chatProvider) && (
          <button
            type="button"
            className="entry-action entry-secondary"
            onClick={() => {
              if (closeChatAction.current) {
                closeChatAction.current();
              } else {
                rememberReturnProvider(chatProvider);
                router.push(privatePath('connections'));
              }
            }}
          >
            <PenIcon name="x" />Close chat
          </button>
        )}
      </div>
    ) : destination === 'chat-connection' ? (
      <p className="connections-back">
        <Link
          href={privatePath('connections')}
          prefetch={false}
          onClick={() => { if (isChatProvider(chatProvider)) rememberReturnProvider(chatProvider); }}
        >
          <PenIcon name="arrow-left" size={17} />Back to Connections
        </Link>
      </p>
    ) : (
      // D23 page introduction: Back returns to the originating Settings, Privacy or Reports context.
      <div className="connections-intro">
        <button type="button" className="entry-action entry-secondary"
          onClick={() => { if (window.history.length > 1) router.back(); else router.push(privatePath('profile')); }}>
          <PenIcon name="arrow-left" />Back
        </button>
      </div>
    );
    return <div ref={panel} className="driver-private">
      <SettingsLayout current={layoutCurrent} heading={heading} title={privateTitles[destination]}
        beforeHeading={beforeHeading}>
        {view === 'connections' && settingsAccountId ? (
          <ConnectionsSettings key={settingsAccountId} active={sessionReadsActive}
            generation={privateReadGeneration} request={requestSessionView} />
        ) : view === 'chat-connection' && settingsAccountId ? (
          <ChatConnectionSettings key={settingsAccountId + ':' + (chatProvider ?? '')}
            provider={chatProvider} active={sessionReadsActive}
            generation={privateReadGeneration} request={requestSessionView} />
        ) : view === 'chat' && settingsAccountId ? (
          <TemporaryChat key={settingsAccountId + ':' + (chatProvider ?? '')}
            accountId={settingsAccountId}
            provider={chatProvider} active={sessionReadsActive}
            generation={privateReadGeneration} request={requestSessionView}
            closeActionRef={closeChatAction} />
        ) : view === 'checking' ? (
          <p role="status">Checking account status…</p>
        ) : (
          <>
            <p role="alert">Couldn’t check account access.</p>
            <button className="entry-action" type="button" onClick={retry}>Retry</button>
          </>
        )}
      </SettingsLayout>
    </div>;
  }

  if ((destination === 'mcp-authorize' || destination === 'reports' || destination === 'report')
    && (view === destination || view === 'checking' || view === 'unavailable')) {
    const layoutCurrent = destination === 'mcp-authorize' ? 'mcp-authorize' : destination === 'report' ? 'report' : 'reports';
    return <div ref={panel} className="driver-private">
      <SettingsLayout current={layoutCurrent} heading={heading} title={privateTitles[destination]}>
        {view === 'mcp-authorize' && settingsAccountId ? (
          <McpAuthorization key={settingsAccountId + ':' + (mcpTicket ?? '')}
            ticket={mcpTicket} accountEmail={privacyEmail} request={requestSessionView} />
        ) : view === 'reports' && settingsAccountId ? (
          <ReportsList key={settingsAccountId} active={sessionReadsActive}
            generation={privateReadGeneration} request={requestSessionView} />
        ) : view === 'report' && settingsAccountId ? (
          <ReportDetail key={settingsAccountId + ':' + (reportId ?? '')}
            reportId={reportId} active={sessionReadsActive}
            generation={privateReadGeneration} request={requestSessionView}
            download={requestReportDownload} onUnavailable={unavailableResource} />
        ) : view === 'checking' ? (
          <p role="status">Checking account status…</p>
        ) : (
          <>
            <p role="alert">Couldn’t check account access.</p>
            <button className="entry-action" type="button" onClick={retry}>Retry</button>
          </>
        )}
      </SettingsLayout>
    </div>;
  }

  if (view === 'privacy' || view === 'sessions') {
    return <div ref={panel} className="driver-private">
      <SettingsLayout current={view} heading={heading}>
        {view === 'privacy' && settingsAccountId
          ? <PrivacySettings accountId={settingsAccountId} email={privacyEmail} recordingRequest={requestRecordingConsent}
            request={request} resume={preferencesResume} onDeleted={() => void finishAccountDeletion(settingsAccountId)}
            onConfirm={(confirming) => {
              confirmingAccountDeletion.current = confirming;
              if (!confirming) {
                const signal = requestScope.current?.signal;
                if (signal && !signal.aborted) void recheckSettings('privacy', settingsAccountId, signal)
                  .catch((error) => { if (!signal.aborted) showAccessProblem(error); });
              }
            }}
            onRejected={(error) => { if (error.status === 401 || error.status === 403) showAccessProblem(error); }} />
          : settingsAccountId ? <SessionHistory accountId={settingsAccountId} authorityId={sessionId}
            request={requestSessionView} active={sessionReadsActive} />
            : <p>Session history is currently unavailable.</p>}
        <Link className="pen-return-link" href={privatePath('profile')} prefetch={false}>Return to Profile</Link>
      </SettingsLayout>
    </div>;
  }

  if ((view === 'checking' || view === 'unavailable') && destination === 'profile') {
    return <div ref={panel} className="driver-private">
      <SettingsLayout current="profile" heading={heading}>
        {view === 'checking' ? <>
          <p role="status">Loading profile…</p>
          <div className="pen-profile-skeletons" aria-hidden="true">
            <span className="pen-profile-skeleton-field" />
            <span className="pen-profile-skeleton-line" />
          </div>
        </> : <div className="pen-alert-row">
          <Banner warning>Couldn’t load profile</Banner>
          <button className="pen-secondary-action" type="button" onClick={retry}>Retry</button>
        </div>}
      </SettingsLayout>
    </div>;
  }

  function unavailableResource() {
    // A late media/report failure cannot supersede a restriction or sign-out.
    if (!requestScope.current?.signal.aborted && activeViewRef.current === view) clearPrivateView('unavailableLink');
  }

  if (view === 'signingOut' || view === 'signOutFailed') return <div ref={panel}>
    <SignOutStatus heading={heading} retry={view === 'signOutFailed' ? () => void exit(signOutRedirect.current) : undefined} />
  </div>;

  if (view === 'onboarding') return <div ref={panel}>
    <ControlledUse heading={heading} conditions={conditions} updated={!!previousVersion && previousVersion !== conditions?.version} verified={verified}
      accepted={accepted} select={setSelectedVersion} message={message} saving={saving}
      submit={submit} accept={accept} retry={retry} signOut={() => void exit('/')} />
  </div>;

  if (view === 'restricted') return <div ref={panel}>
    <RestrictedAccount heading={heading} context={monitoringStopped ? 'monitoring' : 'records'}
      supportContact={supportContact} signIn={() => void exit(signInPath('account'))} />
  </div>;

  if (view === 'unavailableLink') return <div ref={panel}>
    <UnavailableLink heading={heading} signOut={() => void exit('/')}
      resource={destination === 'replay' || destination === 'report' ? destination : undefined}
      sessionReturn={destination === 'summary' || destination === 'session' || destination === 'detail'
        ? historyBackHref() : undefined} />
  </div>;

  if (view === 'accountDeleted') return <div ref={panel} className="rafiq-theme pen-deleted-shell">
    <div className="pen-deleted-card">
      <h1 ref={heading} tabIndex={-1}>Account access removed</h1>
      <p>Retained copies are due for purge within 30 days. <Link className="pen-arrow-link" href="/">Return to RAFIQ</Link></p>
    </div>
  </div>;

  return (
    <div ref={panel} className={view === 'dashboard' || view === 'readiness' ? 'driver-private driver-setup rafiq-theme' : undefined}>
      {(view === 'dashboard' || view === 'readiness') && <>
        <a className="driver-skip" href="#driver-content">Skip to content</a>
        <DriverNavigation current={view} />
      </>}
      <p className="entry-status" role="status">{saving ? 'Saving acceptance…' : view === 'checking' ? 'Checking account status…' : verified ? 'Email verified' : ''}</p>
      {view === 'dashboard' ? <div className="dashboard-header">
        <h1 id="driver-content" ref={heading} tabIndex={-1}><BlurText>Dashboard</BlurText></h1>
        {(monitoringFixture || liveRuntime) && <Link className="overview-link" href={privatePath('overview')} prefetch={false}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5">
            <path d="M2 14V8m5 6V2m5 12V5" />
          </svg>Personal Overview
        </Link>}
        <ShimmerButton ref={startSessionLink} className="start-session" href={privatePath('readiness')} prefetch={false}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M4 2l9 6-9 6z" />
          </svg>Start session
        </ShimmerButton>
      </div> : view === 'readiness' ? <div className="readiness-header">
        <h1 id="driver-content" ref={heading} tabIndex={-1} aria-label={titles[view]}><BlurText>Start session</BlurText></h1>
        <p>Complete setup while stationary.</p>
        {acceptedVersion && <span>Conditions accepted</span>}
      </div> : <h1 ref={heading} tabIndex={-1}>{titles[view]}</h1>}
      {view === 'dashboard' && <>
        {currentAccount.current && <DashboardReview key={currentAccount.current} accountId={currentAccount.current}
          active={sessionReadsActive} generation={privateReadGeneration} request={requestSessionView}
          onRevalidated={restoreDashboardFocus} />}
        {sessionReadsActive && currentAccount.current && <RecentSessions key={privateReadGeneration}
          accountId={currentAccount.current} request={requestSessionView} />}
      </>}
      {view === 'readiness' && <>
        {currentAccount.current && <SessionReadiness accountId={currentAccount.current} fixture={monitoringFixture}
          liveRuntime={liveRuntime} acceptedVersion={acceptedVersion} request={request as GateRequest}
          requestPreferences={requestPreferences} requestRecordingConsent={requestRecordingConsent}
          requestAcceptedVersion={requestAcceptedVersion} requestAdmission={requestAdmission} onCancel={leaveReadiness}
          onAdmitted={(id, operatingMode, client, stream) => {
            if (monitoringFixture && !liveRuntime) {
              const accountId = currentAccount.current;
              if (operatingMode === 'supervised' && accountId) {
                offerSupervisorHandoff(accountId, id, sessionId);
                router.replace(sessionHref('session', id));
              } else {
                window.location.assign(sessionHref('session', id));
              }
              return;
            }
            const accountId = currentAccount.current;
            if (!accountId || !client || !stream) return false;
            if (operatingMode === 'supervised') {
              offerSupervisorHandoff(accountId, id, sessionId);
            }
            offerVisionHandoff(accountId, id, { client, stream });
            router.push(sessionHref('session', id));
            return true;
          }} />}
        <ReadinessPreferences request={requestPreferences} />
        <p><Link href={privatePath('emergency-contacts') + '?from=readiness'} prefetch={false}
          onClick={() => window.dispatchEvent(new Event('rafiq:camera-cleanup'))}>Emergency contacts</Link></p>
        <p><Link href={privatePath('dashboard')} prefetch={false} onClick={leaveReadiness}>Return to Dashboard</Link></p>
      </>}
      {view === 'verification' && <p>Confirm your email with Clerk before continuing.</p>}
      {view === 'unavailable' && <button className="entry-action" onClick={retry}>Retry account check</button>}
      <div className="entry-actions">
        <button className="entry-action entry-secondary" onClick={() => void exit(
          view === 'signIn' ? signInPath(scopedEntry.current, false, whatIfRunId, mcpTicket)
            : view === 'verification' ? signInPath('account') : '/',
          view === 'signIn',
        )}>
          {view === 'signIn' || view === 'verification' ? 'Return to sign in' : 'Sign out'}
        </button>
      </div>
    </div>
  );
}
