'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import {
  CHAT_RETURN_PROVIDER_KEY,
  chatConnectionPath,
  chatPath,
  chatProviderName,
  isChatProvider,
  needsChatReconciliation,
  notifyChatLifecycle,
  parseChatConnection,
  parseChatConnections,
  rememberReturnProvider,
  type ChatConnection,
  type ChatProvider,
} from './chat-connection-contract';
import { AnimatedDisclosure, PenIcon, StaggerList, type PenIconName } from '../pen';
import { McpClientGallery } from './mcp-client-gallery';
import {
  parseMcpConnection,
  type McpConnection,
  type McpGrant,
  type McpScope,
} from './mcp-connection-contract';
import { PendingLine } from './pending-line';
import { GateProblem, type GateRequest } from './session-contract';

type SectionLoad<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'failed' };

type ChatActionKind = 'revoke' | 'disconnect';
type PendingChatAction = { item: ChatConnection; kind: ChatActionKind };
type ChatFocusTarget =
  | { kind: 'provider'; provider: ChatProvider }
  | { kind: 'action'; provider: ChatProvider; action: ChatActionKind };

type PendingMcpRevoke = {
  grant: McpGrant;
  clientName: string;
  hasOtherScope: boolean;
};

type McpFocusTarget =
  | { kind: 'opener'; clientId: string; scope: McpScope }
  | { kind: 'surviving'; clientId: string; scope: McpScope }
  | { kind: 'heading' };

const STATE_ICON: Record<'ready' | 'pending' | 'unavailable', PenIconName> = {
  ready: 'circle-check',
  pending: 'circle',
  unavailable: 'minus',
};

const GRANT_SUMMARY: Record<McpScope, string> = {
  'driving:read': 'View approved session summaries, analytics, and event details from your own driving sessions.',
  'reports:author': 'Start a report job, use its approved inputs and template, check its status, and submit a draft for review in RAFIQ.',
};

// Text-plus-icon status value (Yh4JZ / fqIDy): the cue stays visible when color is unavailable.
function StatusValue({ state, label }: { state: 'ready' | 'pending' | 'unavailable'; label: string }) {
  return <><PenIcon name={STATE_ICON[state]} size={20} /><span>{label}</span></>;
}


const QUALIFICATION_TEXT = {
  qualified: { label: 'Qualified', state: 'ready' },
  notQualified: { label: 'Not qualified', state: 'unavailable' },
} as const;

const CONNECTION_TEXT = {
  connected: { label: 'Connected', state: 'ready' },
  disconnected: { label: 'Not connected', state: 'pending' },
  expired: { label: 'Connection expired', state: 'unavailable' },
  unavailable: { label: 'Unavailable', state: 'unavailable' },
} as const;

const CONSENT_TEXT = {
  granted: { label: 'On', state: 'ready' },
  required: { label: 'Off · review required', state: 'pending' },
  revoked: { label: 'Revoked', state: 'unavailable' },
} as const;

function clientHostname(clientId: string): string {
  try {
    return new URL(clientId).hostname;
  } catch {
    return clientId;
  }
}

function groupMcpClients(grants: McpGrant[]) {
  const byClient = new Map<string, { clientId: string; clientName: string; read?: McpGrant; author?: McpGrant }>();
  const nameCounts = new Map<string, number>();
  for (const grant of grants) {
    let entry = byClient.get(grant.clientId);
    if (!entry) {
      entry = { clientId: grant.clientId, clientName: grant.clientName };
      byClient.set(grant.clientId, entry);
      nameCounts.set(grant.clientName, (nameCounts.get(grant.clientName) ?? 0) + 1);
    }
    if (grant.scope === 'driving:read') entry.read = grant;
    if (grant.scope === 'reports:author') entry.author = grant;
  }
  return [...byClient.values()].map((entry) => ({
    ...entry,
    showHost: (nameCounts.get(entry.clientName) ?? 0) > 1,
    hostname: clientHostname(entry.clientId),
  }));
}

