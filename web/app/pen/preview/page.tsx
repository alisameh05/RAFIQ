import { connection } from 'next/server';
import { notFound } from 'next/navigation';
import { PenPreview } from './preview';

export default async function Page() {
  await connection();
  if (process.env.RAFIQ_MONITORING_FIXTURE !== '1') notFound();
  return <PenPreview />;
}
