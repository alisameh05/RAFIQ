import { connection } from 'next/server';
import { notFound } from 'next/navigation';
import { monitoringFixtureEnabled } from '../../account-entry/runtime-mode';
import { PenPreview } from './preview';

export default async function Page() {
  await connection();
  if (!monitoringFixtureEnabled()) notFound();
  return <PenPreview />;
}
