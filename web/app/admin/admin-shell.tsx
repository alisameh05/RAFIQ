'use client';

import Link from 'next/link';
import { useState, type ReactNode, type Ref } from 'react';
import { canAccessAdminSection, type AdminEntry, type AdminSection } from './admin-contract';
import { AnimatedTabs, RafiqLogo } from '../pen';
import './admin.css';
import './admin-auth.css';

export function AdminPreAuthShell({ children }: { children: ReactNode }) {
  return (
    <div className="rafiq-theme admin-auth">
      <a className="admin-skip" href="#admin-content">Skip to content</a>
      <header>
        <Link href="/" aria-label="RAFIQ public home"><RafiqLogo variant="static" /></Link>
      </header>
      <main className="admin-preauth-main" id="admin-content" tabIndex={-1}>{children}</main>
    </div>
  );
}

export function AdminWorkspaceShell({
  entry,
  current,
  headingRef,
  title,
  beforeTitle,
  onSignOut,
  children,
}: {
  entry: AdminEntry;
  current: AdminSection | 'release-readiness';
  headingRef: Ref<HTMLHeadingElement>;
  title: string;
  beforeTitle?: ReactNode;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const candidates: Array<{ section: AdminSection | 'release-readiness'; label: string; href: string }> = [
    { section: 'health', label: 'Service Health', href: '/admin/health' },
    { section: 'release-readiness', label: 'Release Readiness', href: '/admin/release-readiness' },
    { section: 'adoption', label: 'Adoption', href: '/admin/adoption' },
    { section: 'support', label: 'Account Support', href: '/admin/support' },
    { section: 'staff', label: 'Staff Access', href: '/admin/staff' },
    { section: 'audit', label: 'Audit', href: '/admin/audit' },
  ];
  const navItems = candidates.filter((item) => canAccessAdminSection(entry, item.section));

  return (
    <div className="rafiq-theme admin-root" data-section={current}>
      <a className="admin-skip" href="#admin-content">
        Skip to content
      </a>
      <header className="admin-header">
        <Link className="admin-wordmark" href="/admin" prefetch={false} aria-label="RAFIQ Administration">
          <RafiqLogo variant="static" />
          Admin
        </Link>
        <button className="admin-sections" type="button" aria-controls="admin-navigation"
          aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Close sections' : 'Admin sections'}
        </button>
        <nav className="admin-nav" aria-label="Administration" id="admin-navigation" data-expanded={expanded}>
          <AnimatedTabs label="Administration" className="admin-destinations"
            links={navItems.map(({ section, label, href }) => ({
              href, label,
              accessibleName: section === 'release-readiness' && current === 'health'
                ? 'Release Readiness navigation' : undefined,
              current: current === section ? 'page' : undefined,
            }))}
          />
          <span className="admin-role">{entry.role === 'owner' ? 'Owner' : 'Staff'}</span>
          <button type="button" className="admin-btn admin-btn-secondary" onClick={onSignOut}>
            Sign out
          </button>
        </nav>
      </header>
      <main className="admin-main">
        {beforeTitle}
        <h1 id="admin-content" ref={headingRef} tabIndex={-1}>
          {title}
        </h1>
        {children}
      </main>
    </div>
  );
}
