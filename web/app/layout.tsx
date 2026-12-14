import { ClerkProvider } from '@clerk/nextjs';
import localFont from 'next/font/local';
import type { ReactNode } from 'react';
import './styles.css';
import './pen/tokens.css';
import { accountEntryEnabled } from './account-entry/config';

const spaceGrotesk = localFont({
  src: [
    { path: './pen/fonts/space-grotesk-latin-400-normal.woff2', weight: '400' },
    { path: './pen/fonts/space-grotesk-latin-500-normal.woff2', weight: '500' },
    { path: './pen/fonts/space-grotesk-latin-600-normal.woff2', weight: '600' },
    { path: './pen/fonts/space-grotesk-latin-700-normal.woff2', weight: '700' },
  ],
  variable: '--rafiq-space-grotesk',
  display: 'swap',
});

export const metadata = { title: 'RAFIQ', icons: { icon: '/landing/rafiq-favicon.svg' } };

export default function RootLayout({ children }: { children: ReactNode }) {
  const hosted = process.env.NEXT_PUBLIC_RAFIQ_HOSTED_VALIDATION === 'true';
  const content = hosted && !accountEntryEnabled() ? <ClerkProvider>{children}</ClerkProvider> : children;
  return <html lang="en" className={spaceGrotesk.variable}><body>{content}</body></html>;
}
