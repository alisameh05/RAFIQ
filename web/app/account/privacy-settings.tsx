'use client';

import Link from 'next/link';
import { privatePath } from '../account-entry/return';
import { DeleteAction } from './delete-action';
import { RecordingPrivacy } from './recording-settings';
import { GateProblem, type GateRequest } from './session-contract';

const retention = [
  ['Clip waiting to upload', '24 hours after capture'],
  ['Clip stored in RAFIQ', '7 days after capture'],
  ['Session and incident details', '90 days after the session ends'],
  ['Precise location in RAFIQ', '24 hours after capture'],
  ['Report stored in RAFIQ', '30 days after creation, or sooner if a required source expires'],
  ['Report download link', '5 minutes from issuance, with access checked on use'],
];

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
    <RecordingPrivacy accountId={accountId} request={recordingRequest} resume={resume} />
    <section aria-labelledby="privacy-retention">
      <h2 id="privacy-retention">How long RAFIQ keeps data</h2>
      <table aria-labelledby="privacy-retention">
        <thead><tr><th scope="col">Data or access</th><th scope="col">When it expires</th></tr></thead>
        <tbody>{retention.map(([data, expiry]) => <tr key={data}>
          <th scope="row">{data}</th><td>{expiry}</td>
        </tr>)}</tbody>
      </table>
      <p>Deletion or expiry ends access in RAFIQ immediately. The retention policy gives RAFIQ 30 days to purge retained copies, including backups.</p>
    </section>
    <section aria-labelledby="privacy-scope">
      <h2 id="privacy-scope">What deletion affects</h2>
      <p><strong>Delete a clip.</strong> The clip becomes unavailable. Independent session and incident details remain.</p>
      <Link href={privatePath('clips')} prefetch={false}>Open Clips</Link>
      <p><strong>Delete a session.</strong> Its records and clips become unavailable. RAFIQ also withdraws hosted reports that need that session.</p>
      <Link href={privatePath('sessions')} prefetch={false}>Open Sessions</Link>
      <p><strong>Copies outside RAFIQ.</strong> Downloaded reports stay under your control. Delivered emergency messages and any included location stay with their recipients.</p>
      <details><summary>What happens to clips waiting to upload?</summary>
        <p>Withdrawal discards unsent clips. Sync retries cannot restore expired or deleted footage.</p>
      </details>
      <details><summary>What happens to dependent reports?</summary>
        <p>When a required source is deleted or expires, access to report review and download ends. An external authoring client can request a new report using eligible sources.</p>
      </details>
    </section>
    <section aria-labelledby="privacy-external">
      <h2 id="privacy-external">External access</h2>
      <p>Read driving data and Author reports are separate grants. Revocation ends the affected access immediately. Provider sharing and precise location require separate permission.</p>
      <Link href={privatePath('connections')} prefetch={false}>Manage connections</Link>
    </section>
    <section aria-labelledby="privacy-delete">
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
