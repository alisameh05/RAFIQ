import { ClerkProvider } from '@clerk/nextjs';
import type { ReactNode } from 'react';
import './admin.css';

export function AdminIdentity({ children }: { children: ReactNode }) {
  return (
    <ClerkProvider signInUrl="/admin" signInFallbackRedirectUrl="/admin">
      {children}
    </ClerkProvider>
  );
}
