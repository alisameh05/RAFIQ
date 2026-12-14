'use client';

import Link from 'next/link';
import type { ReactNode, Ref } from 'react';
import { canAccessAdminSection, type AdminEntry, type AdminSection } from './admin-contract';
import { RafiqLogo } from '../pen';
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
  current: AdminSection;
  headingRef: Ref<HTMLHeadingElement>;
  title: string;
  beforeTitle?: ReactNode;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const candidates: Array<{ section: AdminSection; label: string; href: string }> = [
    { section: 'health', label: 'Service Health', href: '/admin/health' },
    { section: 'adoption', label: 'Adoption', href: '/admin/adoption' },
    { section: 'support', label: 'Account Support', href: '/admin/support' },
    { section: 'staff', label: 'Staff Access', href: '/admin/staff' },
    { section: 'audit', label: 'Audit', href: '/admin/audit' },
  ];
  const navItems = candidates.filter((item) => canAccessAdminSection(entry, item.section));

  return (
    <div className="admin-root">
      <a className="admin-skip" href="#admin-content">
        Skip to content
      </a>
      <header className="admin-header">
        <Link className="admin-wordmark" href="/admin" prefetch={false} aria-label="RAFIQ Administration">
          RAFIQ
        </Link>
        <nav className="admin-nav" aria-label="Administration">
          {navItems.map((item) => (
            <Link
              key={item.section}
              href={item.href}
              prefetch={false}
              aria-current={current === item.section ? 'page' : undefined}
            >
              {item.label}
            </Link>
          ))}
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
