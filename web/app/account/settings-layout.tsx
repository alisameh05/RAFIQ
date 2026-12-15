import Link from 'next/link';
import type { ReactNode, Ref } from 'react';
import { privatePath, privateTitles } from '../account-entry/return';
import { AnimatedTabs, BlurText, RafiqLogo, ShimmerButton } from '../pen';
import {
  ActivityIcon, ChevronDownIcon, ContactRoundIcon, Link2Icon, Settings2Icon, ShieldIcon, UserRoundIcon,
} from './pen-settings-icons';
import './settings.css';
import './session-review.css';
import './driver-workspace.css';
import './pen-settings.css';
import './connections.css';

type WorkspaceSection = 'sessions' | 'clips' | 'analysis' | 'overview' | 'reports' | 'report';
type Section = 'profile' | 'monitoring' | 'emergency-contacts' | 'privacy' | 'connections' | 'chat-connection' | 'chat' | 'mcp-authorize' | WorkspaceSection;
type SettingsSection = Exclude<Section, WorkspaceSection | 'mcp-authorize'>;
type AnalysisDestination = 'analysis' | 'what-if' | 'studio' | 'benchmark';

const penSettingsSections = new Set<Section>(['profile', 'monitoring', 'emergency-contacts', 'privacy']);

function settingsItems(current: SettingsSection) {
  return [
    {
      label: 'Profile',
      href: privatePath('profile'),
      current: current === 'profile' ? 'page' as const : undefined,
      icon: <UserRoundIcon className="pen-settings-nav-icon" />,
    },
    {
      label: 'Monitoring',
      href: privatePath('monitoring'),
      current: current === 'monitoring' ? 'page' as const : undefined,
      icon: <ActivityIcon className="pen-settings-nav-icon" />,
    },
    {
      label: 'Emergency contacts',
      href: privatePath('emergency-contacts'),
      current: current === 'emergency-contacts' ? 'page' as const : undefined,
      icon: <ContactRoundIcon className="pen-settings-nav-icon" />,
    },
    {
      label: 'Privacy',
      href: privatePath('privacy'),
      current: current === 'privacy' ? 'page' as const : undefined,
      icon: <ShieldIcon className="pen-settings-nav-icon" />,
    },
    {
      label: 'Connections',
      href: privatePath('connections'),
      current: current === 'connections' || current === 'chat-connection' || current === 'chat' ? 'page' as const : undefined,
      icon: <Link2Icon className="pen-settings-nav-icon" />,
    },
  ];
}

export function AnalysisNavigation({ current }: { current: AnalysisDestination }) {
  return <nav className="analysis-navigation" aria-label="Analysis">
    <AnimatedTabs label="Analysis" links={(['what-if', 'studio', 'benchmark'] as const).map(destination => ({
      label: privateTitles[destination],
      href: privatePath(destination),
      current: current === destination ? 'page' : undefined,
    }))} />
  </nav>;
}

export function DriverNavigation({ current, showStart = true, startAction = (current === 'analysis' || current === 'overview') && showStart }: {
  current: 'dashboard' | WorkspaceSection | 'settings' | 'readiness';
  showStart?: boolean;
  /** Shows the navigation-level Start session action. */
  startAction?: boolean;
}) {
  const active = current === 'overview' ? 'dashboard' : current === 'report' ? 'reports' : current;
  const destinations = (['dashboard', 'sessions', 'clips', 'analysis', 'reports', 'settings'] as const).map(key => ({
    label: key === 'settings' ? 'Settings' : privateTitles[key],
    href: privatePath(key === 'settings' ? 'profile' : key),
    current: key !== active ? undefined
      : current === 'overview' || current === 'analysis' || current === 'settings' ? 'true' as const : 'page' as const,
  }));
  const start = startAction && <ShimmerButton className="nav-start-session" href={privatePath('readiness')} prefetch={false}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
      <path d="M8 3v10M3 8h10" />
    </svg>Start session
  </ShimmerButton>;
  const menu = current === 'sessions' || current === 'clips' || current === 'overview';
  return <nav className="driver-navigation rafiq-theme" aria-label="Driver workspace">
    <Link href="/" prefetch={false} aria-label="RAFIQ home"><RafiqLogo /></Link>
    {current === 'readiness' ? <>
      <span>Driver workspace &nbsp; / &nbsp; Session setup</span>
      <span>Private workspace</span>
    </> : <>
      <AnimatedTabs label="Driver workspace" links={destinations} />
      {/* A separate label keeps the hidden copy from taking over the sliding pill. */}
      {menu && <details className="review-menu">
        <summary>Menu</summary><AnimatedTabs label="Driver workspace menu" links={destinations} />{start}
      </details>}
      {start}
    </>}
  </nav>;
}