function ProviderStatusCard({
  item,
  busy,
  outcomeMessage,
  onOpenAction,
}: {
  item: ChatConnection;
  busy: boolean;
  outcomeMessage?: string;
  onOpenAction: (item: ChatConnection, kind: ChatActionKind) => void;
}) {
  const name = chatProviderName(item.provider);
  const qual = QUALIFICATION_TEXT[item.qualification];
  const conn = CONNECTION_TEXT[item.connection];
  const consent = CONSENT_TEXT[item.consent];
  const qualified = item.qualification === 'qualified';
  const available = qualified && item.connection !== 'unavailable';
  const action: { label: string; ariaLabel: string; href: string; primary: boolean; icon: PenIconName } | null = !available
    ? null
    : item.connection === 'disconnected'
      ? { label: 'Connect', ariaLabel: `Connect ${name}`, href: chatConnectionPath(item.provider), primary: true, icon: 'arrow-right' }
      : item.connection === 'expired'
        ? { label: 'Reconnect', ariaLabel: `Reconnect ${name}`, href: chatConnectionPath(item.provider), primary: true, icon: 'rotate-ccw' }
        : item.consent !== 'granted'
          ? { label: 'Review sharing', ariaLabel: `Review sharing for ${name}`, href: chatConnectionPath(item.provider), primary: false, icon: 'arrow-right' }
          : { label: 'Open chat', ariaLabel: `Open chat with ${name}`, href: chatPath(item.provider), primary: true, icon: 'message-circle' };

  const canRevoke = item.consent === 'granted';
  const canDisconnect =
    item.connection === 'connected'
    || item.connection === 'expired'
    || (item.connection === 'unavailable' && (item.consent === 'granted' || item.consent === 'revoked'));

  return (
    <article className="connections-card" data-chat-provider={item.provider}>
      <h3 data-chat-provider-focus={item.provider} tabIndex={-1}>{name}</h3>
      <dl className="connections-rows">
        <div>
          <dt>Qualification</dt>
          <dd data-state={qual.state}><StatusValue state={qual.state} label={qual.label} /></dd>
        </div>
        <div>
          <dt>Connection</dt>
          <dd data-state={conn.state}><StatusValue state={conn.state} label={conn.label} /></dd>
        </div>
        <div>
          <dt>Driving-data sharing</dt>
          <dd data-state={consent.state}><StatusValue state={consent.state} label={consent.label} /></dd>
        </div>
      </dl>
      {!qualified && <p className="connections-note">{name} isn’t available in RAFIQ yet.</p>}
      {qualified && item.connection === 'unavailable' && (
        <p className="connections-note">{name} is temporarily unavailable.</p>
      )}
      {outcomeMessage && (
        <p className="profile-status" role="status">{outcomeMessage}</p>
      )}
      {(action || canRevoke || canDisconnect) && (
        <div className="connections-actions">
          {action && (
            <Link
              className={action.primary ? 'entry-action' : 'entry-action entry-secondary'}
              href={action.href}
              prefetch={false}
              aria-label={action.ariaLabel}
              onClick={() => rememberReturnProvider(item.provider)}
            >
              <PenIcon name={action.icon} />{action.label}
            </Link>
          )}
          {canRevoke && (
            <button
              type="button"
              className="entry-action entry-secondary"
              aria-label={`Revoke sharing with ${name}`}
              data-chat-action-focus={`revoke-${item.provider}`}
              aria-disabled={busy}
              onClick={() => !busy && onOpenAction(item, 'revoke')}
            >
              <PenIcon name="minus" />Revoke sharing
            </button>
          )}
          {canDisconnect && (
            <button
              type="button"
              className="entry-action entry-secondary deletion-action"
              aria-label={`Disconnect ${name}`}
              data-chat-action-focus={`disconnect-${item.provider}`}
              aria-disabled={busy}
              onClick={() => !busy && onOpenAction(item, 'disconnect')}
            >
              <PenIcon name="unlink" />Disconnect
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function ConnectionsSettings({ active, generation, request }: {
  active: boolean;
  generation: number;
  request: GateRequest;
}) {
  const [mcp, setMcp] = useState<SectionLoad<McpConnection>>({ status: 'loading' });
  const [mcpAttempt, setMcpAttempt] = useState(0);
  const [chat, setChat] = useState<SectionLoad<ChatConnection[]>>({ status: 'loading' });
  const [chatAttempt, setChatAttempt] = useState(0);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [pendingMcpRevoke, setPendingMcpRevoke] = useState<PendingMcpRevoke | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpError, setMcpError] = useState('');
  const [mcpOutcome, setMcpOutcome] = useState('');
  const [pendingAction, setPendingAction] = useState<PendingChatAction | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [rowOutcome, setRowOutcome] = useState<{ provider: ChatProvider; message: string } | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const mcpDialogRef = useRef<HTMLDialogElement>(null);
  const mcpCancelRef = useRef<HTMLButtonElement>(null);
  const mcpMutationController = useRef<AbortController | null>(null);
  const nextMcpFocusRef = useRef<McpFocusTarget | null>(null);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const mutationController = useRef<AbortController | null>(null);
  const nextFocusRef = useRef<ChatFocusTarget | null>(null);

  const loadMcp = useEffectEvent(async (signal: AbortSignal) => {
    setMcp({ status: 'loading' });
    try {
      const data = parseMcpConnection(await request('/connections/mcp', signal));
      if (!signal.aborted) {
        setCopyState('idle');
        setMcp({ status: 'ready', data });
      }
    } catch {
      if (!signal.aborted) setMcp({ status: 'failed' });
    }
  });

  const loadChat = useEffectEvent(async (signal: AbortSignal) => {
    setChat({ status: 'loading' });
    try {
      const providers = parseChatConnections(await request('/connections/chat', signal));
      if (!signal.aborted) setChat({ status: 'ready', data: providers });
    } catch {
      if (!signal.aborted) setChat({ status: 'failed' });
    }
  });

  useEffect(() => () => {
    mutationController.current?.abort();
    mcpMutationController.current?.abort();
  }, []);

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) setChatAttempt((value) => value + 1);
    }
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void loadMcp(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, generation, mcpAttempt]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void loadChat(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, generation, chatAttempt]);

  useLayoutEffect(() => {
    if (!active || mcp.status !== 'ready') return;
    const target = nextMcpFocusRef.current;
    if (!target || pendingMcpRevoke) return;
    nextMcpFocusRef.current = null;
    const esc = (v: string) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : v);
    if (target.kind === 'opener') {
      rootRef.current?.querySelector<HTMLElement>(
        `[data-mcp-revoke="${esc(`${target.clientId}:${target.scope}`)}"]`,
      )?.focus();
      return;
    }
    if (target.kind === 'surviving') {
      const surviving = rootRef.current?.querySelector<HTMLElement>(
        `[data-mcp-revoke="${esc(`${target.clientId}:${target.scope}`)}"]`,
      );
      if (surviving) {
        surviving.focus();
        return;
      }
    }
    rootRef.current?.querySelector<HTMLElement>('#connections-mcp-heading')?.focus();
  }, [active, mcp, pendingMcpRevoke]);

  useLayoutEffect(() => {
    if (active && pendingMcpRevoke && !mcpDialogRef.current?.open) {
      mcpDialogRef.current?.showModal();
      mcpCancelRef.current?.focus();
    }
  }, [active, pendingMcpRevoke]);

  useLayoutEffect(() => {
    if (!active || chat.status !== 'ready') return;
    let returning: string | null = null;
    try {
      returning = sessionStorage.getItem(CHAT_RETURN_PROVIDER_KEY);
      if (returning) sessionStorage.removeItem(CHAT_RETURN_PROVIDER_KEY);
    } catch {
      returning = null;
    }
    if (isChatProvider(returning)) {
      rootRef.current?.querySelector<HTMLElement>(`[data-chat-provider-focus="${returning}"]`)?.focus();
      return;
    }
    const target = nextFocusRef.current;
    if (!target || pendingAction) return;
    nextFocusRef.current = null;
    if (target.kind === 'action') {
      const opener = rootRef.current?.querySelector<HTMLElement>(
        `[data-chat-action-focus="${target.action}-${target.provider}"]`,
      );
      if (opener) {
        opener.focus();
        return;
      }
    }
    rootRef.current?.querySelector<HTMLElement>(`[data-chat-provider-focus="${target.provider}"]`)?.focus();
  }, [active, chat, pendingAction]);

  useLayoutEffect(() => {
    if (active && pendingAction && !dialogRef.current?.open) {
      dialogRef.current?.showModal();
      cancelButtonRef.current?.focus();
    }
  }, [active, pendingAction]);

  function openMcpRevokeDialog(grant: McpGrant, clientName: string, hasOtherScope: boolean) {
    if (mcpMutationController.current || mcpBusy) return;
    setMcpError('');
    setMcpOutcome('');
    setPendingMcpRevoke({ grant, clientName, hasOtherScope });
  }

  function closeMcpRevokeDialog(restoreOpener: boolean) {
    if (mcpMutationController.current || mcpBusy) return;
    const current = pendingMcpRevoke;
    if (mcpDialogRef.current?.open) mcpDialogRef.current.close();
    setPendingMcpRevoke(null);
    setMcpError('');
    if (restoreOpener && current) {
      nextMcpFocusRef.current = {
        kind: 'opener',
        clientId: current.grant.clientId,
        scope: current.grant.scope,
      };
    }
  }

  async function confirmMcpRevoke() {
    if (!pendingMcpRevoke || mcpMutationController.current || mcpBusy) return;
    const { grant, clientName, hasOtherScope } = pendingMcpRevoke;
    const controller = new AbortController();
    mcpMutationController.current = controller;
    const { signal } = controller;
    setMcpBusy(true);
    setMcpError('');

    try {
      await request(`/connections/mcp/grants/${encodeURIComponent(grant.grantId)}`, signal, 'DELETE');
      if (signal.aborted) return;
      try {
        const refreshed = parseMcpConnection(await request('/connections/mcp', signal));
        if (signal.aborted) return;
        setMcp({ status: 'ready', data: refreshed });
      } catch (refreshError) {
        if (signal.aborted) return;
        if (refreshError instanceof GateProblem && refreshError.status === 401) return;
        setMcp((prev) => {
          if (prev.status !== 'ready') return prev;
          return {
            status: 'ready',
            data: {
              ...prev.data,
              grants: prev.data.grants.filter((entry) => entry.grantId !== grant.grantId),
            },
          };
        });
      }
      if (mcpDialogRef.current?.open) mcpDialogRef.current.close();
      setPendingMcpRevoke(null);
      setMcpError('');
      const scopeLabel = grant.scope === 'driving:read' ? 'Read driving data' : 'Author reports';
      setMcpOutcome(`${scopeLabel} revoked for ${clientName}.`);
      const otherScope: McpScope = grant.scope === 'driving:read' ? 'reports:author' : 'driving:read';
      nextMcpFocusRef.current = hasOtherScope
        ? { kind: 'surviving', clientId: grant.clientId, scope: otherScope }
        : { kind: 'heading' };
    } catch {
      if (signal.aborted) return;
      setMcpError(`Couldn’t revoke ${grant.scope === 'driving:read' ? 'read access' : 'report authoring'} for ${clientName}. Try again.`);
    } finally {
      if (mcpMutationController.current === controller) {
        mcpMutationController.current = null;
      }
      setMcpBusy(false);
    }
  }

  function openActionDialog(item: ChatConnection, kind: ChatActionKind) {
    if (mutationController.current || dialogBusy) return;
    setDialogError('');
    setRowOutcome(null);
    setPendingAction({ item, kind });
  }

  function closeActionDialog(restoreOpener: boolean) {
    if (mutationController.current || dialogBusy) return;
    const current = pendingAction;
    if (dialogRef.current?.open) dialogRef.current.close();
    setPendingAction(null);
    setDialogError('');
    if (restoreOpener && current) {
      nextFocusRef.current = { kind: 'action', provider: current.item.provider, action: current.kind };
    }
  }

  function updateProviderRow(updated: ChatConnection) {
    setChat((prev) => {
      if (prev.status !== 'ready') return prev;
      return {
        status: 'ready',
        data: prev.data.map((entry) => (entry.provider === updated.provider ? updated : entry)),
      };
    });
  }

  async function confirmChatAction() {
    if (!pendingAction || mutationController.current || dialogBusy) return;
    const { item, kind } = pendingAction;
    const provider = item.provider;
    const name = chatProviderName(provider);
    const controller = new AbortController();
    mutationController.current = controller;
    const { signal } = controller;
    setDialogBusy(true);
    setDialogError('');

    const finishSuccess = (updated: ChatConnection, message: string) => {
      notifyChatLifecycle({ type: kind === 'revoke' ? 'revoked' : 'disconnected', provider });
      updateProviderRow(updated);
      if (dialogRef.current?.open) dialogRef.current.close();
      setPendingAction(null);
      setDialogError('');
      setRowOutcome({ provider, message });
      nextFocusRef.current = { kind: 'provider', provider };
    };

    try {
      if (kind === 'revoke') {
        const updated = parseChatConnection(
          await request(`/connections/chat/${provider}/consent`, signal, 'PUT', {
            decision: 'revoke',
            disclosureVersion: item.disclosureVersion?.trim() || 'current',
          }),
        );
        if (signal.aborted) return;
        finishSuccess(updated, `Sharing revoked for ${name}.`);
        return;
      }

      const disconnectedFallback: ChatConnection = {
        ...item,
        connection: item.connection === 'unavailable' ? 'unavailable' : 'disconnected',
        consent: 'required',
      };
      await request(`/connections/chat/${provider}`, signal, 'DELETE');
      if (signal.aborted) return;
      try {
        const providers = parseChatConnections(await request('/connections/chat', signal));
        if (signal.aborted) return;
        const refreshed = providers.find((entry) => entry.provider === provider);
        finishSuccess(refreshed ?? disconnectedFallback, `${name} disconnected.`);
      } catch (refreshError) {
        if (signal.aborted) return;
        if (refreshError instanceof GateProblem && refreshError.status === 401) return;
        finishSuccess(disconnectedFallback, `${name} disconnected.`);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (needsChatReconciliation(error)) {
        try {
          const providers = parseChatConnections(await request('/connections/chat', signal));
          if (signal.aborted) return;
          const refreshed = providers.find((entry) => entry.provider === provider);
          if (refreshed) {
            if (kind === 'revoke' && refreshed.consent !== 'granted') {
              finishSuccess(refreshed, `Sharing revoked for ${name}.`);
              return;
            }
            if (
              kind === 'disconnect'
              && (refreshed.connection === 'disconnected'
                || (refreshed.connection === 'unavailable' && refreshed.consent === 'required'))
            ) {
              finishSuccess(refreshed, `${name} disconnected.`);
              return;
            }
            updateProviderRow(refreshed);
          }
        } catch {
          if (signal.aborted) return;
        }
      }
      setDialogError(
        kind === 'revoke'
          ? `Couldn’t revoke sharing with ${name}. Try again.`
          : `Couldn’t disconnect ${name}. Try again.`,
      );
    } finally {
      if (mutationController.current === controller) {
        mutationController.current = null;
      }
      setDialogBusy(false);
    }
  }

  async function copyEndpoint(endpoint: string) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(endpoint);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  if (!active) return <p role="status">Checking account status…</p>;

  const mcpClients = mcp.status === 'ready' ? groupMcpClients(mcp.data.grants) : [];

  return (
    <div className="connections-settings" ref={rootRef}>
      <section className="connections-section" aria-labelledby="connections-mcp-heading">
        <h2 id="connections-mcp-heading" tabIndex={-1}>MCP clients</h2>
        {mcp.status === 'loading' && <p role="status">Checking MCP connections…</p>}
        {mcp.status === 'failed' && (
          <div className="connections-error">
            <p role="alert">Couldn’t load MCP connections</p>
            <button
              type="button"
              className="entry-action entry-secondary"
              onClick={() => setMcpAttempt((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        )}
        {mcp.status === 'ready' && (
          <>
            <div className="connections-endpoint-box">
              <p className="connections-endpoint-label">RAFIQ MCP endpoint</p>
              <div className="connections-endpoint-row">
                <code className="connections-endpoint">{mcp.data.endpoint}</code>
                <div className="profile-actions">
                  <button
                    type="button"
                    className="entry-action entry-secondary"
                    onClick={() => void copyEndpoint(mcp.data.endpoint)}
                  >
                    <PenIcon name={copyState === 'copied' ? 'check' : 'copy'} />Copy endpoint
                  </button>
                  <span className="profile-status connections-status-line" role="status">
                    {copyState === 'copied' && <><PenIcon name="check" />Endpoint copied</>}
                  </span>
                </div>
              </div>
              {copyState === 'failed' && (
                <p role="alert">Couldn’t copy. Select and copy the endpoint.</p>
              )}
            </div>
            <AnimatedDisclosure native chevron className="connections-disclosure" label="Setup instructions">
              <ol>
                <li>Add the endpoint as a remote Streamable HTTP server in a compatible client.</li>
                <li>Start the RAFIQ authorization flow from that client and sign in.</li>
                <li>For reports, select <strong>Author reports</strong>. Read driving data is a separate permission.</li>
              </ol>
              <p>
                Approved driving-data reads exclude raw media and measurement series, clips and clip links,
                contacts, precise location, finished reports, and other accounts’ data.
              </p>
            </AnimatedDisclosure>
            <div className="connections-reports">
              <p className="connections-note">
                Request reports in your connected client. Review and export them in RAFIQ.
                If access expires or you revoke it, start a new authorization from your client.
              </p>
              <Link className="entry-action entry-secondary" href={privatePath('reports')} prefetch={false}>
                <PenIcon name="arrow-up-right" />View reports
              </Link>
            </div>
            <McpClientGallery
              localEndpoint={mcp.data.endpoint}
              configuredTunnelEndpoint={mcp.data.tunnelEndpoint}
            />
            {mcpOutcome && (
              <p id="mcp-revocation-status" className="profile-status" role="status">{mcpOutcome}</p>
            )}
            {mcpClients.length === 0 ? (
              <p className="connections-note">No MCP clients have access.</p>
            ) : (
              <StaggerList className="connections-list" label="MCP clients with access">
                {mcpClients.map((client) => (
                  <article key={client.clientId} className="connections-card">
                    <h3>
                      {client.clientName}
                      {client.showHost && <span className="connections-host"> ({client.hostname})</span>}
                    </h3>
                    <dl className="connections-rows">
                      {([
                        ['driving:read', 'Read driving data', client.read, client.author, 'Revoke read access'],
                        ['reports:author', 'Author reports', client.author, client.read, 'Revoke report authoring'],
                      ] as const).map(([scope, label, grant, other, revokeLabel]) => (
                        <div key={scope}>
                          <dt>{label}</dt>
                          <dd data-state={grant ? 'ready' : 'pending'}>
                            <StatusValue state={grant ? 'ready' : 'pending'} label={grant ? 'Active' : 'No active grant'} />
                            <span className="connections-reason">{GRANT_SUMMARY[scope]}</span>
                            {grant && (
                              <button
                                type="button"
                                className="entry-action entry-secondary deletion-action"
                                aria-label={`${revokeLabel} for ${client.clientName}`}
                                data-mcp-revoke={`${client.clientId}:${scope}`}
                                aria-disabled={mcpBusy}
                                onClick={() => !mcpBusy && openMcpRevokeDialog(grant, client.clientName, Boolean(other))}
                              >
                                <PenIcon name="minus" />{revokeLabel}
                              </button>
                            )}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </article>
                ))}
              </StaggerList>
            )}
            <p className="connections-boundary">
              Clients cannot access raw media or measurement series, clips or clip links, contacts, precise location,
              finished reports, or other accounts’ data.
            </p>
          </>
        )}
      </section>

      <section className="connections-section" aria-labelledby="connections-chat-heading">
        <h2 id="connections-chat-heading">Optional chat providers</h2>
        <p className="connections-note">
          Connect an eligible subscription separately from driving-data sharing. Public signup and MCP access stay independent.
        </p>
        {chat.status === 'loading' && <p role="status">Checking chat providers…</p>}
        {chat.status === 'failed' && (
          <div className="connections-error">
            <p role="alert">Couldn’t load chat providers</p>
            <button
              type="button"
              className="entry-action entry-secondary"
              onClick={() => setChatAttempt((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        )}
        {chat.status === 'ready' && (
          chat.data.length === 0 ? (
            <p>No chat providers are available.</p>
          ) : (
            <StaggerList className="connections-list" label="Chat providers">
              {chat.data.map((item) => (
                <ProviderStatusCard
                  key={item.provider}
                  item={item}
                  busy={dialogBusy}
                  outcomeMessage={rowOutcome?.provider === item.provider ? rowOutcome.message : undefined}
                  onOpenAction={openActionDialog}
                />
              ))}
            </StaggerList>
          )
        )}
      </section>

      <dialog
        ref={mcpDialogRef}
        className="profile-dialog"
        role="alertdialog"
        aria-labelledby="mcp-revoke-dialog-title"
        aria-describedby="mcp-revoke-dialog-description"
        onCancel={(event) => {
          event.preventDefault();
          closeMcpRevokeDialog(true);
        }}
      >
        {pendingMcpRevoke && (() => {
          const isRead = pendingMcpRevoke.grant.scope === 'driving:read';
          return (
            <>
              <h2 id="mcp-revoke-dialog-title">
                {isRead
                  ? `Revoke read access for ${pendingMcpRevoke.clientName}?`
                  : `Revoke report authoring for ${pendingMcpRevoke.clientName}?`}
              </h2>
              <p id="mcp-revoke-dialog-description">
                {isRead
                  ? `The client loses access to approved driving summaries, analytics, and event details through this grant.${pendingMcpRevoke.hasOtherScope ? ' A separately granted report-authoring permission stays active.' : ''}`
                  : `This client loses permission to author reports. RAFIQ blocks publication of reports in progress under this grant.${pendingMcpRevoke.hasOtherScope ? ' A separate read grant stays active.' : ''}`}
              </p>
              {mcpError && <p role="alert" className="entry-error">{mcpError}</p>}
              {mcpBusy && <PendingLine className="profile-status connections-pending" label="Revoking…" />}
              <div className="profile-actions">
                <button
                  ref={mcpCancelRef}
                  type="button"
                  className="entry-action entry-secondary"
                  aria-disabled={mcpBusy}
                  onClick={() => closeMcpRevokeDialog(true)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="entry-action deletion-action"
                  aria-disabled={mcpBusy}
                  onClick={() => void confirmMcpRevoke()}
                >
                  {isRead ? 'Revoke read access' : 'Revoke report authoring'}
                </button>
              </div>
            </>
          );
        })()}
      </dialog>

      <dialog
        ref={dialogRef}
        className="profile-dialog"
        role="alertdialog"
        aria-labelledby="chat-action-dialog-title"
        aria-describedby="chat-action-dialog-description"
        onCancel={(event) => {
          event.preventDefault();
          closeActionDialog(true);
        }}
      >
        {pendingAction && (() => {
          const targetName = chatProviderName(pendingAction.item.provider);
          const isRevoke = pendingAction.kind === 'revoke';
          return (
            <>
              <h2 id="chat-action-dialog-title">
                {isRevoke ? `Revoke sharing with ${targetName}?` : `Disconnect ${targetName}?`}
              </h2>
              <p id="chat-action-dialog-description">
                {isRevoke
                  ? 'RAFIQ stops sharing driving data and clears the open temporary chat. The account can stay connected.'
                  : 'RAFIQ removes the saved connection, turns off sharing, and clears the open temporary chat.'}
              </p>
              {dialogError && <p role="alert" className="entry-error">{dialogError}</p>}
              {dialogBusy && <PendingLine className="profile-status connections-pending" label={isRevoke ? 'Revoking…' : 'Disconnecting…'} />}
              <div className="profile-actions">
                <button
                  ref={cancelButtonRef}
                  type="button"
                  className="entry-action entry-secondary"
                  aria-disabled={dialogBusy}
                  onClick={() => closeActionDialog(true)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="entry-action deletion-action"
                  aria-disabled={dialogBusy}
                  onClick={() => void confirmChatAction()}
                >
                  {isRevoke ? 'Revoke sharing' : 'Disconnect'}
                </button>
              </div>
            </>
          );
        })()}
      </dialog>
    </div>
  );
}
