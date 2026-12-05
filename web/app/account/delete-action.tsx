'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { GateProblem } from './session-contract';

type Phase = 'confirm' | 'submitting' | 'checking' | 'unknown' | 'rejected';

export function DeleteAction({ scope, title, children, submit, check, onDeleted, onOpen, onClose, onRejected }: {
  scope: 'account' | 'clip' | 'session';
  title: string;
  children: ReactNode;
  submit: (signal: AbortSignal) => Promise<void>;
  check?: (signal: AbortSignal) => Promise<boolean>;
  onDeleted: () => void;
  onOpen?: () => void;
  onClose?: () => void;
  onRejected?: (error: GateProblem) => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const progress = useRef<HTMLParagraphElement>(null);
  const operation = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<Phase>('confirm');
  const busy = phase === 'submitting' || phase === 'checking';

  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    if (phase !== 'confirm') progress.current?.focus();
  }, [phase]);

  async function run(checkOnly: boolean) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    try {
      if (!checkOnly) {
        setPhase('submitting');
        try {
          await submit(signal);
          if (!signal.aborted) onDeleted();
          return;
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof GateProblem && error.status && error.status < 500
              && ![408, 425, 429].includes(error.status)) {
            setPhase('rejected');
            onRejected?.(error);
            return;
          }
        }
      }
      if (check) {
        setPhase('checking');
        if (await check(signal)) {
          if (!signal.aborted) onDeleted();
          return;
        }
      }
      if (!signal.aborted) setPhase('unknown');
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GateProblem && (error.status === 401 || error.status === 403)) onRejected?.(error);
      setPhase('unknown');
    } finally {
      operation.current = null;
    }
  }

  const label = 'Delete ' + scope;
  return <>
    <button type="button" className="entry-action entry-secondary deletion-action" ref={opener} onClick={() => {
      setPhase('confirm');
      onOpen?.();
      dialog.current?.showModal();
      cancel.current?.focus();
    }}>{label}</button>
    <dialog ref={dialog} className="profile-dialog" role="alertdialog"
      aria-labelledby={id + '-title'} aria-describedby={id + '-description'}
      onCancel={(event) => { if (busy || operation.current) event.preventDefault(); }}
      onClose={() => { opener.current?.focus(); onClose?.(); }}>
      <h2 id={id + '-title'}>{title}</h2>
      <div id={id + '-description'}>{children}</div>
      {busy && <p ref={progress} role="status" tabIndex={-1}>
        {phase === 'checking' ? (scope === 'account' ? 'Checking whether account access was removed…'
          : 'Checking whether this ' + scope + ' was deleted…') : 'Deleting ' + scope + '…'}
      </p>}
      {phase === 'rejected' && <p ref={progress} tabIndex={-1} role="alert">RAFIQ could not accept this deletion. Review your access and try again.</p>}
      {phase === 'unknown' && <p ref={progress} tabIndex={-1} role="alert">
        The deletion outcome is unknown. You can safely retry this request.
      </p>}
      <div className="profile-actions">
        <button type="button" ref={cancel} className="entry-action entry-secondary" disabled={busy}
          onClick={() => dialog.current?.close()}>{phase === 'unknown' ? 'Close' : 'Cancel'}</button>
        {phase === 'unknown' && check && <button type="button" className="entry-action entry-secondary"
          onClick={() => void run(true)}>Check outcome</button>}
        <button type="button" className="entry-action deletion-action" disabled={busy}
          onClick={() => void run(false)}>{phase === 'unknown' || phase === 'rejected' ? 'Retry deletion' : label}</button>
      </div>
    </dialog>
  </>;
}
