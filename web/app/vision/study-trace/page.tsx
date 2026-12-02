import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { StudyTrace } from './study-trace';

export const dynamic = 'force-dynamic';

const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const loopbackAddress = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/i;

export default async function StudyTracePage() {
  if (process.env.RAFIQ_STUDY_TRACE !== '1') notFound();

  const request = await headers();
  const host = request.get('host');
  const forwardedHost = request.get('x-forwarded-host');
  const forwardedFor = request.get('x-forwarded-for');
  const realIp = request.get('x-real-ip');
  if (!host || !loopbackHost.test(host)
    || (forwardedHost !== null && !loopbackHost.test(forwardedHost))
    || (forwardedFor !== null && !forwardedFor.split(',').every((address) => loopbackAddress.test(address.trim())))
    || (realIp !== null && !loopbackAddress.test(realIp)) || request.has('forwarded')) notFound();

  return <StudyTrace />;
}
