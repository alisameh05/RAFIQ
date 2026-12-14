'use client';

import { MagneticButton, ShimmerButton } from '../pen';

export function EntryActions({ open, ending = false }: { open: boolean; ending?: boolean }) {
  return (
    <div className="landing-entry">
      {!open && <p className="landing-pending">Public signup is pending release.</p>}
      <div className="landing-actions">
        {open && (
          <ShimmerButton href="/sign-up" prefetch={false} className="landing-cta-primary">
            {ending ? 'Join RAFIQ' : 'Create account'} <span aria-hidden="true">→</span>
          </ShimmerButton>
        )}
        <MagneticButton href="/sign-in" prefetch={false} className="landing-cta-secondary">
          Sign in
        </MagneticButton>
      </div>
    </div>
  );
}
