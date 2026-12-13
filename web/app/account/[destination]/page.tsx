import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { appleLinkResult } from '../../account-entry/apple-link-return';
import { privateDestination, privateTitles } from '../../account-entry/return';
import { AccountEntry } from '../account-entry';

type DestinationPage = {
  params: Promise<{ destination: string }>;
  searchParams: Promise<{ appleLink?: string | string[]; from?: string | string[]; sessionId?: string | string[]; runId?: string | string[]; releaseId?: string | string[]; provider?: string | string[]; ticket?: string | string[]; id?: string | string[] }>;
};

export async function generateMetadata({ params }: DestinationPage) {
  const destination = privateDestination((await params).destination);
  return { title: (destination ? privateTitles[destination] : 'Private workspace') + ' | RAFIQ' };
}

function singleReference(value: string | string[] | undefined) {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^[a-z0-9-]{1,64}$/i.test(value) ? value : 'invalid-reference';
}

function singleTicket(value: string | string[] | undefined) {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : 'invalid-ticket';
}

export default async function PrivatePage({ params, searchParams }: DestinationPage) {
  await connection();
  const destination = privateDestination((await params).destination);
  if (!destination) notFound();
  const query = await searchParams;
  const result = destination === 'profile' ? appleLinkResult(query.appleLink) : undefined;
  return <AccountEntry entry={destination} destination={destination} appleLinkResult={result}
    whatIfSourceId={destination === 'what-if' ? singleReference(query.sessionId) : undefined}
    whatIfRunId={destination === 'what-if' ? singleReference(query.runId) : undefined}
    benchmarkReleaseId={destination === 'benchmark' ? singleReference(query.releaseId) : undefined}
    chatProvider={destination === 'chat-connection' || destination === 'chat' ? singleReference(query.provider) : undefined}
    mcpTicket={destination === 'mcp-authorize' ? singleTicket(query.ticket) : undefined}
    reportId={destination === 'report' ? singleReference(query.id) : undefined}
    fromReadiness={destination === 'emergency-contacts' && query.from === 'readiness'} />;
}
