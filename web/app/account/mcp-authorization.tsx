'use client';

import Link from 'next/link';
import { Banner } from '../pen';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { GateProblem, type GateRequest } from './session-contract';
import type { McpScope } from './mcp-connection-contract';

type ConsentRequestState = {
  ticket: string;
  clientId: string;
  clientName: string;
  clientHost: string;
  redirectUri: string;
  requestedScopes: McpScope[];
  attempt: number;
  decision: 'allow' | 'decline' | null;
  confirmedScopes: McpScope[];
  hasCode: boolean;
  returnUrl?: string;
};

const SCOPE_COPY: Record<McpScope, {
  label: string;
  summary: string;
  detailTrigger: string;
  detail: string;
}> = {
  'driving:read': {
    label: 'Read driving data',
    summary: 'View approved summaries, analytics, and event details from your own driving sessions.',
    detailTrigger: 'Driving data details',
    detail: 'Session IDs and timestamps, duration and usable coverage, behavior and incident counts, and validated summary metrics with their units and methods. Event details include event ID, type, start time within the session, duration, and severity.',
  },
  'reports:author': {
    label: 'Author reports',
    summary: 'Start a report job and submit a draft. You review and export the finished report in RAFIQ.',
    detailTrigger: 'Report authoring details',
    detail: 'Start a session or personal-trend report, use its approved template and evidence, check its status, and submit a draft. This permission gives access to approved inputs for the client’s own authorized job. General access to driving data requires the separate Read driving data permission.',
  },
};

const EXCLUSIONS = 'The client cannot access raw camera media, incident clips or clip links, raw measurement series, contacts, precise location, finished report contents, or another account’s data. The client also cannot enable recording, run or control a monitoring session, change settings or live thresholds, create share links, or invoke Emergency Mode.';

function isLocalDestination(uri: string): { local: boolean; host: string } {
  try {
    const parsed = new URL(uri);
    const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    return { local, host: parsed.host };
  } catch {
    return { local: false, host: uri };
  }
}

function parseConsentState(raw: unknown): ConsentRequestState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid consent response');
  const body = raw as Record<string, unknown>;
  if (
    typeof body.ticket !== 'string'
    || typeof body.clientId !== 'string'
    || typeof body.clientName !== 'string'
    || typeof body.clientHost !== 'string'
    || typeof body.redirectUri !== 'string'
    || !Array.isArray(body.requestedScopes)
    || typeof body.attempt !== 'number'
  ) {
    throw new Error('Invalid consent response');
  }
  return {
    ticket: body.ticket,
    clientId: body.clientId,
    clientName: body.clientName,
    clientHost: body.clientHost,
    redirectUri: body.redirectUri,
    requestedScopes: body.requestedScopes.filter((s): s is McpScope => s === 'driving:read' || s === 'reports:author'),
    attempt: body.attempt,
    decision: body.decision === 'allow' || body.decision === 'decline' ? body.decision : null,
    confirmedScopes: Array.isArray(body.confirmedScopes)
      ? body.confirmedScopes.filter((s): s is McpScope => s === 'driving:read' || s === 'reports:author')
      : [],
    hasCode: body.hasCode === true,
    returnUrl: typeof body.returnUrl === 'string' ? body.returnUrl : undefined,
  };
}

