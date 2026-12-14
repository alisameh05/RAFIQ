'use client';

import { AnimatedDisclosure, CompactArcLoader } from '../pen';
import { useEffect, useEffectEvent, useState } from 'react';
import {
  attemptLabel, attemptTime, deliveryPollDelay, initialDeliveryPollMs, outcomeLabel, parseAttempts,
  type ContactAttempt,
} from './emergency-dispatch';
import { canRetryRead, type GateRequest } from './session-contract';

export function IncidentContactAttempts({ sessionId, incidentId, request }: {
  sessionId: string; incidentId: string; request: GateRequest;
}) {
  const [attempts, setAttempts] = useState<ContactAttempt[]>();
  const [failed, setFailed] = useState(false);
  const read = useEffectEvent((signal: AbortSignal) => request(
    '/sessions/' + encodeURIComponent(sessionId) + '/emergency/attempts?' + new URLSearchParams({ incidentId }), signal,
  ));

  useEffect(() => {
    const scope = new AbortController();
    let inFlight = false;
    let timer: number | undefined;
    let previous: string | undefined;
    let interval = initialDeliveryPollMs;
    async function refresh() {
      if (inFlight || scope.signal.aborted || !navigator.onLine || document.hidden) return;
      window.clearTimeout(timer);
      inFlight = true;
      let next: number | undefined;
      try {
        const result = await read(AbortSignal.any([scope.signal, AbortSignal.timeout(5_000)]));
        const parsed = parseAttempts(result.attempts);
        const serialized = JSON.stringify(parsed);
        if (!scope.signal.aborted) {
          if (serialized !== previous) {
            previous = serialized;
            interval = initialDeliveryPollMs;
            setAttempts(parsed);
          }
          setFailed(false);
        }
        // Recorded attempts may still receive provider evidence after the sequence closes.
        if (parsed.length) next = deliveryPollDelay(interval);
      } catch (error) {
        if (!scope.signal.aborted) {
          setAttempts(undefined);
          setFailed(true);
          previous = undefined;
        }
        if (canRetryRead(error)) next = deliveryPollDelay(interval, error);
      } finally {
        inFlight = false;
        if (next !== undefined && !scope.signal.aborted && !document.hidden && navigator.onLine) {
          interval = Math.min(15_000, interval * 2);
          timer = window.setTimeout(() => { void refresh(); }, next);
        }
      }
    }
    function reconnect() {
      window.clearTimeout(timer);
      interval = initialDeliveryPollMs;
      void refresh();
    }
    reconnect();
    window.addEventListener('online', reconnect);
    document.addEventListener('visibilitychange', reconnect);
    return () => {
      scope.abort();
      window.clearTimeout(timer);
      window.removeEventListener('online', reconnect);
      document.removeEventListener('visibilitychange', reconnect);
    };
  }, [sessionId, incidentId]);

  return <section aria-labelledby="incident-contact-heading">
    <h3 id="incident-contact-heading">Contact attempts</h3>
    {attempts?.length ? <RecordedContactAttempts attempts={attempts} />
      : <p role="status">{!failed && !attempts && <CompactArcLoader label="Checking delivery" />}{failed ? 'Contact evidence is unavailable.'
        : attempts ? 'No contact attempt was recorded.' : 'Loading contact evidence…'}</p>}
  </section>;
}

export function RecordedContactAttempts({ attempts }: { attempts: ContactAttempt[] }) {
  if (attempts.length === 0) return <p>No contact attempt was recorded.</p>;
  return <ul>{attempts.map((attempt) => (
    <li key={attempt.attemptId}><span>{attemptLabel(attempt)}</span>{' · '}
      <time dateTime={attempt.updatedAt}>{attemptTime(attempt.updatedAt)}</time>
      {attempt.updates?.length ? <AnimatedDisclosure label="Delivery updates" chevron>
        <ol>{attempt.updates.map((update, index) => (
          <li key={index}>{outcomeLabel(update)}{' · '}
            <time dateTime={update.updatedAt}>{attemptTime(update.updatedAt)}</time></li>
        ))}</ol>
      </AnimatedDisclosure> : null}
    </li>
  ))}</ul>;
}
