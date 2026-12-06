import { connection } from 'next/server';
import FixtureHome from './fixture-home';
import { accountEntryEnabled, signupOpen } from './account-entry/config';
import { Landing } from './landing/landing';
import { landingFilmAssets } from './landing/film-config';

export default async function Home({ searchParams }: { searchParams: Promise<{ signup?: string | string[] }> }) {
  await connection();
  if (!accountEntryEnabled()) return <FixtureHome mcpConnections={process.env.RAFIQ_LOCAL_MCP === 'true'} />;

  const open = signupOpen() && (await searchParams).signup !== 'pending';
  return <Landing signupOpen={open} film={landingFilmAssets()} />;
}
