'use client';

import { motion, useSpring, useTransform } from 'motion/react';
import { Children, useEffect, type ComponentProps, type ReactNode } from 'react';
import { useCalmMotion } from './safety';
import styles from './pen.module.css';

type Content = { children: ReactNode };
type Action = ComponentProps<'button'>;

export function BlurText({ children }: { children: string }) {
  const calm = useCalmMotion();
  if (calm) return <span>{children}</span>;
  return <span>{children.split(/(\s+)/).map((word, i) => i % 2 ? word : (
    <motion.span className={styles.word} key={i} initial={{ opacity: 0, filter: 'blur(6px)', y: 4 }}
      animate={{ opacity: 1, filter: 'blur(0px)', y: 0 }} transition={{ duration: .32, delay: i * .025 }}>
      {word}
    </motion.span>
  ))}</span>;
}

export { BlurText as SplitReveal };

export function ShimmerButton({ className = '', ...props }: Action) {
  const calm = useCalmMotion();
  return <button type="button" {...props}
    className={`${styles.action} ${calm ? '' : styles.shimmer} ${className}`} />;
}

export function MagneticButton({ className = '', children, onPointerMove, onPointerLeave, ...props }: Action) {
  const calm = useCalmMotion();
  const x = useSpring(0);
  const y = useSpring(0);
  return (
    <button type="button" {...props} className={`${styles.action} ${className}`}
      onPointerMove={event => {
        onPointerMove?.(event);
        if (calm || event.pointerType !== 'mouse') return;
        const box = event.currentTarget.getBoundingClientRect();
        x.set((event.clientX - box.left - box.width / 2) * .1);
        y.set((event.clientY - box.top - box.height / 2) * .1);
      }}
      onPointerLeave={event => {
        onPointerLeave?.(event);
        x.set(0);
        y.set(0);
      }}>
      {calm ? children : <motion.span className={styles.word} style={{ x, y }}>{children}</motion.span>}
    </button>
  );
}

export function SpotlightCard({ children }: Content) {
  const calm = useCalmMotion();
  return <div className={styles.card} data-spotlight={!calm} onPointerMove={event => {
    if (calm) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty('--spot-x', event.clientX - rect.left + 'px');
    event.currentTarget.style.setProperty('--spot-y', event.clientY - rect.top + 'px');
  }}>{children}</div>;
}

export function BorderBeamCard({ children }: Content) {
  const calm = useCalmMotion();
  return <div className={styles.card}>
    {!calm && <span aria-hidden className={styles.beam} />}
    {children}
  </div>;
}

export function NumberTicker({ value, decimals = 0 }: { value: number; decimals?: number }) {
  const calm = useCalmMotion();
  const number = useSpring(0, { stiffness: 115, damping: 24 });
  const display = useTransform(number, n => n.toFixed(decimals));
  useEffect(() => {
    if (calm) number.jump(value);
    else number.set(value);
  }, [calm, number, value]);
  return <span className={styles.number}>
    {calm ? value.toFixed(decimals) : <>
      <span className={styles.srOnly}>{value.toFixed(decimals)}</span>
      <motion.span aria-hidden>{display}</motion.span>
    </>}
  </span>;
}

export function StaggerRow({ children, index = 0 }: Content & { index?: number }) {
  const calm = useCalmMotion();
  return <motion.li key={String(calm)} initial={calm ? false : { opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }}
    transition={{ duration: calm ? 0 : .2, delay: calm ? 0 : Math.min(index, 8) * .04 }}>
    {children}
  </motion.li>;
}

export function StaggerList({ children }: Content) {
  return <ul className={styles.list}>{Children.map(children, (child, index) => (
    <StaggerRow index={index}>{child}</StaggerRow>
  ))}</ul>;
}

export function RouteTransition({ children, routeKey }: Content & { routeKey: string }) {
  const calm = useCalmMotion();
  return <motion.div key={routeKey} initial={calm ? false : { opacity: .75, y: 4 }}
    animate={{ opacity: 1, y: 0 }} transition={{ duration: calm ? 0 : .18 }}>
    {children}
  </motion.div>;
}
