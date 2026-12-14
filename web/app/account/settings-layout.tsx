import Link from 'next/link';
import type { ReactNode, Ref } from 'react';
import { privatePath, privateTitles } from '../account-entry/return';
import { AnimatedTabs, PenIcon, RafiqLogo, type PenIconName } from '../pen';
import './settings.css';
import './driver-workspace.css';
import './connections.css';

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

export function DriverNavigation({ current }: { current: 'dashboard' | WorkspaceSection | 'settings' | 'readiness' }) {
  const active = current === 'overview' ? 'dashboard' : current === 'report' ? 'reports' : current;
  return <nav className="driver-navigation rafiq-theme" aria-label="Driver workspace">
    <Link href="/" prefetch={false} aria-label="RAFIQ home"><RafiqLogo /></Link>
    {current === 'readiness' ? <>
      <span>Driver workspace &nbsp; / &nbsp; Session setup</span>
      <span>Private workspace</span>
    </> : <AnimatedTabs label="Driver workspace" links={
      (['dashboard', 'sessions', 'clips', 'analysis', 'reports', 'settings'] as const).map(key => ({
        label: key === 'settings' ? 'Settings' : privateTitles[key],
        href: privatePath(key === 'settings' ? 'profile' : key),
        current: key !== active ? undefined
          : current === 'overview' || current === 'analysis' || current === 'settings' ? 'true' : 'page',
      }))
    } />}
  </nav>;
}

const settingsLinks: [Exclude<Section, WorkspaceSection | 'chat-connection' | 'chat' | 'mcp-authorize'>, string, PenIconName][] = [
  ['profile', 'Profile', 'user'],
  ['monitoring', 'Monitoring', 'activity'],
  ['emergency-contacts', 'Emergency contacts', 'contact'],
  ['privacy', 'Privacy', 'shield'],
  ['connections', 'Connections', 'link'],
];

function SettingsLinks({ current }: { current: Exclude<Section, WorkspaceSection> }) {
  const active = current === 'chat-connection' || current === 'chat' ? 'connections' : current;
  return <nav aria-label="Settings">
    {settingsLinks.map(([key, label, icon]) => <Link key={key} href={privatePath(key)} prefetch={false}
      aria-current={active === key ? 'page' : undefined}><PenIcon name={icon} size={18} />{label}</Link>)}
  </nav>;
}

// D24 opens from an external client, so it carries only the compact identity header (E6xoN) from sign-in.
function CompactIdentityHeader({ accountEmail }: { accountEmail?: string }) {
  return <header className="driver-identity rafiq-theme" aria-label="Signed-in account">
    <span className="driver-identity-brand"><span aria-hidden="true"><RafiqLogo variant="static" /></span><span className="sr-only">RAFIQ</span></span>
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
  const penShell = current === 'connections' || current === 'chat-connection' || current === 'chat';
  return <>
    {compact ? <CompactIdentityHeader accountEmail={accountEmail} /> : <>
      <a className="driver-skip" href="#driver-content">Skip to content</a>
      <DriverNavigation current={workspace ? current : 'settings'} />
    </>}
    <div className={current === 'overview' ? 'driver-layout driver-layout-overview'
      : current === 'analysis' ? 'driver-layout driver-layout-analysis'
        : penShell || compact
          ? 'driver-layout driver-layout-connections rafiq-theme' : 'driver-layout'}>
      {!workspace && <>
        <div className="settings-navigation">
          {penShell && <p className="settings-navigation-title">Settings</p>}
          <SettingsLinks current={current} />
        </div>
        <details className="settings-selector">
          <summary>{penShell ? <>
            <PenIcon name="settings" size={18} /><span>Settings</span>
            <span className="sr-only"> · </span><span>{selectorLabel}</span>
            <span className="settings-selector-chevron"><PenIcon name="chevron-right" /></span>
          </> : <>Settings · {selectorLabel}</>}</summary>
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
