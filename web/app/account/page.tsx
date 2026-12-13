import { connection } from 'next/server';
import { entryContext, mcpTicketReference } from '../account-entry/return';
import { AccountEntry } from './account-entry';

export const metadata = { title: 'Account status | RAFIQ' };

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ entry?: string | string[]; ticket?: string | string[] }> }) {
  await connection();
  const query = await searchParams;
  const entry = entryContext(query.entry) ?? 'account';
  return <AccountEntry entry={entry} mcpTicket={mcpTicketReference(entry, query.ticket)} />;
}