export function McpAuthorization({
  ticket,
  accountEmail,
  request,
}: {
  ticket?: string;
  accountEmail: string;
  request: GateRequest;
}) {
  const router = useRouter();
  const [phase, setPhase] = useState<'loading' | 'ready' | 'unavailable' | 'changed'>('loading');
  const [state, setState] = useState<ConsentRequestState | null>(null);
  const [selected, setSelected] = useState<McpScope[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [needsResolve, setNeedsResolve] = useState(false);
  const [returnBusy, setReturnBusy] = useState(false);
  const [returnError, setReturnError] = useState('');
  const receiptHeadingRef = useRef<HTMLHeadingElement>(null);
  const actionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    actionAbortRef.current?.abort();
  }, []);

  const loadRequest = useEffectEvent(async (signal: AbortSignal) => {
    if (!ticket) {
      setPhase('unavailable');
      return;
    }
    setPhase('loading');
    setErrorMsg('');
    try {
      const data = parseConsentState(await request(`/mcp/consent/${encodeURIComponent(ticket)}`, signal));
      if (!signal.aborted) {
        setState(data);
        setSelected([]);
        setPhase('ready');
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GateProblem && error.code === 'mcp_permissions_changed') {
        setPhase('changed');
        return;
      }
      setPhase('unavailable');
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void loadRequest(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [ticket]);

  useEffect(() => {
    if (state?.decision) {
      receiptHeadingRef.current?.focus();
    }
  }, [state?.decision]);

  function toggleScope(scope: McpScope) {
    if (busy || needsResolve) return;
    setSelected((prev) => (prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope]));
  }

  async function submitDecision(decision: 'allow' | 'decline') {
    if (!state || busy || needsResolve) return;
    if (decision === 'allow' && selected.length === 0) return;
    setBusy(true);
    setErrorMsg('');
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;
    try {
      const updated = parseConsentState(
        await request(`/mcp/consent/${encodeURIComponent(state.ticket)}`, controller.signal, 'POST', {
          decision,
          attempt: state.attempt,
          scopes: decision === 'allow' ? selected : [],
        }),
      );
      setState(updated);
      if (updated.returnUrl) {
        try {
          sessionStorage.setItem(`rafiq-mcp-return:${updated.ticket}`, updated.returnUrl);
        } catch {
          // Session storage may be unavailable; receipt recovery still validates grant state.
        }
      }
    } catch (error) {
      if (error instanceof GateProblem && error.status === 409) {
        setNeedsResolve(true);
        setErrorMsg('The decision state may have changed. Check decision status before continuing.');
      } else if (error instanceof GateProblem && error.status === 404) {
        setPhase('unavailable');
      } else {
        setNeedsResolve(true);
        setErrorMsg('Couldn’t save your decision. Check decision status to continue safely.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function resolveDecision() {
    if (!state || busy) return;
    setBusy(true);
    setErrorMsg('');
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;
    try {
      const res = await request(`/mcp/consent/${encodeURIComponent(state.ticket)}/resolve`, controller.signal, 'POST', {
        attempt: state.attempt,
      });
      if (typeof res.attempt === 'number') {
        setState((prev) => (prev ? { ...prev, attempt: res.attempt as number } : prev));
        setNeedsResolve(false);
      } else {
        const refreshed = parseConsentState(
          await request(`/mcp/consent/${encodeURIComponent(state.ticket)}`, controller.signal),
        );
        setState(refreshed);
        setNeedsResolve(false);
      }
    } catch {
      setErrorMsg('Couldn’t confirm decision status. Try again or start a new request from your client.');
    } finally {
      setBusy(false);
    }
  }

  async function returnToClient() {
    if (!state || returnBusy) return;
    setReturnBusy(true);
    setReturnError('');
    actionAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;
    try {
      await request(`/mcp/consent/${encodeURIComponent(state.ticket)}/return`, controller.signal, 'POST');
      let target = state.returnUrl;
      if (!target) {
        try {
          target = sessionStorage.getItem(`rafiq-mcp-return:${state.ticket}`) ?? undefined;
        } catch {
          target = undefined;
        }
      }
      if (!target) {
        setReturnError('Return destination is unavailable in this tab. Start a new request from your client.');
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(target, window.location.origin);
      } catch {
        setReturnError('Return destination is invalid. Start a new request from your client.');
        return;
      }
      const allowedSchemes = new Set(['http:', 'https:', 'cursor:', 'vscode:']);
      if (!allowedSchemes.has(parsed.protocol)) {
        setReturnError('Return destination uses an unsupported protocol. Start a new request from your client.');
        return;
      }
      try {
        sessionStorage.removeItem(`rafiq-mcp-return:${state.ticket}`);
      } catch {
        // Ignore storage errors on cleanup.
      }
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === window.location.origin) {
        router.push(`${parsed.pathname}${parsed.search}${parsed.hash}`);
      } else {
        window.location.href = parsed.href;
      }
    } catch (error) {
      if (error instanceof GateProblem && error.code === 'mcp_permissions_changed') {
        setPhase('changed');
        return;
      }
      setReturnError('Couldn’t verify permissions before returning. Start a new request from your client.');
    } finally {
      setReturnBusy(false);
    }
  }

  if (phase === 'loading') {
    return <p role="status">Checking authorization request…</p>;
  }

  if (phase === 'changed') {
    return (
      <section className="mcp-consent-box" aria-labelledby="mcp-consent-changed">
        <h2 id="mcp-consent-changed">Permissions changed before the return</h2>
        <p>Start a new request from your client.</p>
        <p><Link href={privatePath('connections')} prefetch={false}>Open Connections</Link></p>
      </section>
    );
  }

  if (phase === 'unavailable' || !state) {
    return (
      <section className="mcp-consent-box" aria-labelledby="mcp-consent-unavailable">
        <h2 id="mcp-consent-unavailable">This request is unavailable</h2>
        <p>This request expired or belongs to a different sign-in. Start a new request from your client.</p>
        <p><Link href={privatePath('connections')} prefetch={false}>Open Connections</Link></p>
      </section>
    );
  }

  const dest = isLocalDestination(state.redirectUri);
  const skippedScopes = state.requestedScopes.filter((scope) => !state.confirmedScopes.includes(scope));

  return (
    <div className="mcp-consent-shell">
      <section className="mcp-consent-identity" aria-label="Requester details">
        <h2>Review access for {state.clientName}</h2>
        <dl className="connections-rows">
          <div>
            <dt>Requesting client</dt>
            <dd>{state.clientName} · {state.clientHost}</dd>
          </div>
          <div>
            <dt>Signed in as</dt>
            <dd>{accountEmail}</dd>
          </div>
          <div>
            <dt>Return destination</dt>
            <dd>
              {dest.local ? `Local destination (${dest.host}) — ` : ''}
              <code>{state.redirectUri}</code>
            </dd>
          </div>
        </dl>
      </section>

      {state.decision ? (
        <section className="mcp-consent-receipt" aria-labelledby="mcp-consent-receipt-heading">
          <h2 id="mcp-consent-receipt-heading" ref={receiptHeadingRef} tabIndex={-1}>
            {state.decision === 'allow'
              ? `Permissions approved for ${state.clientName}`
              : 'Request declined'}
          </h2>
          {state.decision === 'allow' ? (
            <>
              <ul>
                {state.confirmedScopes.map((scope) => (
                  <li key={scope}>{SCOPE_COPY[scope].label}</li>
                ))}
              </ul>
              {skippedScopes.length > 0 && (
                <p>
                  Not granted in this decision: {skippedScopes.map((s) => SCOPE_COPY[s].label).join(', ')}.
                </p>
              )}
            </>
          ) : (
            <p>No permissions were granted for this request.</p>
          )}
          <Banner>
            {state.confirmedScopes.includes('reports:author')
              ? 'Return to the client to request a session or personal trend report. When it’s ready, open Reports in RAFIQ and select Review report.'
              : 'This request did not grant report authoring. To authorize it, open Connections for setup instructions and start a new request from your client.'}
          </Banner>
          {returnError && <p role="alert" className="entry-error">{returnError}</p>}
          <div className="profile-actions">
            <button
              type="button"
              className="entry-action"
              aria-disabled={returnBusy}
              onClick={() => void returnToClient()}
            >
              {returnBusy ? 'Returning…' : `Return to ${state.clientName}`}
            </button>
            <Link className="entry-action entry-secondary" href={privatePath('connections')} prefetch={false}>
              Open Connections
            </Link>
          </div>
        </section>
      ) : (
        <>
          <fieldset className="mcp-consent-fieldset">
            <legend>Choose permissions</legend>
            {state.requestedScopes.map((scope) => {
              const info = SCOPE_COPY[scope];
              const checked = selected.includes(scope);
              return (
                <div key={scope} className="mcp-consent-row">
                  <label className="monitoring-choice">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || needsResolve}
                      onChange={() => toggleScope(scope)}
                    />
                    <span>{info.label}</span>
                  </label>
                  <p className="connections-note">{info.summary}</p>
                  <details className="connections-disclosure">
                    <summary>{info.detailTrigger}</summary>
                    <p>{info.detail}</p>
                  </details>
                </div>
              );
            })}
          </fieldset>

          <section className="mcp-consent-privacy" aria-labelledby="mcp-always-private">
            <h2 id="mcp-always-private">Always private</h2>
            <p>{EXCLUSIONS}</p>
            <p className="connections-note">
              You can revoke each permission in Settings → Connections.
            </p>
          </section>

          <p className="connections-note">Select a permission to allow access, or decline.</p>
          {busy && <p role="status" className="profile-status">Saving your decision…</p>}
          {errorMsg && <p role="alert" className="entry-error">{errorMsg}</p>}

          <div className="mcp-consent-actions">
            {needsResolve && (
              <button
                type="button"
                className="entry-action entry-secondary"
                aria-disabled={busy}
                onClick={() => void resolveDecision()}
              >
                Check decision status
              </button>
            )}
            <button
              type="button"
              className="entry-action"
              aria-disabled={busy || needsResolve || selected.length === 0}
              onClick={() => void submitDecision('allow')}
            >
              Allow selected
            </button>
            <button
              type="button"
              className="entry-action entry-secondary"
              aria-disabled={busy || needsResolve}
              onClick={() => void submitDecision('decline')}
            >
              Decline
            </button>
          </div>
        </>
      )}
    </div>
  );
}
