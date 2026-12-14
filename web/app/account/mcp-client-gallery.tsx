'use client';

import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { BorderBeamCard, PenIcon, SpotlightCard } from '../pen';
import {
  buildClientSnippet,
  MCP_GALLERY_CLIENTS,
  normalizeTunnelEndpoint,
  type McpGalleryClientId,
} from './mcp-connection-contract';

export function McpClientGallery({
  localEndpoint,
  configuredTunnelEndpoint,
}: {
  localEndpoint: string;
  configuredTunnelEndpoint?: string | null;
}) {
  const galleryId = useId();
  const [selected, setSelected] = useState<McpGalleryClientId>('claude-desktop');
  const [tunnelInput, setTunnelInput] = useState(configuredTunnelEndpoint ?? '');
  const [copyState, setCopyState] = useState<{ clientId: McpGalleryClientId; status: 'copied' | 'failed' } | null>(null);
  const tabRefs = useRef<Partial<Record<McpGalleryClientId, HTMLButtonElement | null>>>({});

  const tunnel = normalizeTunnelEndpoint(tunnelInput);
  const activeEndpoint = tunnel.endpoint ?? localEndpoint;
  const activeClient = MCP_GALLERY_CLIENTS.find((entry) => entry.id === selected) ?? MCP_GALLERY_CLIENTS[0];
  const snippet = buildClientSnippet(activeClient.id, localEndpoint, tunnel.endpoint);

  function selectClient(id: McpGalleryClientId) {
    setSelected(id);
    setCopyState(null);
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = MCP_GALLERY_CLIENTS.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = count - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = MCP_GALLERY_CLIENTS[nextIndex];
    selectClient(target.id);
    tabRefs.current[target.id]?.focus();
  }

  async function copySnippet() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(snippet);
      setCopyState({ clientId: activeClient.id, status: 'copied' });
    } catch {
      setCopyState({ clientId: activeClient.id, status: 'failed' });
    }
  }

  const tunnelInputId = `${galleryId}-tunnel-url`;
  const tunnelErrorId = `${galleryId}-tunnel-error`;
  const activeTabId = `${galleryId}-tab-${activeClient.id}`;
  const activePanelId = `${galleryId}-panel-${activeClient.id}`;

  return (
    <section className="mcp-gallery" aria-labelledby={`${galleryId}-heading`}>
      <SpotlightCard className="mcp-gallery-card">
        <div className="mcp-gallery-header">
          <h3 id={`${galleryId}-heading`}>Local MCP Client Gallery</h3>
          <p className="connections-note">
            Copy a ready-to-use configuration for your MCP client using the live endpoint{' '}
            <code className="mcp-gallery-inline-code">{activeEndpoint}</code>.
          </p>
        </div>

        <div className="mcp-gallery-tunnel">
          <label htmlFor={tunnelInputId}>Optional HTTPS dev-tunnel URL (for remote MCP clients)</label>
          <div className="mcp-gallery-tunnel-row">
            <input
              id={tunnelInputId}
              type="url"
              inputMode="url"
              placeholder="https://your-tunnel.trycloudflare.com"
              value={tunnelInput}
              aria-invalid={tunnel.error ? 'true' : undefined}
              aria-describedby={tunnel.error ? tunnelErrorId : undefined}
              onChange={(event) => {
                setTunnelInput(event.target.value);
                setCopyState(null);
              }}
            />
            {tunnelInput && (
              <button
                type="button"
                className="entry-action entry-secondary"
                onClick={() => {
                  setTunnelInput(configuredTunnelEndpoint ?? '');
                  setCopyState(null);
                }}
              >
                Reset tunnel URL
              </button>
            )}
          </div>
          {tunnel.error ? (
            <p id={tunnelErrorId} role="alert" className="entry-error">{tunnel.error}</p>
          ) : tunnel.endpoint ? (
            <p className="connections-note">
              Snippets below use tunnel endpoint <code className="mcp-gallery-inline-code">{tunnel.endpoint}</code>.
            </p>
          ) : null}
        </div>

        <div className="mcp-gallery-tabs" role="tablist" aria-label="Local MCP clients">
          {MCP_GALLERY_CLIENTS.map((client, index) => {
            const isSelected = client.id === activeClient.id;
            return (
              <button
                key={client.id}
                ref={(node) => { tabRefs.current[client.id] = node; }}
                id={`${galleryId}-tab-${client.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls={`${galleryId}-panel-${client.id}`}
                tabIndex={isSelected ? 0 : -1}
                className={isSelected ? 'mcp-gallery-tab mcp-gallery-tab-active' : 'mcp-gallery-tab'}
                onClick={() => selectClient(client.id)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
              >
                {client.name}
              </button>
            );
          })}
        </div>

        <div
          id={activePanelId}
          role="tabpanel"
          aria-labelledby={activeTabId}
          className="mcp-gallery-panel"
        >
          <BorderBeamCard key={activeClient.id} className="mcp-gallery-beam">
            <div className="mcp-gallery-panel-meta">
              <p className="mcp-gallery-client-summary">{activeClient.summary}</p>
              <dl className="connections-rows">
                <div>
                  <dt>Transport</dt>
                  <dd>{activeClient.transport}</dd>
                </div>
                <div>
                  <dt>Config location</dt>
                  <dd>{activeClient.configPath}</dd>
                </div>
              </dl>
            </div>

            <ol className="mcp-gallery-steps">
              {activeClient.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>

            <pre className="mcp-gallery-code" tabIndex={0} aria-label={`${activeClient.name} configuration snippet`}>
              <code>{snippet}</code>
            </pre>

            <div className="profile-actions">
              <button
                type="button"
                className="entry-action entry-secondary"
                onClick={() => void copySnippet()}
              >
                <PenIcon name="copy" />Copy {activeClient.name} config
              </button>
              <span className="profile-status connections-status-line" role="status">
                {copyState?.clientId === activeClient.id && copyState.status === 'copied' && (
                  <><PenIcon name="check" />{activeClient.name} config copied</>
                )}
              </span>
            </div>
            {copyState?.clientId === activeClient.id && copyState.status === 'failed' && (
              <p role="alert">Couldn’t copy. Select and copy the {activeClient.name} snippet.</p>
            )}
          </BorderBeamCard>
        </div>
      </SpotlightCard>
    </section>
  );
}
