import Link from 'next/link';
import type { ReactNode, Ref } from 'react';
import { privatePath, privateTitles } from '../account-entry/return';
import './settings.css';

type WorkspaceSection = 'sessions' | 'clips' | 'analysis' | 'overview' | 'reports' | 'report';
type Section = 'profile' | 'monitoring' | 'emergency-contacts' | 'privacy' | 'connections' | 'chat-connection' | 'chat' | 'mcp-authorize' | WorkspaceSection;
type AnalysisDestination = 'analysis' | 'what-if' | 'studio' | 'benchmark';

export function AnalysisNavigation({ current }: { current: AnalysisDestination }) {
  return <nav className="analysis-navigation" aria-label="Analysis">
    {(['what-if', 'studio', 'benchmark'] as const).map(destination =>
      <Link key={destination} href={privatePath(destination)} prefetch={false}
        aria-current={current === destination ? 'page' : undefined}>{privateTitles[destination]}</Link>)}
  </nav>;
}

export function DriverNavigation({ current }: { current: 'dashboard' | WorkspaceSection | 'settings' }) {
  return <nav className="driver-navigation" aria-label="Driver workspace">
    <Link href={privatePath('dashboard')} prefetch={false}
      aria-current={current === 'dashboard' ? 'page' : current === 'overview' ? 'true' : undefined}>Dashboard</Link>
    <Link href={privatePath('sessions')} prefetch={false}
      aria-current={current === 'sessions' ? 'page' : undefined}>Sessions</Link>
    <Link href={privatePath('clips')} prefetch={false}
      aria-current={current === 'clips' ? 'page' : undefined}>Clips</Link>
    <Link href={privatePath('analysis')} prefetch={false}
      aria-current={current === 'analysis' ? 'true' : undefined}>Analysis</Link>
    <Link href={privatePath('reports')} prefetch={false}
      aria-current={current === 'reports' || current === 'report' ? 'page' : undefined}>Reports</Link>
    <Link href={privatePath('profile')} prefetch={false}
      aria-current={current === 'settings' ? 'true' : undefined}>Settings</Link>
  </nav>;
}

function SettingsLinks({ current }: { current: Exclude<Section, WorkspaceSection> }) {
  return <nav aria-label="Settings">
    <Link href={privatePath('profile')} prefetch={false}
      aria-current={current === 'profile' ? 'page' : undefined}>Profile</Link>
    <Link href={privatePath('monitoring')} prefetch={false}
      aria-current={current === 'monitoring' ? 'page' : undefined}>Monitoring</Link>
    <Link href={privatePath('emergency-contacts')} prefetch={false}
      aria-current={current === 'emergency-contacts' ? 'page' : undefined}>Emergency contacts</Link>
    <Link href={privatePath('privacy')} prefetch={false}
      aria-current={current === 'privacy' ? 'page' : undefined}>Privacy</Link>
    <Link href={privatePath('connections')} prefetch={false}
      aria-current={current === 'connections' || current === 'chat-connection' || current === 'chat' ? 'page' : undefined}>Connections</Link>
  </nav>;
}

// D24 opens from an external client, so it carries only the compact identity header from sign-in.
function CompactIdentityHeader({ accountEmail }: { accountEmail?: string }) {
  return <header className="driver-identity" aria-label="Signed-in account">
    <span className="driver-identity-brand">RAFIQ</span>
    {accountEmail && <span className="driver-identity-email">{accountEmail}</span>}
  </header>;
}

export function SettingsLayout({ current, heading, children, title = privateTitles[current], beforeHeading, accountEmail }: {
  current: Section;
  heading: Ref<HTMLHeadingElement>;
  children: ReactNode;
  title?: string;
  beforeHeading?: ReactNode;
  accountEmail?: string;
}) {
  const workspace = current === 'sessions' || current === 'clips' || current === 'analysis' || current === 'overview'
    || current === 'reports' || current === 'report' || current === 'mcp-authorize';
  const selectorLabel = privateTitles[current === 'chat-connection' || current === 'chat' ? 'connections' : current];
  const compact = current === 'mcp-authorize';
  return <>
    {compact ? <CompactIdentityHeader accountEmail={accountEmail} /> : <>
      <a className="driver-skip" href="#driver-content">Skip to content</a>
      <DriverNavigation current={workspace ? current : 'settings'} />
    </>}
    <div className={current === 'overview' ? 'driver-layout driver-layout-overview'
      : current === 'analysis' ? 'driver-layout driver-layout-analysis' : 'driver-layout'}>
      {!workspace && <>
        <div className="settings-navigation"><SettingsLinks current={current} /></div>
        <details className="settings-selector">
          <summary>Settings · {selectorLabel}</summary>
          <SettingsLinks current={current} />
        </details>
      </>}
      <div className="settings-content">
        {beforeHeading}
        <h1 id="driver-content" ref={heading} tabIndex={-1}>{title}</h1>
        {children}
      </div>
    </div>
  </>;
}
