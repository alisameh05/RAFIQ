import { auth } from '@clerk/nextjs/server';
import { notFound, redirect } from 'next/navigation';
import { accountApiOrigin, accountEntryEnabled, localLiveRuntime, profileIdentityEnabled, publishedSupportContact, socialEntryOrigin } from '../account-entry/config';
import type { AppleLinkResult } from '../account-entry/apple-link-return';
import { signInPath, type EntryContext, type PrivateDestination } from '../account-entry/return';
import { EntryIdentity, EntryShell } from '../account-entry/shell';
import { AccountGate } from './account-gate';

export async function AccountEntry({ entry, destination, linkId, appleLinkResult, fromReadiness, whatIfSourceId, whatIfRunId, benchmarkReleaseId, chatProvider }: {
  entry: EntryContext;
  destination?: PrivateDestination;
  linkId?: string;
  appleLinkResult?: AppleLinkResult;
  fromReadiness?: boolean;
  whatIfSourceId?: string;
  whatIfRunId?: string;
  benchmarkReleaseId?: string;
  chatProvider?: string;
}) {
  if (!accountEntryEnabled()) notFound();
  if (!(await auth()).userId) redirect(signInPath(entry, false, whatIfRunId));
  const appleOrigin = destination === 'profile' ? await socialEntryOrigin('apple') : undefined;
  return <EntryIdentity redirectOrigin={appleOrigin}><EntryShell><AccountGate apiOrigin={accountApiOrigin()} entry={entry}
    destination={destination} linkId={linkId} identityManagementEnabled={profileIdentityEnabled()}
    appleOrigin={appleOrigin} appleLinkResult={appleLinkResult} fromReadiness={fromReadiness}
    whatIfSourceId={whatIfSourceId} whatIfRunId={whatIfRunId} benchmarkReleaseId={benchmarkReleaseId}
    chatProvider={chatProvider}
    defaultSupportContact={publishedSupportContact()}
    monitoringFixture={process.env.RAFIQ_MONITORING_FIXTURE === '1'}
    liveRuntime={localLiveRuntime()} /></EntryShell></EntryIdentity>;
}
