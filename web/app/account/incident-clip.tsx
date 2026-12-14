'use client';

import { CompactArcLoader } from '../pen';
import Link from 'next/link';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { ClipStatus } from './clip-library';
import {
  clearClipOrigin, clipHref, consumeClipDeleted, incidentHref, parseClip, readClipOrigin, rememberClipOrigin, type ClipEvidence,
} from './clip-playback-contract';
import { canRetryRead, type GateRequest } from './session-contract';

export function IncidentClip({ accountId, authorityId, sessionId, incidentId, active, request, range }: {
  accountId: string;
  authorityId: string;
  sessionId: string;
  incidentId: string;
  active: boolean;
  request: GateRequest;
  range: { start: number; end: number } | null;
}) {
  const [status, setStatus] = useState<'loading' | 'expired' | 'settled' | 'retry'>('loading');
  const [expiredAt, setExpiredAt] = useState<string>();
  const [clip, setClip] = useState<ClipEvidence | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [deleted, setDeleted] = useState(false);
  const open = useRef<HTMLAnchorElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const read = useEffectEvent((signal: AbortSignal) =>
    request('/sessions/' + sessionId + '/incidents/' + incidentId + '/clip', signal));
  const reset = useEffectEvent(() => {
    setStatus('loading');
    setExpiredAt(undefined);
    setClip(null);
  });

  useEffect(() => {
    if (active && consumeClipDeleted(accountId, incidentId)) queueMicrotask(() => setDeleted(true));
  }, [accountId, active, incidentId]);

  useLayoutEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let expiry = 0;
    // Hide the prior clip state until authorization succeeds again.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    reset();
    void read(signal).then((data) => {
      if (signal.aborted) return;
      const next = parseClip(data);
      if (next.sessionId !== sessionId || next.incidentId !== incidentId) throw new Error('Unexpected incident');
      const remaining = Date.parse(next.expiresAt) - Date.now();
      function expire() {
        setClip(null);
        setExpiredAt(next.expiresAt);
        setStatus('expired');
      }
      if (remaining <= 0 || next.unavailableReason === 'expired') return expire();
      setClip(next);
      expiry = window.setTimeout(expire, remaining);
      setStatus('settled');
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      setStatus(canRetryRead(error) ? 'retry' : 'settled');
    });
    return () => {
      controller.abort();
      window.clearTimeout(expiry);
    };
  }, [accountId, authorityId, sessionId, incidentId, active, attempt]);

  useLayoutEffect(() => {
    if (!active || status === 'loading') return;
    const saved = readClipOrigin(accountId, authorityId);
    if (saved?.kind === 'incident' && saved.sessionId === sessionId && saved.incidentId === incidentId) {
      clearClipOrigin();
      const focus = open.current ?? heading.current;
      focus?.focus({ preventScroll: true });
      if (focus) window.scrollBy(0, focus.getBoundingClientRect().top - saved.offset);
    }
  }, [active, accountId, authorityId, sessionId, incidentId, status]);

  return <section className="incident-clip">
    <h3 ref={heading} tabIndex={-1}>Incident clip</h3>
    {deleted && <p role="status">Clip deleted</p>}
    {status === 'loading' || !active ? <p role="status"><CompactArcLoader label="Checking clip" /> Checking clip availability…</p>
      : status === 'expired' ? <p>Clip expired {expiredAt && <time dateTime={expiredAt}>{new Date(expiredAt).toLocaleString()}</time>}. The incident and its recorded evidence are still available.</p>
      : status === 'retry' ? <p>Clip status could not load. <button type="button" onClick={() => setAttempt(attempt + 1)}>Retry clip status</button></p>
        : clip ? <div><ClipStatus clip={clip} />
          {clip.state === 'available' && <Link href={clipHref(clip.clipId)} ref={open} prefetch={false}
            onClick={(event) => {
              window.history.replaceState(window.history.state, '', incidentHref(sessionId, incidentId));
              rememberClipOrigin({
                kind: 'incident', owner: accountId, authority: authorityId, clipId: clip.clipId, sessionId, incidentId,
                range, offset: event.currentTarget.getBoundingClientRect().top,
              });
            }}>Open clip</Link>}
        </div> : <p>No playable clip is available for this incident.</p>}
  </section>;
}
