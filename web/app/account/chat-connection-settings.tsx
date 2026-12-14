'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, CompactArcLoader, PenIcon } from '../pen';
import {
  chatProviderName,
  hasApprovedDisclosure,
  isChatProvider,
  needsChatReconciliation,
  notifyChatLifecycle,
  parseChatConnection,
  parseChatConnections,
  parseLinkStart,
  rememberReturnProvider,
  type ChatConnection,
  type ChatProvider,
} from './chat-connection-contract';
import { PendingLine } from './pending-line';
import { GateProblem, type GateRequest } from './session-contract';

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; item: ChatConnection }
  | { status: 'failed' };

type ConsentPhase = 'idle' | 'saving' | 'failed';

function mapLinkFailureMessage(code: string, name: string): string {
  switch (code) {
    case 'link_cancelled':
    case 'access_denied':
      return `Connection canceled. You can try again with an eligible ${name} subscription.`;
    case 'link_state_expired':
    case 'expired':
      return 'This connection attempt expired. Start a fresh connection attempt.';
    case 'link_state_replayed':
      return 'This connection attempt was already used. Start a fresh connection attempt.';
    case 'subscription_ineligible':
    case 'ineligible_subscription':
      return `This subscription isn’t eligible for RAFIQ chat. Try again with another eligible subscription or return to Connections.`;
    case 'provider_unavailable':
    case 'server_error':
      return `${name} is temporarily unavailable. Try again shortly or return to Connections.`;
    case 'provider_not_qualified':
      return `${name} isn’t available in RAFIQ yet.`;
    default:
      return 'Couldn’t verify this connection attempt. Start a fresh connection attempt.';
  }
}

