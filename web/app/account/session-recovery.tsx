'use client';

import { useState, type RefObject } from 'react';
import {
  createIndexedDbPrivateStore, privateStoreCallbacks,
} from './private-store';
import {
  GateRequest, parseSyncState, sessionDeviceId, type SessionRecord,
} from './session-contract';

/** D05 interrupted recovery: camera stays off and no live observation restarts. */
export function InterruptedRecovery({ record, accountId, boundDeviceId, request, headingRef, onRecovered }: {
  record: SessionRecord;
  accountId: string;
  boundDeviceId?: string;
  request: GateRequest;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onRecovered: () => void;
}) {
  const [state, setState] = useState<'idle' | 'working' | 'failed' | 'empty'>('idle');
  const [message, setMessage] = useState('');

  async function recover() {
    if (state === 'working') return;
    setState('working');
    setMessage('');
    const controller = new AbortController();
    try {
      const device = boundDeviceId ?? sessionDeviceId(record.sessionId);
      const store = createIndexedDbPrivateStore(privateStoreCallbacks(request, record.sessionId, controller.signal));
      if (!navigator.onLine) {
        throw new Error('Recovery requires an online verification of the same eligible driver.');
      }
      const sync = await store.flush(accountId, record.sessionId, device);
      const counts = await store.counts(accountId, record.sessionId);
      if (sync.remaining || counts.blocked) throw new Error('Required records remain unsynchronized.');
      // The authorized server receipt survives local key and receipt removal at sign-out.
      const hosted = parseSyncState(await request('/sessions/' + record.sessionId + '/sync', controller.signal));
      if (hosted.sessionId !== record.sessionId) throw new Error('Recovery status does not match the session.');
      const committed = hosted.durableItemIds;
      if (committed.length === 0) {
        setState('empty');
        setMessage('No durable records are available. The no-durable-observation rule is still awaiting owner approval, so this session stays open.');
        return;
      }
      await request('/sessions/' + record.sessionId + '/finalization', controller.signal, 'PUT', {
        kind: 'interrupted', requiredItemIds: committed,
      });
      try { sessionStorage.removeItem('rafiq-session-interrupted-' + record.sessionId); } catch { /* nothing to clear */ }
      onRecovered();
    } catch {
      setState('failed');
      setMessage('The session could not be recovered. Sign in again as the same driver and retry while the record window is open.');
    }
  }

  return <div className="session-recovery">
    <h1 ref={headingRef} tabIndex={-1}>Recover interrupted session</h1>
    <p className="entry-notice">This session was interrupted before a verified end. The camera stays off; no live
      observation or warning restarts.</p>
    <dl className="summary-grid">
      <dt>Started</dt><dd>{new Date(record.startedAt).toLocaleString()}</dd>
      <dt>State</dt><dd>{record.state === 'active' ? 'Active record window' : 'Syncing records'}</dd>
      <dt>Camera</dt><dd>Off</dd>
    </dl>
    <p>Recovery requires fresh online verification of the same eligible driver and device. Committed records stay
      encrypted until then; the session finalizes at the last durable observation.</p>
    {state === 'working' ? <p role="status">Verifying authority and preparing recovery…</p> : <>
      <div className="session-actions">
        <button className="entry-action" type="button" onClick={() => void recover()}>Recover session</button>
      </div>
      {state === 'failed' && <p role="alert">{message}</p>}
      {state === 'empty' && <p role="alert">{message}</p>}
    </>}
  </div>;
}
