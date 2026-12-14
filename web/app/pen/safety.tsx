'use client';

import { MotionConfig, useReducedMotion } from 'motion/react';
import { createContext, useContext, useSyncExternalStore } from 'react';

const SafetyContext = createContext(false);
const preference = '(prefers-reduced-motion: reduce)';

function subscribe(update: () => void) {
  if (!window.matchMedia) return () => {};
  const query = window.matchMedia(preference);
  query.addEventListener('change', update);
  return () => query.removeEventListener('change', update);
}

export function useCalmMotion() {
  const safety = useContext(SafetyContext);
  const reduced = useReducedMotion();
  // Keep server output static and handle preference changes during a session.
  const calm = useSyncExternalStore(
    subscribe,
    () => window.matchMedia?.(preference).matches ?? reduced ?? true,
    () => true,
  );
  return safety || calm;
}

export function SafetyMotionGuard({ children, ...props }: React.ComponentProps<'div'>) {
  return (
    <MotionConfig reducedMotion="always">
      <SafetyContext.Provider value={true}>
        <div {...props} data-safety-calm="true">{children}</div>
      </SafetyContext.Provider>
    </MotionConfig>
  );
}
