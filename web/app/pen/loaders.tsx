'use client';

import { useEffect, useRef } from 'react';
import type { AnimationItem } from 'lottie-web';
import { useCalmMotion } from './safety';
import styles from './brand.module.css';

type LoaderProps = { active?: boolean; label?: string };

export function FaceScannerLoader({ active = true, label = 'Loading' }: LoaderProps) {
  const container = useRef<HTMLSpanElement>(null);
  const calm = useCalmMotion();

  useEffect(() => {
    const target = container.current;
    if (!target || !active || calm) return;
    const controller = new AbortController();
    let animation: AnimationItem | undefined;

    async function start(element: HTMLSpanElement) {
      const [{ default: lottie }, response] = await Promise.all([
        import('lottie-web/build/player/lottie_light'),
        fetch('/pen/scanner.json', { signal: controller.signal }),
      ]);
      if (!response.ok) return;
      const animationData = await response.json();
      if (controller.signal.aborted) return;
      animation = lottie.loadAnimation({
        container: element, renderer: 'svg', loop: true, autoplay: true, animationData,
      });
    }

    // Keep the status and still if the player or data fails to load.
    void start(target).catch(() => animation?.destroy());
    return () => {
      controller.abort();
      animation?.destroy();
    };
  }, [active, calm]);

  return active ? <span role="status" aria-label={label} ref={container} className={styles.scanner} /> : null;
}

/** decorative: beside visible text that already owns the live status, so the arc is not announced twice. */
export function CompactArcLoader({ active = true, label = 'Loading', decorative = false }: LoaderProps & { decorative?: boolean }) {
  const calm = useCalmMotion();
  const semantics = decorative ? { 'aria-hidden': true } : { role: 'status', 'aria-label': label };
  return active ? (
    <svg className={styles.arc} {...semantics} width="24" height="24" viewBox="0 0 24 24">
      <circle className={calm ? undefined : styles.spin} cx="12" cy="12" r="8" fill="none"
        stroke="var(--rafiq-cyan)" strokeWidth="2.5" strokeLinecap="round" strokeDasharray="31 51" />
    </svg>
  ) : null;
}
