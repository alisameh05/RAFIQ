import Link from 'next/link';
import type { ReactNode, Ref } from 'react';
import { privatePath, privateTitles } from '../account-entry/return';
import { AnimatedTabs, BlurText, RafiqLogo, ShimmerButton } from '../pen';
import './settings.css';
import './driver-workspace.css';

type WorkspaceSection = 'sessions' | 'clips' | 'analysis' | 'overview' | 'reports' | 'report';
type Section = 'profile' | 'monitoring' | 'emergency-contacts' | 'privacy' | 'connections' | 'chat-connection' | 'chat' | 'mcp-authorize' | WorkspaceSection;
type AnalysisDestination = 'analysis' | 'what-if' | 'studio' | 'benchmark';

export function AnalysisNavigation({ current }: { current: AnalysisDestination }) {
  return <nav className="analysis-navigation" aria-label="Analysis">
    <AnimatedTabs label="Analysis" links={(['what-if', 'studio', 'benchmark'] as const).map(destination => ({
      label: privateTitles[destination],
      href: privatePath(destination),
      current: current === destination ? 'page' : undefined,
    }))} />
  </nav>;
}

export function DriverNavigation({ current, showStart = true }: {
  current: 'dashboard' | WorkspaceSection | 'settings' | 'readiness';
  showStart?: boolean;
}) {
  const active = current === 'overview' ? 'dashboard' : current === 'report' ? 'reports' : current;
  return <nav className="driver-navigation rafiq-theme" aria-label="Driver workspace">
    <Link href="/" prefetch={false} aria-label="RAFIQ home"><RafiqLogo /></Link>
    {current === 'readiness' ? <>
      <span>Driver workspace &nbsp; / &nbsp; Session setup</span>
      <span>Private workspace</span>
    </> : <>
      <AnimatedTabs label="Driver workspace" links={
        (['dashboard', 'sessions', 'clips', 'analysis', 'reports', 'settings'] as const).map(key => ({
          label: key === 'settings' ? 'Settings' : privateTitles[key],
          href: privatePath(key === 'settings' ? 'profile' : key),
          current: key !== active ? undefined
            : current === 'overview' || current === 'analysis' || current === 'settings' ? 'true' : 'page',
        }))
      } />
      {current === 'analysis' && showStart && <ShimmerButton className="nav-start-session" href={privatePath('readiness')} prefetch={false}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
          <path d="M8 3v10M3 8h10" />
        </svg>Start session
      </ShimmerButton>}
    </>}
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

export function SettingsLayout({ current, heading, children, title = privateTitles[current], beforeHeading, accountEmail, showStart = true }: {
  current: Section;
  heading: Ref<HTMLHeadingElement>;
  children: ReactNode;
  title?: string;
  beforeHeading?: ReactNode;
  accountEmail?: string;
  showStart?: boolean;
}) {
  const workspace = current === 'sessions' || current === 'clips' || current === 'analysis' || current === 'overview'
    || current === 'reports' || current === 'report' || current === 'mcp-authorize';
  const selectorLabel = privateTitles[current === 'chat-connection' || current === 'chat' ? 'connections' : current];
  const compact = current === 'mcp-authorize';
  return <>
    {compact ? <CompactIdentityHeader accountEmail={accountEmail} /> : <>
      <a className="driver-skip" href="#driver-content">Skip to content</a>
      <DriverNavigation current={workspace ? current : 'settings'} showStart={showStart} />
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
        <h1 id="driver-content" ref={heading} tabIndex={-1}>
          {current === 'analysis' ? <BlurText>{title}</BlurText> : title}
        </h1>
        {children}
      </div>
    </div>
  </>;
}
