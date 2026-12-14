import type { RefObject } from 'react';
import { attemptTime, channelOutcome, type ContactAttempt } from './emergency-dispatch';
import { attemptEvidence, attemptsByContact, type SequenceView } from './monitoring-view';
import { PenIcon } from '../pen/icons';

/**
 * D04 inside D03. The countdown owns the urgent slot above the warning. Standing by and recorded outcomes
 * sit with the supporting statuses, except while the result holds the focus the cancel action had.
 */
export function EmergencyRegion({ countdown, seconds, sequence, message, attempts, headingRef, outcomeRef, cancelRef, onCancel }: {
  countdown: boolean;
  seconds: number;
  sequence: SequenceView;
  message?: string;
  attempts: ContactAttempt[];
  headingRef: RefObject<HTMLHeadingElement | null>;
  outcomeRef: RefObject<HTMLParagraphElement | null>;
  cancelRef: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
}) {
  return <section className="monitor-emergency" data-countdown={countdown || undefined} aria-labelledby="session-emergency-heading">
    <h2 id="session-emergency-heading" className="monitor-label"><PenIcon name="shield" size={18} />Emergency Mode</h2>
    {countdown && <>
      <h3 ref={headingRef} tabIndex={-1}>Contact alert countdown</h3>
      <p className="monitor-timer" role="timer" aria-live="off">{seconds} {seconds === 1 ? 'second' : 'seconds'} left to cancel</p>
      <button ref={cancelRef} className="monitor-button" data-tone="primary" type="button" onClick={onCancel}>
        <PenIcon name="x" size={18} />Cancel contact alert</button>
    </>}
    <div role="status" className="monitor-sequence">
      {!countdown && <p className="monitor-sequence-title"><PenIcon name={sequence.icon} size={19} />{sequence.title}</p>}
      {/* Mounted through the countdown so the successor status can take focus in the same update. */}
      <p ref={outcomeRef} tabIndex={-1} className="monitor-detail">{countdown ? '' : sequence.detail}</p>
    </div>
    {(message || attempts.length > 0) && <div className="monitor-evidence" aria-live="polite">
      {message && <p className="monitor-detail">{message}</p>}
      {attemptsByContact(attempts).map((group) => <div key={group.order}>
        <p className="monitor-contact" aria-hidden="true">Contact {group.order}</p>
        <ul>{group.attempts.map((attempt) => <li key={attempt.attemptId} data-outcome={attempt.state}>
          <PenIcon name={attemptEvidence[attempt.state].icon} size={16} />
          <div>
            <p className="monitor-channel"><span className="sr-only">Contact {group.order} · </span>{channelOutcome(attempt)}</p>
            <p className="monitor-detail">{attemptEvidence[attempt.state].detail}{' '}
              <time dateTime={attempt.updatedAt}>{attemptTime(attempt.updatedAt)}</time></p>
          </div>
        </li>)}</ul>
      </div>)}
    </div>}
  </section>;
}
