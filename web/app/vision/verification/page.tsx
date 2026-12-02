import { notFound } from 'next/navigation';
import { VisionVerification } from './verification';

export const dynamic = 'force-dynamic';

export default function VisionVerificationPage() {
  if (process.env.RAFIQ_MONITORING_FIXTURE !== '1') notFound();
  return <VisionVerification />;
}
