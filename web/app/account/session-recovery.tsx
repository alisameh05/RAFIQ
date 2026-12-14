'use client';

import { useRef, useState, type ReactNode, type RefObject } from 'react';
import type { OutcomeRow } from './clip-outcome';
import {
  createIndexedDbPrivateStore, privateStoreCallbacks,
} from './private-store';
import { PenIcon } from '../pen/icons';
import { OutcomeHeader, OutcomePanel, OutcomeStatus, sessionIdentity } from './session-outcome';
import {
  GateRequest, parseSyncState, sessionDeviceId, type SessionRecord,
} from './session-contract';

/** D05 interrupted recovery: camera stays off and no live observation restarts. */
export function InterruptedRecovery({ record, accountId, boundDeviceId, request, headingRef, clips, online, actions, onRecovered }: {
  record: SessionRecord;
  accountId: string;
  boundDeviceId?: string;
  request: GateRequest;
  headingRef: RefObject<HTMLHeadingElement | null>;
  clips: OutcomeRow;
  online: boolean;
  actions: ReactNode;
  onRecovered: () => void;
}) {
  const [state, setState] = useState<'idle' | 'syncing' | 'finalizing' | 'failed' | 'empty'>('idle');
  const [message, setMessage] = useState('');
  const recordsHeading = useRef<HTMLHeadingElement>(null);
  const working = state === 'syncing' || state === 'finalizing';

  async function recover() {
    if (working) return;
    setState('syncing');
    setMessage('');
    // Recover leaves while it runs. Its progress appears in the records row.
    recordsHeading.current?.focus({ preventScroll: true });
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
      setState('finalizing');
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

  const records: OutcomeRow = state === 'syncing' ? {
    icon: 'refresh-cw', busy: true, title: 'Syncing session records',
    reason: 'Verifying the same eligible driver, then replaying saved records.',
  } : state === 'finalizing' ? {
    icon: 'refresh-cw', busy: true, title: 'Confirming session end',
    reason: 'The saved records reached the service. Waiting for finalization.',
  } : state === 'failed' ? { icon: 'circle-alert', tone: 'attention', title: 'Sync delayed' }
    : state === 'empty' ? { icon: 'circle-alert', tone: 'attention', title: 'Session records unavailable' }
      : online ? {
        icon: 'clock-3', title: 'Waiting for recovery',
        reason: 'Recovery verifies the same eligible driver and device, then finalizes at the last durable observation.',
      } : { icon: 'wifi-off', title: 'Waiting for connection', reason: 'Saved records can be recovered when the connection returns.' };

  return <div className="session-outcome">
    <OutcomeHeader title="Session interrupted" headingRef={headingRef} cameraOff working={working ? records.title : ''}
      identity={sessionIdentity(record.startedAt, null)}>
      <p role="status">Monitoring stopped when this session was interrupted.{working ? ' We’re recovering saved records.'
        : ' The camera stays off, and no live observation or warning restarts.'}</p>
    </OutcomeHeader>
    <OutcomePanel>
      <OutcomeStatus heading="Session records" headingRef={recordsHeading} row={records}
        action={message && <p role="alert" className="outcome-retry">{message}</p>} />
      <OutcomeStatus heading="Analytics" row={{ icon: 'clock-3', title: 'Waiting for session records',
        reason: 'The session end must be confirmed first.' }} />
      <OutcomeStatus heading="Clip uploads" optional row={clips} />
    </OutcomePanel>
    <div className="outcome-actions">
      {!working && <button className="outcome-button" data-tone="primary" type="button" onClick={() => void recover()}>
        <PenIcon name="rotate-ccw" />Recover session</button>}
      {actions}
    </div>
  </div>;
}
