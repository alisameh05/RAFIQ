'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import { attemptLabel, attemptTime, parseAttempts, type ContactAttempt } from './emergency-dispatch';
import type { GateRequest } from './session-contract';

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
    void read(scope.signal).then((result) => {
      const parsed = parseAttempts(result.attempts);
      if (!scope.signal.aborted) setAttempts(parsed);
    }).catch(() => {
      if (!scope.signal.aborted) setFailed(true);
    });
    return () => scope.abort();
  }, [sessionId, incidentId]);

  return <section aria-labelledby="incident-contact-heading">
    <h3 id="incident-contact-heading">Contact attempts</h3>
    {attempts?.length ? <ul>{attempts.map((attempt) => (
      <li key={attempt.attemptId}><span>{attemptLabel(attempt)}</span>{' · '}
        <time dateTime={attempt.updatedAt}>{attemptTime(attempt.updatedAt)}</time></li>
    ))}</ul> : <p role="status">{failed ? 'Contact evidence is unavailable.'
      : attempts ? 'No contact attempt was recorded.' : 'Loading contact evidence…'}</p>}
  </section>;
}
