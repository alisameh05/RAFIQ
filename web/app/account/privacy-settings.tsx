'use client';

import Link from 'next/link';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { privatePath } from '../account-entry/return';
import { AnimatedDisclosure, CompactArcLoader } from '../pen';
import { DeleteAction } from './delete-action';
import {
  AlertCircleIcon, ArrowRightIcon, ChevronDownIcon, CircleCheckIcon, CircleOffIcon,
} from './pen-settings-icons';
import { RecordingPrivacy } from './recording-settings';
import { GateProblem, type GateRequest } from './session-contract';

type RetentionWindow = { data: string; duration: string; event: string };

const retention: RetentionWindow[] = [
  { data: 'Clip waiting to upload', duration: '24 hours', event: 'after capture' },
  { data: 'Clip stored in RAFIQ', duration: '7 days', event: 'after capture' },
  { data: 'Session and incident details', duration: '90 days', event: 'after the session ends' },
  { data: 'Precise location in RAFIQ', duration: '24 hours', event: 'after capture' },
  { data: 'Report stored in RAFIQ', duration: '30 days', event: 'after creation, or sooner if a required source expires' },
  {
    data: 'Report download link',
    duration: '5 minutes',
    event: 'from issuance. RAFIQ also checks current authorization and report eligibility when the link is used.',
  },
];

type LocationRead = 'loading' | 'failed' | 'allowed' | 'off';

