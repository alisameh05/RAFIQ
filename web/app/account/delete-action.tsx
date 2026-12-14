'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AnimatedDialog, CompactArcLoader } from '../pen';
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
  return <AnimatedDialog label={title} trigger={label} role="alertdialog"
    triggerClassName="pen-danger-action deletion-action" dialogClassName="pen-dialog"
    closeLabel={phase === 'unknown' ? 'Close' : 'Cancel'} closeClassName="pen-secondary-action"
    footerClassName="pen-dialog-actions"
    describedBy={id + '-description'} preventClose={busy} canClose={() => !busy && !operation.current}
    onOpenChange={(open) => {
      if (open) {
        setPhase('confirm');
        onOpen?.();
      } else {
        onClose?.();
      }
    }}
    actions={<>
      {phase === 'unknown' && check && <button type="button" className="pen-secondary-action"
        onClick={() => void run(true)}>Check outcome</button>}
      <button type="button" className="pen-danger-action deletion-action" disabled={busy}
        onClick={() => void run(false)}>
        {phase === 'unknown' || phase === 'rejected' ? 'Retry deletion' : label}
      </button>
    </>}>
    <div id={id + '-description'}>{children}</div>
    {busy && <p ref={progress} className="pen-dialog-status" role="status" tabIndex={-1}>
      <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>
      {phase === 'checking' ? (scope === 'account' ? 'Checking whether account access was removed…'
        : 'Checking whether this ' + scope + ' was deleted…') : 'Deleting ' + scope + '…'}
    </p>}
    {phase === 'rejected' && <p ref={progress} className="pen-dialog-alert" tabIndex={-1} role="alert">
      RAFIQ could not accept this deletion. Review your access and try again.
    </p>}
    {phase === 'unknown' && <p ref={progress} className="pen-dialog-alert" tabIndex={-1} role="alert">
      The deletion outcome is unknown. You can safely retry this request.
    </p>}
  </AnimatedDialog>;
}
