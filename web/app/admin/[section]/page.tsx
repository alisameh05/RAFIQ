import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { accountApiOrigin, accountEntryEnabled } from '../../account-entry/config';
import { adminSectionTitles, type AdminRouteSection } from '../admin-contract';
import { AdminGate } from '../admin-gate';
import { AdminIdentity } from '../admin-identity';

function parseAdminSection(value: string): AdminRouteSection | undefined {
  switch (value) {
    case 'health':
    case 'release-readiness':
    case 'adoption':
    case 'support':
    case 'staff':
    case 'audit':
    case 'recovery':
      return value;
    default:
      return undefined;
  }
}

export async function generateMetadata({ params }: { params: Promise<{ section: string }> }) {
  const section = parseAdminSection((await params).section);
  if (!section) return { title: 'Administration | RAFIQ' };
  if (section === 'recovery') return { title: 'Recover admin access | RAFIQ' };
  if (section === 'release-readiness') return { title: 'Release Readiness | RAFIQ' };
  return { title: `${adminSectionTitles[section]} | RAFIQ` };
}

export default async function AdminSectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  await connection();
  if (!accountEntryEnabled()) notFound();
  const section = parseAdminSection((await params).section);
  if (!section) notFound();
  return (
    <AdminIdentity>
      <AdminGate apiOrigin={accountApiOrigin()} requestedSection={section} />
    </AdminIdentity>
  );
}
