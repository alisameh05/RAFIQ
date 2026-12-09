'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import {
  CHAT_RETURN_PROVIDER_KEY,
  chatConnectionPath,
  chatProviderName,
  isChatProvider,
  parseChatConnections,
  rememberReturnProvider,
  type ChatConnection,
} from './chat-connection-contract';
import {
  parseMcpConnection,
  type McpConnection,
  type McpGrant,
} from './mcp-connection-contract';
import type { GateRequest } from './session-contract';

type SectionLoad<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'failed' };

const QUALIFICATION_TEXT = {
  qualified: { label: 'Qualified', state: 'ready', cue: '✓ ' },
  notQualified: { label: 'Not qualified', state: 'unavailable', cue: '— ' },
} as const;

const CONNECTION_TEXT = {
  connected: { label: 'Connected', state: 'ready', cue: '✓ ' },
  disconnected: { label: 'Not connected', state: 'pending', cue: '○ ' },
  expired: { label: 'Connection expired', state: 'unavailable', cue: '! ' },
  unavailable: { label: 'Unavailable', state: 'unavailable', cue: '— ' },
} as const;

const CONSENT_TEXT = {
  granted: { label: 'On', state: 'ready', cue: '✓ ' },
  required: { label: 'Off · review required', state: 'pending', cue: '○ ' },
  revoked: { label: 'Revoked', state: 'unavailable', cue: '— ' },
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

function ProviderStatusCard({ item }: { item: ChatConnection }) {
  const name = chatProviderName(item.provider);
  const qual = QUALIFICATION_TEXT[item.qualification];
  const conn = CONNECTION_TEXT[item.connection];
  const consent = CONSENT_TEXT[item.consent];
  const qualified = item.qualification === 'qualified';
  const available = qualified && item.connection !== 'unavailable';
  const action = !available
    ? null
    : item.connection === 'disconnected'
      ? { label: 'Connect', ariaLabel: `Connect ${name}`, href: chatConnectionPath(item.provider), primary: true }
      : item.connection === 'expired'
        ? { label: 'Reconnect', ariaLabel: `Reconnect ${name}`, href: chatConnectionPath(item.provider), primary: true }
        : item.consent !== 'granted'
          ? { label: 'Review sharing', ariaLabel: `Review sharing for ${name}`, href: chatConnectionPath(item.provider), primary: false }
          : { label: 'Open chat', ariaLabel: `Open chat with ${name}`, href: '/account/chat?' + new URLSearchParams({ provider: item.provider }), primary: true };

  return (
    <li className="connections-card" data-chat-provider={item.provider}>
      <h3 data-chat-provider-focus={item.provider} tabIndex={-1}>{name}</h3>
      <dl className="connections-rows">
        <div>
          <dt>Qualification</dt>
          <dd data-state={qual.state}><span aria-hidden="true">{qual.cue}</span>{qual.label}</dd>
        </div>
        <div>
          <dt>Connection</dt>
          <dd data-state={conn.state}><span aria-hidden="true">{conn.cue}</span>{conn.label}</dd>
        </div>
        <div>
          <dt>Driving-data sharing</dt>
          <dd data-state={consent.state}><span aria-hidden="true">{consent.cue}</span>{consent.label}</dd>
        </div>
      </dl>
      {!qualified && <p className="connections-note">{name} isn’t available in RAFIQ yet.</p>}
      {qualified && item.connection === 'unavailable' && (
        <p className="connections-note">{name} is temporarily unavailable.</p>
      )}
      {action && (
        <div className="connections-actions">
          <Link
            className={action.primary ? 'entry-action' : 'entry-action entry-secondary'}
            href={action.href}
            prefetch={false}
            aria-label={action.ariaLabel}
            onClick={() => rememberReturnProvider(item.provider)}
          >
            {action.label}
          </Link>
        </div>
      )}
    </li>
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
  const rootRef = useRef<HTMLDivElement>(null);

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
    if (!active || chat.status !== 'ready') return;
    let returning: string | null = null;
    try {
      returning = sessionStorage.getItem(CHAT_RETURN_PROVIDER_KEY);
      if (returning) sessionStorage.removeItem(CHAT_RETURN_PROVIDER_KEY);
    } catch {
      return;
    }
    if (!isChatProvider(returning)) return;
    rootRef.current?.querySelector<HTMLElement>(`[data-chat-provider-focus="${returning}"]`)?.focus();
  }, [active, chat]);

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
        <h2 id="connections-mcp-heading">MCP clients</h2>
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
              <code className="connections-endpoint">{mcp.data.endpoint}</code>
              <div className="profile-actions">
                <button
                  type="button"
                  className="entry-action entry-secondary"
                  onClick={() => void copyEndpoint(mcp.data.endpoint)}
                >
                  Copy endpoint
                </button>
                <span className="profile-status" role="status">
                  {copyState === 'copied' && <><span aria-hidden="true">✓ </span>Endpoint copied</>}
                </span>
              </div>
              {copyState === 'failed' && (
                <p role="alert">Couldn’t copy. Select and copy the endpoint.</p>
              )}
            </div>
            <details className="connections-disclosure">
              <summary>Setup instructions</summary>
              <ol>
                <li>Add the HTTPS endpoint as a remote Streamable HTTP server in a compatible client.</li>
                <li>Start the RAFIQ authorization flow from that client and sign in.</li>
                <li>Review the two permissions independently and return to the client.</li>
              </ol>
              <p>
                Approved driving-data reads exclude raw media and measurement series, clips and clip links,
                contacts, precise location, finished reports, and other accounts’ data.
              </p>
            </details>
            <p className="connections-note">
              An authorized external agent can request approved driving-data reads or report authoring.
            </p>
            {mcpClients.length === 0 ? (
              <p>No MCP clients have access.</p>
            ) : (
              <ul className="connections-list">
                {mcpClients.map((client) => (
                  <li key={client.clientId} className="connections-card">
                    <h3>
                      {client.clientName}
                      {client.showHost && <span className="connections-host"> ({client.hostname})</span>}
                    </h3>
                    <dl className="connections-rows">
                      <div>
                        <dt>Read driving data</dt>
                        <dd data-state={client.read ? 'ready' : 'pending'}>
                          {client.read ? 'Active' : 'No active grant'}
                        </dd>
                      </div>
                      <div>
                        <dt>Author reports</dt>
                        <dd data-state={client.author ? 'ready' : 'pending'}>
                          {client.author ? 'Active' : 'No active grant'}
                        </dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            )}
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
            <ul className="connections-list">
              {chat.data.map((item) => <ProviderStatusCard key={item.provider} item={item} />)}
            </ul>
          )
        )}
      </section>
    </div>
  );
}
