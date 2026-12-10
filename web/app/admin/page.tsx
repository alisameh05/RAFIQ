import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { accountApiOrigin, accountEntryEnabled } from '../account-entry/config';
import { AdminGate } from './admin-gate';
import { AdminIdentity } from './admin-identity';

export const metadata = { title: 'Administration | RAFIQ' };

export default async function AdminEntryPage() {
  await connection();
  if (!accountEntryEnabled()) notFound();
  return (
    <AdminIdentity>
      <AdminGate apiOrigin={accountApiOrigin()} />
    </AdminIdentity>
  );
}
