'use client';

import { DeleteAction } from './delete-action';
import { clearLocalClips } from './clip-private-store';
import { notifyPrivateAccess } from './private-access';
import { clearPrivateSession } from './private-store';
import { historyBackHref, rememberSessionDeleted } from './session-history';
import type { GateRequest, SessionRecord } from './session-contract';

export function DeleteSessionAction({ accountId, record, request, onDeleted }: {
  accountId: string;
  record: SessionRecord;
  request: GateRequest;
  onDeleted: () => void;
}) {
  const { sessionId, startedAt } = record;
  async function finishDeletion() {
    onDeleted();
    rememberSessionDeleted(accountId);
    const returnTo = historyBackHref();
    try {
      notifyPrivateAccess({ type: 'sessionDeleted', accountId, resourceId: sessionId });
      sessionStorage.removeItem('rafiq-session-interrupted-' + sessionId);
      sessionStorage.removeItem('rafiq-session-recording-' + sessionId);
    } catch { /* hosted access is already revoked */ }
    await Promise.allSettled([clearPrivateSession(accountId, sessionId), clearLocalClips(accountId, sessionId)]);
    window.location.replace(returnTo);
  }

  const start = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'long', timeStyle: 'long',
  }).format(new Date(startedAt));
  return <DeleteAction scope="session" title="Delete this session?"
    submit={async (signal) => { await request('/sessions/' + sessionId, signal, 'DELETE'); }}
    check={async (signal) => (await request('/sessions/' + sessionId + '/deletion', signal)).state === 'deleted'}
    onDeleted={() => { void finishDeletion(); }}>
    <p>Session started {start}</p>
    <p>This removes the session, its incidents and recordings. RAFIQ withdraws hosted reports
      that need this session. Copies already downloaded stay with the people who have them.</p>
  </DeleteAction>;
}