function LocationPrivacy({ request, resume }: { request: GateRequest; resume: number }) {
  const [state, setState] = useState<LocationRead>('loading');
  const [attempt, setAttempt] = useState(0);
  const status = useRef<HTMLParagraphElement>(null);

  const read = useEffectEvent(async (signal: AbortSignal) => {
    try {
      const result = await request('/emergency/settings', signal);
      if (signal.aborted) return;
      if (typeof result.sharePreciseLocation !== 'boolean') {
        setState('failed');
        return;
      }
      setState(result.sharePreciseLocation ? 'allowed' : 'off');
    } catch {
      if (!signal.aborted) setState('failed');
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void read(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [attempt, resume]);

  const tone = state === 'allowed' ? 'ok' : state === 'failed' ? 'warn' : undefined;
  const label = state === 'loading' ? 'Checking…'
    : state === 'failed' ? 'Couldn’t check status'
      : state === 'allowed' ? 'Allowed for eligible alerts' : 'Off';

  return <section className="pen-privacy-consent-row" aria-labelledby="privacy-location">
    <div className="pen-privacy-consent-head">
      <h2 id="privacy-location">Precise location sharing</h2>
      <p ref={status} tabIndex={-1} role="status" className="pen-status-inline" data-tone={tone}>
        {state === 'loading' ? <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>
          : state === 'allowed' ? <CircleCheckIcon />
            : state === 'failed' ? <AlertCircleIcon />
              : <CircleOffIcon />}
        {label}
      </p>
      {state === 'failed' && <button className="pen-secondary-action" type="button" onClick={() => {
        status.current?.focus();
        setState('loading');
        setAttempt((count) => count + 1);
      }}>Retry</button>}
    </div>
    <p>RAFIQ includes a map location or link only when permission is current and a usable location is available for an eligible emergency alert. Turning sharing off prevents location inclusion in future sends. Delivered copies stay with the recipient.</p>
    <Link className="pen-arrow-link" href={privatePath('emergency-contacts')} prefetch={false}>
      Manage location sharing<ArrowRightIcon />
    </Link>
  </section>;
}

export function PrivacySettings({ accountId, email, recordingRequest, request, resume, onDeleted, onRejected, onConfirm }: {
  accountId: string;
  email: string;
  recordingRequest: Parameters<typeof RecordingPrivacy>[0]['request'];
  request: GateRequest;
  resume: number;
  onDeleted: () => void;
  onRejected: (error: GateProblem) => void;
  onConfirm: (confirming: boolean) => void;
}) {
  return <div className="privacy-settings">
    <div className="pen-privacy-consent-group">
      <RecordingPrivacy accountId={accountId} request={recordingRequest} resume={resume} />
      <LocationPrivacy request={request} resume={resume} />
    </div>
    <section className="pen-privacy-section" aria-labelledby="privacy-retention">
      <h2 id="privacy-retention">How long RAFIQ keeps data</h2>
      <div className="pen-retention-card">
        <table aria-labelledby="privacy-retention">
          <thead><tr><th scope="col">Data or access</th><th scope="col">When it expires</th></tr></thead>
          <tbody>{retention.map(({ data, duration, event }) => <tr key={data}>
            <th scope="row">{data}</th>
            <td>
              <strong className="pen-retention-duration">{duration}</strong>
              <span className="pen-retention-event">{event}</span>
            </td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="pen-privacy-purge">Deletion or expiry ends access in RAFIQ immediately. The retention policy gives RAFIQ 30 days to purge retained copies, including backups.</p>
    </section>
    <section className="pen-privacy-section" aria-labelledby="privacy-scope">
      <h2 id="privacy-scope">What deletion affects</h2>
      <div className="pen-consequence-list">
        <div className="pen-consequence-item">
          <h3>Delete a clip.</h3>
          <p>The clip becomes unavailable. Independent session and incident details remain.</p>
          <Link className="pen-arrow-link" href={privatePath('clips')} prefetch={false}>
            Open Clips<ArrowRightIcon />
          </Link>
        </div>
        <div className="pen-consequence-item">
          <h3>Delete a session.</h3>
          <p>Its records and dependent clips become unavailable. RAFIQ also withdraws hosted reports that need the deleted source.</p>
          <Link className="pen-arrow-link" href={privatePath('sessions')} prefetch={false}>
            Open Sessions<ArrowRightIcon />
          </Link>
        </div>
        <div className="pen-consequence-item">
          <h3>Copies outside RAFIQ.</h3>
          <p>Downloaded reports stay under your control. Delivered emergency messages and any included location stay with their recipients.</p>
        </div>
      </div>
      <div className="pen-accordion">
        <div className="pen-accordion-item">
          <AnimatedDisclosure label="What happens to clips waiting to upload?"
            triggerClassName="pen-accordion-trigger" panelClassName="pen-accordion-panel"
            chevron={<ChevronDownIcon className="pen-accordion-chevron" />}>
            <p>Withdrawal discards unsent clips. Sync retries cannot restore expired or deleted footage.</p>
          </AnimatedDisclosure>
        </div>
        <div className="pen-accordion-item">
          <AnimatedDisclosure label="What happens to dependent reports?"
            triggerClassName="pen-accordion-trigger" panelClassName="pen-accordion-panel"
            chevron={<ChevronDownIcon className="pen-accordion-chevron" />}>
            <p>When a required source is deleted or expires, access to report review and download ends. An external authoring client can request a new report using eligible sources.</p>
          </AnimatedDisclosure>
        </div>
      </div>
    </section>
    <section className="pen-privacy-section" aria-labelledby="privacy-external">
      <h2 id="privacy-external">External access</h2>
      <p>Read driving data lets a compatible client access approved session summaries, analytics and event details. Author reports lets the client submit drafts for review in RAFIQ. You can revoke each grant independently. Revocation ends the affected access immediately. Revoking authoring can stop a report awaiting publication.</p>
      <p>Optional chat uses separate provider-by-provider linking and sharing consent. Chat sends your messages and approved driving context. Revoking chat sharing clears the temporary conversation and suppresses invalidated replies.</p>
      <p>MCP and chat exclude clips and links, raw media or measurement series, contacts, precise location, and finished report contents. Provider sharing and precise location require separate permission.</p>
      <Link className="pen-arrow-link" href={privatePath('connections')} prefetch={false}>
        Manage connections<ArrowRightIcon />
      </Link>
      <p>Use in evaluation or training requires separate approval.</p>
    </section>
    <section className="pen-privacy-section pen-privacy-delete-section" aria-labelledby="privacy-delete">
      <h2 id="privacy-delete">Delete account</h2>
      <p>Remove access to your RAFIQ account, sessions, recordings, reports and external grants.</p>
      <DeleteAction scope="account" title="Delete your RAFIQ account?"
        onOpen={() => onConfirm(true)} onClose={() => onConfirm(false)}
        submit={async (signal) => {
          if ((await request('/account', signal, 'DELETE')).state !== 'accessRevoked') throw new Error();
        }}
        check={async (signal) => (await request('/account/deletion', signal)).state === 'accessRevoked'}
        onDeleted={onDeleted} onRejected={onRejected}>
        <p>This permanently removes RAFIQ account access for <strong>{email}</strong>. Your sessions,
          recordings and dependent reports become unavailable immediately. External grants and connections
          are revoked. Retained copies are due for purge within 30 days, including backups.</p>
        <p>Downloaded reports and delivered emergency messages stay with the people who have them.</p>
      </DeleteAction>
    </section>
  </div>;
}
