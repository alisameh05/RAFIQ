'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, Banner, CompactArcLoader, PenIcon } from '../pen';
import { PendingLine } from './pending-line';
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

// Always private (Yg2Y0): one boundary per excluded category.
const EXCLUSIONS = [
  'Raw camera media, incident clips or clip links, raw measurement series, contacts, precise location, finished report contents, and another account’s data stay private.',
  'The client cannot enable recording, run or control a monitoring session, change settings or live thresholds, create share links, or invoke Emergency Mode.',
];

function joinScopes(scopes: McpScope[]) {
  return scopes.map((scope) => SCOPE_COPY[scope].label).join(' and ');
}

function Divider() {
  return <hr className="mcp-consent-divider" />;
}


// Permission component (H2VXr/PA6iC/JoMRk/vcTwS and dSZXs/uxzrI/KgWZx/u1fqD): checkbox, label and
// summary, then an independent details control. The checked and expanded states are independent.
function PermissionChoice({ scope, checked, disabled, onToggle }: {
  scope: McpScope;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const info = SCOPE_COPY[scope];
  const summaryId = `mcp-permission-summary-${scope.replace(':', '-')}`;
  return (
    <div className="mcp-permission" data-scope={scope} data-checked={checked}>
      <label className="mcp-permission-choice">
        <span className="mcp-permission-box">
          <input type="checkbox" checked={checked} disabled={disabled} onChange={onToggle}
            aria-describedby={summaryId} />
          <PenIcon name="check" />
        </span>
        <span className="mcp-permission-label">{info.label}</span>
        <span className="mcp-permission-summary" id={summaryId}>{info.summary}</span>
      </label>
      <AnimatedDisclosure chevron duration={0.14} className="mcp-permission-details"
        triggerClassName="mcp-detail-trigger" label={info.detailTrigger}>
        <p className="mcp-detail-text">{info.detail}</p>
      </AnimatedDisclosure>
    </div>
  );
}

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
  const [resolving, setResolving] = useState(false);
  // c5uNw: set once a status check confirms the earlier attempt was not saved. Selections stay as they were.
  const [retryDecision, setRetryDecision] = useState<'allow' | 'decline' | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [needsResolve, setNeedsResolve] = useState(false);
  const [lastDecision, setLastDecision] = useState<'allow' | 'decline'>('allow');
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
    setRetryDecision(null);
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
        setLastDecision(decision);
        setNeedsResolve(true);
        setErrorMsg('The decision state may have changed. Check decision status before continuing.');
      } else if (error instanceof GateProblem && error.status === 404) {
        setPhase('unavailable');
      } else {
        setLastDecision(decision);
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
    setResolving(true);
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
        setRetryDecision(lastDecision);
      } else {
        const refreshed = parseConsentState(
          await request(`/mcp/consent/${encodeURIComponent(state.ticket)}`, controller.signal),
        );
        setState(refreshed);
        setNeedsResolve(false);
        if (!refreshed.decision) setRetryDecision(lastDecision);
      }
    } catch {
      setErrorMsg('Couldn’t confirm decision status. Try again or start a new request from your client.');
    } finally {
      setBusy(false);
      setResolving(false);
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
        setReturnError('Your decision was saved. The return destination isn’t available in this tab.');
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(target, window.location.origin);
      } catch {
        setReturnError('Your decision was saved. The return destination is invalid.');
        return;
      }
      const allowedSchemes = new Set(['http:', 'https:', 'cursor:', 'vscode:']);
      if (!allowedSchemes.has(parsed.protocol)) {
        setReturnError('Your decision was saved. The return destination uses an unsupported protocol.');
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
      setReturnError('Your decision was saved. Try returning to the client again.');
    } finally {
      setReturnBusy(false);
    }
  }

  if (phase === 'loading') {
    return (
      <section className="mcp-consent-box" aria-label="Authorization request">
        <PendingLine label="Checking authorization request…" />
      </section>
    );
  }

  if (phase === 'changed') {
    return (
      <section className="mcp-consent-box" aria-labelledby="mcp-consent-changed">
        <h2 id="mcp-consent-changed">Permissions changed before the return</h2>
        <p>Start a new request from your client.</p>
        <div className="profile-actions">
          <Link className="entry-action entry-secondary" href={privatePath('connections')} prefetch={false}>
            Open Connections
          </Link>
        </div>
      </section>
    );
  }

  if (phase === 'unavailable' || !state) {
    return (
      <section className="mcp-consent-box" aria-labelledby="mcp-consent-unavailable">
        <h2 id="mcp-consent-unavailable">This request is unavailable</h2>
        <p>This request expired or belongs to a different sign-in. Start a new request from your client.</p>
        <div className="profile-actions">
          <Link className="entry-action entry-secondary" href={privatePath('connections')} prefetch={false}>
            Open Connections
          </Link>
        </div>
      </section>
    );
  }

  const dest = isLocalDestination(state.redirectUri);
  const skippedScopes = state.requestedScopes.filter((scope) => !state.confirmedScopes.includes(scope));
  const decisionLocked = busy || needsResolve;

  return (
    <div className="mcp-consent-shell">
      {!state.decision && <section className="mcp-consent-identity" aria-label="Requester details">
        <h2>Review access for {state.clientName}</h2>
        <dl className="mcp-consent-meta">
          <div>
            <dt>Client host</dt>
            <dd>{state.clientHost}</dd>
          </div>
          <div>
            <dt>{dest.local ? 'Local return host' : 'Return host'}</dt>
            <dd>{dest.host}</dd>
          </div>
          <div>
            <dt>Signed in as</dt>
            <dd>{accountEmail}</dd>
          </div>
        </dl>
        <AnimatedDisclosure chevron duration={0.14} className="mcp-permission-details mcp-return-details"
          triggerClassName="mcp-detail-trigger" label="Full return destination">
          <p className="mcp-detail-text">
            {dest.local ? `Local destination (${dest.host}) — ` : ''}
            <code>{state.redirectUri}</code>
          </p>
        </AnimatedDisclosure>
      </section>}

      {!state.decision && <Divider />}

      {state.decision ? (
        <section className="mcp-consent-receipt" aria-labelledby="mcp-consent-receipt-heading">
          <h2 id="mcp-consent-receipt-heading" ref={receiptHeadingRef} tabIndex={-1}>
            {state.decision === 'allow'
              ? `Permissions approved for ${state.clientName}`
              : 'Request declined'}
          </h2>
          {state.decision === 'allow' ? (
            <>
              <div className="mcp-consent-outcome">
                <p>Approved for this request</p>
                <p>{joinScopes(state.confirmedScopes)}</p>
              </div>
              {skippedScopes.length > 0 && (
                <div className="mcp-consent-outcome">
                  <p>Not granted for this request</p>
                  <p>{joinScopes(skippedScopes)}</p>
                </div>
              )}
              <Divider />
            </>
          ) : (
            <p className="connections-note">No permissions were granted for this request.</p>
          )}
          <Banner>
            {state.confirmedScopes.includes('reports:author')
              ? 'Return to the client to request a session or personal trend report. When it’s ready, open Reports in RAFIQ and select Review report.'
              : 'This request did not grant report authoring. To authorize it, open Connections for setup instructions and start a new request from your client.'}
          </Banner>
          {returnError && (
            <div className="mcp-return-error">
              <h3>Couldn’t return to {state.clientName}</h3>
              <p role="alert" className="entry-error">{returnError}</p>
            </div>
          )}
          <div className="profile-actions">
            <button
              type="button"
              className="entry-action entry-secondary"
              aria-disabled={returnBusy}
              onClick={() => void returnToClient()}
            >
              {returnBusy ? <><CompactArcLoader decorative />Returning…</>
                : `Return to ${state.clientName}`}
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
            {state.requestedScopes.map((scope) => (
              <PermissionChoice
                key={scope}
                scope={scope}
                checked={selected.includes(scope)}
                disabled={decisionLocked}
                onToggle={() => toggleScope(scope)}
              />
            ))}
          </fieldset>

          <section className="mcp-consent-privacy" aria-labelledby="mcp-always-private">
            <h2 id="mcp-always-private">Always private</h2>
            <ul>
              {EXCLUSIONS.map((boundary) => <li key={boundary}>{boundary}</li>)}
            </ul>
            <p className="mcp-consent-revocation">You can revoke each permission in Settings → Connections.</p>
          </section>

          <Divider />

          <div className="mcp-consent-decision">
            {busy ? <PendingLine label={resolving ? 'Checking whether your decision was saved…' : 'Saving your decision…'} />
              : retryDecision && !errorMsg ? <div className="mcp-consent-retry" role="status">
                <p>Couldn’t save your decision</p>
                <p>Your selection is preserved. Try saving your decision again.</p>
              </div>
                : !errorMsg && <p>Select a permission to allow access, or decline.</p>}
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
                className="entry-action entry-secondary"
                aria-disabled={decisionLocked}
                onClick={() => void submitDecision('decline')}
              >
                Decline
              </button>
              {retryDecision ? (
                <button
                  type="button"
                  className="entry-action entry-secondary"
                  aria-disabled={decisionLocked || (retryDecision === 'allow' && selected.length === 0)}
                  onClick={() => void submitDecision(retryDecision)}
                >
                  Retry saving decision
                </button>
              ) : (
                <button
                  type="button"
                  className="entry-action entry-secondary"
                  aria-disabled={decisionLocked || selected.length === 0}
                  onClick={() => void submitDecision('allow')}
                >
                  Allow selected
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