export function ChatConnectionSettings({ provider, active, generation, request }: {
  provider?: string;
  active: boolean;
  generation: number;
  request: GateRequest;
}) {
  const router = useRouter();
  const validProvider: ChatProvider | null = isChatProvider(provider) ? provider : null;
  const name = validProvider ? chatProviderName(validProvider) : 'chat provider';

  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<'idle' | 'opening' | 'checking'>('idle');
  const [linkError, setLinkError] = useState('');
  const [justLinked, setJustLinked] = useState(false);
  const [consentPhase, setConsentPhase] = useState<ConsentPhase>('idle');
  const [consentError, setConsentError] = useState('');
  const [justConsented, setJustConsented] = useState(false);

  const callbackHandled = useRef(false);
  const linkingRef = useRef(false);
  const consentSavingRef = useRef(false);
  const uncertainConsentVersion = useRef<string | null>(null);
  const startLinkController = useRef<AbortController | null>(null);
  const consentController = useRef<AbortController | null>(null);
  const consentHeadingRef = useRef<HTMLHeadingElement>(null);
  const confirmedHeadingRef = useRef<HTMLHeadingElement>(null);
  const linkErrorRef = useRef<HTMLParagraphElement>(null);
  const shouldFocusConsent = useRef(false);
  const shouldFocusConfirmed = useRef(false);

  const loadProviderStatus = async (target: ChatProvider, signal: AbortSignal): Promise<ChatConnection | null> => {
    const providers = parseChatConnections(await request('/connections/chat', signal));
    return providers.find((entry) => entry.provider === target) ?? null;
  };

  const fetchProviderStatus = useEffectEvent(async (signal: AbortSignal): Promise<ChatConnection | null> => {
    if (!validProvider) return null;
    return loadProviderStatus(validProvider, signal);
  });

  useEffect(() => () => {
    startLinkController.current?.abort();
    consentController.current?.abort();
  }, []);

  useEffect(() => {
    if (!active || !validProvider) return;
    const controller = new AbortController();
    const { signal } = controller;

    async function initialize() {
      const search = new URLSearchParams(window.location.search);
      const state = search.get('state');
      const code = search.get('code');
      const error = search.get('error');
      const clearCallbackQuery = () => {
        callbackHandled.current = true;
        window.history.replaceState(
          window.history.state,
          '',
          '/account/chat-connection?' + new URLSearchParams({ provider: validProvider! }),
        );
      };

      if (!callbackHandled.current && (state !== null || code !== null || error !== null)) {
        if (error) {
          clearCallbackQuery();
          setLinkError(mapLinkFailureMessage(error, name));
        } else if (state && code) {
          setPending('checking');
          try {
            const completed = parseChatConnection(
              await request(`/connections/chat/${validProvider}/link/completion`, signal, 'POST', { state, code }),
            );
            if (signal.aborted) return;
            clearCallbackQuery();
            notifyChatLifecycle({ type: 'reconnected', provider: completed.provider });
            setPending('idle');
            setLinkError('');
            setJustLinked(true);
            shouldFocusConsent.current = completed.connection === 'connected' && completed.consent !== 'granted';
            shouldFocusConfirmed.current = completed.connection === 'connected' && completed.consent === 'granted';
            setLoad({ status: 'ready', item: completed });
            return;
          } catch (err) {
            if (signal.aborted) return;
            clearCallbackQuery();
            setPending('idle');
            const codeKey = err instanceof GateProblem ? err.code : 'link_state_invalid';
            setLinkError(mapLinkFailureMessage(codeKey, name));
          }
        } else {
          clearCallbackQuery();
          setLinkError(mapLinkFailureMessage('link_state_invalid', name));
        }
      }

      if (!callbackHandled.current || load.status !== 'ready') {
        setLoad({ status: 'loading' });
      }
      try {
        const item = await fetchProviderStatus(signal);
        if (signal.aborted) return;
        if (!item) {
          setLoad({ status: 'failed' });
          return;
        }
        setLoad({ status: 'ready', item });
      } catch {
        if (!signal.aborted) setLoad({ status: 'failed' });
      }
    }

    const timer = window.setTimeout(() => void initialize(), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // Run on mount, identity/generation change, or explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, validProvider, generation, attempt]);

  useLayoutEffect(() => {
    if (shouldFocusConsent.current && load.status === 'ready' && load.item.connection === 'connected') {
      shouldFocusConsent.current = false;
      consentHeadingRef.current?.focus();
    }
    if (shouldFocusConfirmed.current && load.status === 'ready' && load.item.connection === 'connected' && load.item.consent === 'granted') {
      shouldFocusConfirmed.current = false;
      confirmedHeadingRef.current?.focus();
    }
  }, [load]);

  useEffect(() => {
    if (linkError && load.status === 'ready' && load.item.connection !== 'connected') {
      linkErrorRef.current?.focus();
    }
  }, [linkError, load]);

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      linkingRef.current = false;
      setPending('idle');
    }
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  async function startLink() {
    if (!validProvider || linkingRef.current || pending !== 'idle') return;
    linkingRef.current = true;
    setPending('opening');
    setLinkError('');
    const controller = new AbortController();
    startLinkController.current = controller;
    try {
      const started = parseLinkStart(
        await request(`/connections/chat/${validProvider}/link`, controller.signal, 'POST'),
      );
      if (controller.signal.aborted) return;
      window.location.assign(started.authorizationUrl);
    } catch (error) {
      if (controller.signal.aborted) return;
      linkingRef.current = false;
      setPending('idle');
      const code = error instanceof GateProblem ? error.code : 'provider_unavailable';
      setLinkError(mapLinkFailureMessage(code, name));
      // Refresh status silently without replacing the active stage on transient failure.
      try {
        const refreshed = await loadProviderStatus(validProvider, controller.signal);
        if (!controller.signal.aborted && refreshed) {
          setLoad({ status: 'ready', item: refreshed });
        }
      } catch {
        // Keep current stage and inline error visible when status refresh also fails.
      }
    }
  }

  async function saveConsent(currentItem: ChatConnection) {
    if (
      !validProvider
      || consentSavingRef.current
      || consentPhase === 'saving'
      || pending !== 'idle'
      || !hasApprovedDisclosure(currentItem)
    ) {
      return;
    }
    const submittedVersion = currentItem.disclosureVersion!;
    consentSavingRef.current = true;
    setConsentPhase('saving');
    setConsentError('');

    const controller = new AbortController();
    consentController.current = controller;
    const { signal } = controller;
    const failedMessage = 'Couldn’t confirm your sharing choice.';
    const changedMessage = `The ${name} disclosure changed. Review the updated terms before allowing sharing.`;

    const applyRefreshedState = (refreshed: ChatConnection): boolean => {
      if (
        refreshed.qualification === 'qualified'
        && refreshed.connection === 'connected'
        && refreshed.consent === 'granted'
        && refreshed.disclosureVersion === submittedVersion
      ) {
        uncertainConsentVersion.current = null;
        setJustConsented(true);
        setConsentPhase('idle');
        setConsentError('');
        shouldFocusConfirmed.current = true;
        setLoad({ status: 'ready', item: refreshed });
        return true;
      }
      if (
        refreshed.qualification === 'qualified'
        && refreshed.connection === 'connected'
        && refreshed.disclosureVersion !== submittedVersion
      ) {
        uncertainConsentVersion.current = null;
        setConsentPhase('idle');
        setConsentError(changedMessage);
        setLoad({ status: 'ready', item: refreshed });
        return true;
      }
      if (refreshed.qualification !== 'qualified' || refreshed.connection !== 'connected') {
        uncertainConsentVersion.current = null;
        setConsentPhase('idle');
        setConsentError('');
        setLoad({ status: 'ready', item: refreshed });
        return true;
      }
      return false;
    };

    try {
      // Refresh authoritative state before retrying an uncertain consent write.
      if (uncertainConsentVersion.current === submittedVersion) {
        try {
          const refreshed = await loadProviderStatus(validProvider, signal);
          if (signal.aborted) return;
          if (!refreshed) {
            setConsentPhase('failed');
            setConsentError(failedMessage);
            return;
          }
          if (applyRefreshedState(refreshed)) return;
          uncertainConsentVersion.current = null;
          setLoad({ status: 'ready', item: refreshed });
        } catch (refreshError) {
          if (signal.aborted) return;
          if (refreshError instanceof GateProblem && refreshError.status === 401) return;
          setConsentPhase('failed');
          setConsentError(failedMessage);
          return;
        }
      }

      const updated = parseChatConnection(
        await request(`/connections/chat/${validProvider}/consent`, signal, 'PUT', {
          decision: 'grant',
          disclosureVersion: submittedVersion,
        }),
      );
      if (signal.aborted) return;
      uncertainConsentVersion.current = null;
      if (updated.connection === 'connected' && updated.consent === 'granted') {
        setJustConsented(true);
        shouldFocusConfirmed.current = true;
      }
      setConsentPhase('idle');
      setConsentError('');
      setLoad({ status: 'ready', item: updated });
    } catch (error) {
      if (signal.aborted) return;
      const isVersionChange = error instanceof GateProblem && error.code === 'disclosure_version_changed';
      if (isVersionChange || needsChatReconciliation(error)) {
        try {
          const refreshed = await loadProviderStatus(validProvider, signal);
          if (signal.aborted) return;
          if (refreshed) {
            if (applyRefreshedState(refreshed)) return;
            uncertainConsentVersion.current = null;
            setLoad({ status: 'ready', item: refreshed });
            setConsentPhase('failed');
            setConsentError(isVersionChange ? changedMessage : failedMessage);
            return;
          }
        } catch {
          if (signal.aborted) return;
        }
        uncertainConsentVersion.current = isVersionChange ? null : submittedVersion;
      } else {
        uncertainConsentVersion.current = null;
      }
      setConsentPhase('failed');
      setConsentError(failedMessage);
    } finally {
      if (consentController.current === controller) {
        consentController.current = null;
      }
      consentSavingRef.current = false;
    }
  }

  function declineConsent() {
    if (!validProvider || consentSavingRef.current || consentPhase === 'saving') return;
    rememberReturnProvider(validProvider);
    router.push(privatePath('connections'));
  }

  if (!active) return <p role="status">Checking account status…</p>;

  if (!validProvider) {
    return (
      <div className="chat-connection-shell">
        <p role="alert">Choose a chat provider from Connections.</p>
      </div>
    );
  }

  if (load.status === 'loading') {
    return (
      <div className="chat-connection-shell">
        <PendingLine label={pending === 'checking' ? 'Checking your connection…' : `Checking ${name}…`} />
      </div>
    );
  }

  if (load.status === 'failed') {
    return (
      <div className="chat-connection-shell">
        <p role="alert">Couldn’t check {name}</p>
        <button
          type="button"
          className="entry-action entry-secondary"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Retry
        </button>
      </div>
    );
  }

  const item = load.item;
  const qualified = item.qualification === 'qualified';
  const unavailable = !qualified || item.connection === 'unavailable';
  const connected = qualified && item.connection === 'connected';
  const sharingOn = connected && item.consent === 'granted';

  const availabilityLabel = !qualified
    ? 'Not available'
    : item.connection === 'unavailable'
      ? 'Temporarily unavailable'
      : 'Available';

  const accountLabel = unavailable
    ? 'Unavailable'
    : item.connection === 'connected'
      ? 'Connected'
      : item.connection === 'expired'
        ? 'Connection expired'
        : 'Not connected';

  const sharingLabel = unavailable
    ? 'Unknown'
    : item.consent === 'granted'
      ? 'On'
      : item.consent === 'revoked'
        ? 'Revoked'
        : 'Off';

  const step1State = connected ? 'Complete' : unavailable ? 'Unavailable' : 'Current';
  const step2State = sharingOn ? 'Complete' : connected ? 'Current' : 'Up next';

  return (
    <div className="chat-connection-shell">
      <section className="connections-card" aria-labelledby="chat-provider-identity-heading">
        <h2 id="chat-provider-identity-heading">{name}</h2>
        <p className="connections-note">
          {!qualified
            ? `${name} isn’t available in RAFIQ yet. A subscription alone does not unlock this integration.`
            : item.connection === 'unavailable'
              ? `${name} is temporarily unavailable.`
              : `Requires an eligible ${name} subscription.`}
        </p>
        <dl className="connections-rows">
          <div>
            <dt>Availability</dt>
            <dd data-state={unavailable ? 'unavailable' : 'ready'}>{availabilityLabel}</dd>
          </div>
          <div>
            <dt>Account</dt>
            <dd data-state={connected ? 'ready' : unavailable || item.connection === 'expired' ? 'unavailable' : 'pending'}>
              {accountLabel}
            </dd>
          </div>
          <div>
            <dt>Data sharing</dt>
            <dd data-state={sharingOn ? 'ready' : unavailable || item.consent === 'revoked' ? 'unavailable' : 'pending'}>
              {sharingLabel}
            </dd>
          </div>
        </dl>
      </section>

      <ol className="chat-step-list" aria-label="Connection steps">
        <li
          aria-current={!connected && !unavailable ? 'step' : undefined}
          data-step-state={connected ? 'completed' : unavailable ? 'unavailable' : 'current'}
        >
          <span className="chat-step-marker" data-step="1" aria-hidden="true">
            {connected && (
              <span className={justLinked ? 'chat-confirm-cue chat-confirm-animate' : 'chat-confirm-cue'}>
                <PenIcon name="check" />
              </span>
            )}
          </span>
          <span className="chat-step-title"><span className="sr-only">1. </span>Connect your subscription</span>
          <span className="chat-step-status">{step1State}</span>
        </li>
        <li
          aria-current={connected && !sharingOn ? 'step' : undefined}
          data-step-state={sharingOn ? 'completed' : connected ? 'current' : 'upcoming'}
        >
          <span className="chat-step-marker" data-step="2" aria-hidden="true">
            {sharingOn && (
              <span className={justConsented ? 'chat-confirm-cue chat-confirm-animate' : 'chat-confirm-cue'}>
                <PenIcon name="check" />
              </span>
            )}
          </span>
          <span className="chat-step-title"><span className="sr-only">2. </span>Review sharing</span>
          <span className="chat-step-status">{step2State}</span>
        </li>
      </ol>

      {!qualified && (
        <section className="chat-stage" aria-labelledby="chat-unavailable-heading">
          <h2 id="chat-unavailable-heading">{name} isn’t available in RAFIQ yet</h2>
          <p>
            RAFIQ enables each optional chat provider only after independent program and privacy qualification.
            Other RAFIQ features and MCP connections remain available.
          </p>
        </section>
      )}

      {qualified && item.connection === 'unavailable' && (
        <section className="chat-stage" aria-labelledby="chat-outage-heading">
          <h2 id="chat-outage-heading">{name} is temporarily unavailable</h2>
          <p role="alert">Couldn’t reach {name}. Try checking status again or return to Connections.</p>
          <div className="profile-actions">
            <button
              type="button"
              className="entry-action entry-secondary"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        </section>
      )}

      {qualified && (item.connection === 'disconnected' || item.connection === 'expired') && (
        <section className="chat-stage" aria-labelledby="chat-connect-heading">
          <h2 id="chat-connect-heading">
            {item.connection === 'expired' ? 'Reconnect your subscription' : 'Connect your subscription'}
          </h2>
          {item.connection === 'expired' && (
            <p>Your {name} connection expired. Reconnect an eligible {name} subscription to continue.</p>
          )}
          <p>
            You will leave RAFIQ to authorize the link with {name}, then return here to review driving-data
            sharing. Linking never grants RAFIQ permission to share driving data.
          </p>
          {linkError && (
            <p role="alert" ref={linkErrorRef} tabIndex={-1} className="entry-error">
              {linkError}
            </p>
          )}
          <div className="profile-actions">
            <button
              type="button"
              className="entry-action"
              aria-disabled={pending !== 'idle'}
              onClick={() => void startLink()}
            >
              {item.connection === 'expired' ? 'Reconnect' : 'Connect'}
              <PenIcon name="external-link" />
            </button>
            <span className="profile-status connections-pending" role="status">
              {pending !== 'idle' && <CompactArcLoader decorative />}
              {pending === 'opening' ? `Opening ${name}…` : pending === 'checking' ? 'Checking your connection…' : ''}
            </span>
          </div>
        </section>
      )}

      {connected && !sharingOn && (() => {
        const disclosureReady = hasApprovedDisclosure(item);
        const allowDisabled = !disclosureReady || consentPhase === 'saving';
        const declineDisabled = consentPhase === 'saving';
        return (
          <section className="chat-stage" aria-labelledby="chat-consent-heading">
            <h2 id="chat-consent-heading" ref={consentHeadingRef} tabIndex={-1}>
              Share driving data with {name}?
            </h2>
            <p>
              When you send a chat message, RAFIQ sends your message and relevant data from your own eligible
              driving sessions to {name} so it can answer your question.
            </p>
            <div className="chat-disclosure-details">
              <h3>What RAFIQ sends</h3>
              <p>
                Your chat messages. Relevant session details such as session IDs, timestamps, duration and
                observation coverage. Behavior and incident counts. Validated summary metrics with their units
                and methods. Event details such as event ID, behavior type, when it started within the session,
                duration and severity.
              </p>
              <h3>Data RAFIQ excludes</h3>
              <p>
                Raw camera media, clips and clip links, contact details, precise location, raw measurement series,
                finished reports, and data from other accounts. These limits apply to all driving data RAFIQ adds
                to a message.
              </p>
              <h3>How {name} handles data</h3>
              {disclosureReady ? (
                <>
                  <p>{item.disclosure}</p>
                  <AnimatedDisclosure native chevron className="connections-disclosure"
                    label={<>More about {name}’s data handling</>}>
                    <p>
                      Disclosure version: <code>{item.disclosureVersion}</code>. Your decision applies only to{' '}
                      {name} and this disclosure version. RAFIQ sends only relevant, currently authorized fields
                      for each message. If {name}’s data-handling disclosure changes later, RAFIQ will ask you
                      to review and confirm the new version before sharing resumes.
                    </p>
                  </AnimatedDisclosure>
                </>
              ) : (
                <p role="alert">
                  Current provider data-handling terms are unavailable. Sharing cannot be enabled until current
                  approved disclosure terms are loaded.
                </p>
              )}
              <h3>How to stop sharing</h3>
              <p>
                Settings → Connections → {name} → Revoke sharing stops future sharing and clears an active RAFIQ
                conversation. The account can stay linked. Disconnect removes the saved connection and also clears
                the conversation. RAFIQ discards its temporary conversation on close or sign-out.
              </p>
            </div>
            {consentError && (
              <p role="alert" className="entry-error">
                {consentError}
              </p>
            )}
            <div className="profile-actions chat-consent-actions">
              <button
                type="button"
                className="entry-action entry-secondary chat-consent-choice"
                aria-disabled={allowDisabled}
                onClick={() => { if (!allowDisabled) void saveConsent(item); }}
              >
                {consentPhase === 'failed' && disclosureReady ? 'Retry' : 'Allow sharing'}
              </button>
              <button
                type="button"
                className="entry-action entry-secondary chat-consent-choice"
                aria-disabled={declineDisabled}
                onClick={declineConsent}
              >
                Decline
              </button>
              <span className="profile-status connections-pending" role="status">
                {consentPhase === 'saving' && <CompactArcLoader decorative />}
                {consentPhase === 'saving' ? 'Saving your choice…' : ''}
              </span>
            </div>
          </section>
        );
      })()}

      {sharingOn && (
        <section className="chat-stage" aria-labelledby="chat-consent-heading">
          <h2 id="chat-consent-heading" ref={confirmedHeadingRef} tabIndex={-1}>
            Driving-data sharing is on
          </h2>
          <p role="status">
            <span
              className={justConsented ? 'chat-confirm-cue chat-confirm-animate' : 'chat-confirm-cue'}
              aria-hidden="true"
            >
              <PenIcon name="circle-check" />
            </span>
            Sharing on for {name}{item.disclosureVersion ? ` (${item.disclosureVersion})` : ''}.
          </p>
          <div className="profile-actions">
            <Link
              className="entry-action"
              href={privatePath('connections')}
              prefetch={false}
              onClick={() => { if (validProvider) rememberReturnProvider(validProvider); }}
            >
              <PenIcon name="arrow-left" />Back to Connections
            </Link>
          </div>
        </section>
      )}
    </div>
  );
}
