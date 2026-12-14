'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AnimatedDialog, CompactArcLoader, PenIcon } from '../pen';
import { GateProblem } from './session-contract';

type Phase = 'confirm' | 'submitting' | 'checking' | 'unknown' | 'retained' | 'rejected';

export function DeleteAction({ scope, title, children, submit, check, onDeleted, onOpen, onClose, onRejected, menuTrigger }: {
  scope: 'account' | 'clip' | 'session';
  title: string;
  children: ReactNode;
  submit: (signal: AbortSignal) => Promise<void>;
  check?: (signal: AbortSignal) => Promise<boolean>;
  onDeleted: () => void;
  onOpen?: () => void;
  onClose?: () => void;
  onRejected?: (error: GateProblem) => void;
  /** A menu item already asked for the confirmation, so it opens on mount and returns focus here. */
  menuTrigger?: React.RefObject<HTMLElement | null>;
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
        // The service confirmed that the clip is still there, so retrying is safe.
        if (scope === 'clip') {
          if (!signal.aborted) setPhase('retained');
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
  const clip = scope === 'clip';
  const checkFirst = clip && phase === 'unknown' && check;
  return <AnimatedDialog label={title} role="alertdialog" returnFocus={menuTrigger}
    trigger={menuTrigger ? undefined : clip ? <><PenIcon name="trash" size={18} />{label}</> : label}
    icon={menuTrigger && <span className="clip-dialog-icon"><PenIcon name="trash" size={24} /></span>}
    triggerClassName={'pen-danger-action deletion-action' + (clip ? ' clip-delete' : '')}
    dialogClassName={clip ? 'pen-dialog clip-dialog' + (menuTrigger ? '' : ' clip-dialog-replay') : 'pen-dialog'}
    closeLabel={phase === 'unknown' && !clip ? 'Close' : 'Cancel'} closeClassName="pen-secondary-action"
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
        onClick={() => void run(true)}>{clip ? 'Check status' : 'Check outcome'}</button>}
      {!checkFirst && <button type="button" className="pen-danger-action deletion-action" disabled={busy}
        onClick={() => void run(false)}>
        {phase === 'unknown' || phase === 'rejected' || phase === 'retained' ? 'Retry deletion'
          : clip && busy ? phase === 'checking' ? 'Checking…' : 'Deleting…' : label}
      </button>}
    </>}>
    <div id={id + '-description'}>{children}</div>
    {busy && <p ref={progress} className="pen-dialog-status" role="status" tabIndex={-1}>
      <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>
      {phase === 'checking' ? (scope === 'account' ? 'Checking whether account access was removed…'
        : 'Checking whether this ' + scope + ' was deleted…') : 'Deleting ' + scope + '…'}
    </p>}
    {phase === 'retained' && <p ref={progress} className="pen-dialog-alert" tabIndex={-1} role="alert">
      The clip could not be deleted. You can try again.
    </p>}
    {phase === 'rejected' && <p ref={progress} className="pen-dialog-alert" tabIndex={-1} role="alert">
      RAFIQ could not accept this deletion. Review your access and try again.
    </p>}
    {phase === 'unknown' && <p ref={progress} className="pen-dialog-alert" tabIndex={-1} role="alert">
      {checkFirst ? 'Deletion status is unknown. Check before trying again.'
        : 'The deletion outcome is unknown. You can safely retry this request.'}
    </p>}
  </AnimatedDialog>;
}
