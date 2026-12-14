import { auth } from '@clerk/nextjs/server';
import { notFound, redirect } from 'next/navigation';
import { connection } from 'next/server';
import { accountEntryEnabled, socialEntryOrigin, publishedSupportContact, signupOpen } from '../../account-entry/config';
import { socialResult } from '../../account-entry/social-return';
import { accountPath, entryContext, mcpTicketReference, privatePath, whatIfRunReference } from '../../account-entry/return';
import { EntryIdentity, EntryShell } from '../../account-entry/shell';
import { DriverAccess } from '../driver-access';

type Props = {
  params: Promise<{ step?: string[] }>;
  searchParams: Promise<{ entry?: string | string[]; google?: string | string[]; apple?: string | string[]; runId?: string | string[]; ticket?: string | string[] }>;
};

export async function generateMetadata({ params }: Props) {
  return { title: (await params).step?.[0] === 'recover' ? 'Recover access | RAFIQ' : 'Sign in | RAFIQ' };
}

export default async function SignInPage({ params, searchParams }: Props) {
  await connection();
  if (!accountEntryEnabled()) notFound();

  const { step } = await params;
  const recover = step?.length === 1 && step[0] === 'recover';
  if (step?.length && !recover) notFound();
  const query = await searchParams;
  const entry = entryContext(query.entry);
  const runId = whatIfRunReference(entry, query.runId);
  const ticket = mcpTicketReference(entry, query.ticket);
  const comparison = runId ? privatePath('what-if') + '?runId=' + runId
    : ticket ? privatePath('mcp-authorize') + '?ticket=' + encodeURIComponent(ticket) : undefined;
  if ((await auth()).userId) redirect(comparison ?? accountPath(entry));
  const [googleOrigin, appleOrigin] = recover ? [] : await Promise.all([socialEntryOrigin('google'), socialEntryOrigin('apple')]);

  return (
    <EntryIdentity>
      <EntryShell artwork flow={recover ? 'recover' : 'sign-in'}>
        <DriverAccess key={recover ? 'recover' : 'sign-in'} entry={entry} recover={recover} comparison={comparison} registrationOpen={signupOpen()}
          supportContact={publishedSupportContact()} googleOrigin={googleOrigin} googleReturn={socialResult(query.google)}
          appleOrigin={appleOrigin} appleReturn={socialResult(query.apple)} />
      </EntryShell>
    </EntryIdentity>
  );
}