function SettingsSidebar({ current }: { current: SettingsSection }) {
  return <div className="settings-navigation">
    <span className="pen-settings-rail-title" aria-hidden="true">Settings</span>
    <nav aria-label="Settings">
      <AnimatedTabs label="Settings destinations" className="pen-settings-tabs" links={settingsItems(current)} />
    </nav>
  </div>;
}

function SettingsMobileSelector({ current, label }: { current: SettingsSection; label: string }) {
  return <details className="settings-selector">
    <summary className="pen-settings-selector-summary">
      <Settings2Icon className="pen-settings-nav-icon" />
      <span className="pen-settings-selector-label">Settings</span>
      <span className="pen-settings-selector-current">{label}</span>
      <ChevronDownIcon className="pen-settings-selector-chevron" />
    </summary>
    <div className="pen-settings-selector-panel">
      <nav aria-label="Settings">
        {settingsItems(current).map(item => (
          <Link key={item.href} href={item.href} prefetch={false} aria-current={item.current}>
            {item.icon}
            <span>{item.label}</span>
          </Link>
        ))}
      </nav>
    </div>
  </details>;
}

// D24 opens from an external client, so it carries only the compact identity header (E6xoN) from sign-in.
function CompactIdentityHeader() {
  return <header className="driver-identity rafiq-theme" aria-label="Signed-in account">
    <span className="driver-identity-brand"><span aria-hidden="true"><RafiqLogo variant="static" /></span><span className="sr-only">RAFIQ</span></span>
  </header>;
}

export function SettingsLayout({ current, navigation, heading, children, title = privateTitles[current], beforeHeading, showStart = true }: {
  current: Section;
  /** D11 opened from an incident keeps Sessions selected. */
  navigation?: 'sessions';
  heading: Ref<HTMLHeadingElement>;
  children: ReactNode;
  title?: string;
  beforeHeading?: ReactNode;
  showStart?: boolean;
}) {
  const workspace = current === 'sessions' || current === 'clips' || current === 'analysis' || current === 'overview'
    || current === 'reports' || current === 'report' || current === 'mcp-authorize';
  const selectorLabel = current === 'monitoring' ? 'Monitoring'
    : privateTitles[current === 'chat-connection' || current === 'chat' ? 'connections' : current];
  const compact = current === 'mcp-authorize';
  const connectionsSection = current === 'connections' || current === 'chat-connection' || current === 'chat';
  const penSettings = penSettingsSections.has(current);
  const layoutClass = current === 'sessions' ? 'driver-layout session-review rafiq-theme'
    : current === 'overview' ? 'driver-layout driver-layout-overview rafiq-theme'
    : current === 'clips' ? 'driver-layout driver-layout-clips rafiq-theme'
    : current === 'analysis' ? 'driver-layout driver-layout-analysis'
      : !workspace ? `driver-layout pen-settings-layout${penSettings ? ' pen-settings-page rafiq-theme' : ''}`
        : 'driver-layout';
  // D23–D26 content styles are scoped to this class; D24 keeps the compact shell without the settings rail.
  const connectionsClass = connectionsSection || compact ? ' driver-layout-connections rafiq-theme' : '';
  return <>
    {compact ? <CompactIdentityHeader /> : <>
      <a className="driver-skip" href="#driver-content">Skip to content</a>
      <DriverNavigation current={workspace ? navigation ?? current : 'settings'} showStart={showStart} />
    </>}
    <div className={`${layoutClass}${connectionsClass}`} data-pen-section={!workspace ? current : undefined}>
      {!workspace && <>
        <SettingsSidebar current={current} />
        <SettingsMobileSelector current={current} label={selectorLabel} />
      </>}
      <div className="settings-content">
        {beforeHeading}
        <h1 id="driver-content" ref={heading} tabIndex={-1}>
          {penSettings || current === 'analysis' || current === 'overview' || current === 'clips' ? <BlurText>{title}</BlurText> : title}
        </h1>
        {(current === 'sessions' || current === 'clips') && showStart && <ShimmerButton className="review-start" href={privatePath('readiness')} prefetch={false}>
          <span aria-hidden="true">＋</span> Start session
        </ShimmerButton>}
        {children}
      </div>
    </div>
  </>;
}
