'use client';

import { useId } from 'react';
import { useCalmMotion } from './safety';
import styles from './brand.module.css';

// Stroke guides and final outlines from brand/rafiq-prototype.html, in writing order.
const letters = [
  ['M7 58V5H46Q62 5 57 19Q53 29 33 29H22L61 56',
    'M0 0H45Q64 0 64 17Q64 30 51 34L67 52H47L30 34H15V52H0ZM15 12V23H43Q49 23 49 17Q49 12 43 12Z'],
  ['M74 58L103 2L135 58M89 34H124',
    'M69 52L94 0H115L141 52H124L119 41H91L86 52ZM97 29H114L105 10Z'],
  ['M155 58V6H211M153 29H204', 'M148 0H207V13H164V23H200V36H164V52H148Z'],
  ['M224 -6V59', 'M216 0H232V52H216Z'],
  ['M290 45Q244 60 249 24Q250 5 273 5Q306 3 301 30Q298 47 281 46M272 27L311 58',
    'M274 -1Q308 -1 308 26Q308 36 302 43L313 54H295L291 50Q284 53 274 53Q241 53 241 26Q241 -1 274 -1ZM274 12Q257 12 257 26Q257 40 274 40H280L270 30H288L291 33Q292 30 292 26Q292 12 274 12Z'],
];

export function RafiqLogo({ variant = 'animated' }: { variant?: 'animated' | 'static' | 'wheel' }) {
  const prefix = useId();
  const calm = useCalmMotion();
  const animate = variant === 'animated' && !calm;
  const wheelOnly = variant === 'wheel';

  return (
    <svg viewBox={wheelOnly ? '-48 -48 96 96' : '0 0 472 132'} role="img" aria-label="RAFIQ"
      className={styles.logo} width={wheelOnly ? 48 : 236} fill="currentColor">
      {animate && <defs>
        {letters.map(([guide], i) => (
          <mask key={guide} id={prefix + i} maskUnits="userSpaceOnUse" x="-10" y="-12" width="340" height="80">
            <path className={styles.pen} style={{ animationDelay: i * 170 + 'ms' }} pathLength="1"
              d={guide} fill="none" stroke="white" strokeWidth="26" strokeLinecap="round" strokeLinejoin="round" />
          </mask>
        ))}
      </defs>}
      <g transform={wheelOnly ? undefined : 'translate(399 66)'}>
        <g className={animate ? styles.badge : undefined}>
          <g className={animate ? styles.wheel : undefined}>
            <circle r="42" fill="none" stroke="currentColor" strokeWidth="8" />
            <path d="M-39 -10 Q-24 -9 -11 -4 Q0 -10 11 -4 Q24 -9 39 -10 L40 -2 Q21 0 12 7 L7 17 L4 39 H-4 L-7 17 L-12 7 Q-21 0 -40 -2Z" />
          </g>
          {animate && <g className={styles.bot}>
            <circle r="42" fill="none" stroke="currentColor" strokeWidth="8" />
            <g stroke="currentColor" strokeWidth="4.5" fill="none">
              <path d="M0 -17v-8" />
              <rect x="-23" y="-16" width="46" height="33" rx="10" />
            </g>
            <circle cy="-26" r="3.4" />
            <g fill="var(--rafiq-cyan)">
              <rect x="-13" y="-5" width="7" height="10" rx="3" />
              <rect x="6" y="-5" width="7" height="10" rx="3" />
            </g>
          </g>}
        </g>
      </g>
      {!wheelOnly && <g transform="translate(24 40)" fillRule="evenodd">
        {letters.map(([, outline], i) => (
          <path key={outline} className={animate ? styles.letter : undefined}
            mask={animate ? `url(#${prefix}${i})` : undefined} d={outline} />
        ))}
      </g>}
    </svg>
  );
}
