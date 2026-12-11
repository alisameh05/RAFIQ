import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { accountApiOrigin, accountEntryEnabled } from '../../../account-entry/config';
import { AdminGate } from '../../admin-gate';
import { AdminIdentity } from '../../admin-identity';

export const metadata = { title: 'Staff invitation | RAFIQ' };

export default async function AdminInvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  await connection();
  if (!accountEntryEnabled()) notFound();
  const { token } = await params;
  const safeToken = /^[A-Za-z0-9._-]{1,512}$/.test(token) ? token : undefined;
  return (
    <AdminIdentity>
      <AdminGate apiOrigin={accountApiOrigin()} invitationToken={safeToken} />
    </AdminIdentity>
  );
}
