'use client';

import { useEffect, useRef, useState } from 'react';
import { createIndexedDbPrivateStore, privateStoreCallbacks } from './private-store';
import type { GateRequest } from './session-contract';

export function PrivateKeyPanel({ accountId, deviceId, request, onReady }: {
  accountId: string;
  deviceId: string;
  request: GateRequest;
  onReady?: (keyId: string) => void;
}) {
  const [state, setState] = useState<'checking' | 'ready' | 'failed'>('checking');
  const [keyId, setKeyId] = useState('');
  const [attempt, setAttempt] = useState(0);
  const ready = useRef(onReady);
  useEffect(() => { ready.current = onReady; }, [onReady]);

  useEffect(() => {
    let active = true;
    const store = createIndexedDbPrivateStore(privateStoreCallbacks(request, ''));
    void store.ensureKey(accountId, deviceId).then((handle) => {
      if (!active) return;
      setKeyId(handle.keyId);
      setState('ready');
      ready.current?.(handle.keyId);
    }).catch(() => {
      if (active) setState('failed');
    });
    return () => { active = false; };
    // The gate request is scoped to the current authorized driver and retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, deviceId, attempt]);

  return <section className="private-key-panel" aria-labelledby="private-key-heading">
    <h2 id="private-key-heading">Private key custody</h2>
    <ul className="readiness-list">
      <li data-ready={state === 'ready'}>
        <strong>Driver-bound key</strong>
        <span>{state === 'checking' ? 'Checking the private key bound to this driver and device…'
          : state === 'failed' ? 'The private key is unavailable for this driver. Sign in again and retry.'
            : `Key ${keyId.slice(0, 8)}… is wrapped with synthetic AES-KW and usable only in this tab’s memory.`}</span>
      </li>
      <li data-ready={true}>
        <strong>Local storage</strong>
        <span>IndexedDB keeps ciphertext and the wrapped key only. Raw frames, keys and measurements are never written there.</span>
      </li>
    </ul>
    {state === 'failed' && <div className="profile-actions">
      <button className="entry-action entry-secondary" type="button"
        onClick={() => { setState('checking'); setAttempt((value) => value + 1); }}>Retry key check</button>
    </div>}
  </section>;
}
