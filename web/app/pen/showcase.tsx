'use client';

import { motion, useSpring, useTransform } from 'motion/react';
import Link from 'next/link';
import { Children, useEffect, type ComponentProps, type PointerEvent, type ReactNode } from 'react';
import { useCalmMotion } from './safety';
import styles from './pen.module.css';

type Content = { children: ReactNode };
type ButtonAction = ComponentProps<'button'> & { href?: undefined };
type LinkAction = Omit<ComponentProps<'a'>, 'href'> & { href: string; prefetch?: boolean };
type Action = ButtonAction | LinkAction;

export function BlurText({ children }: { children: string }) {
  const calm = useCalmMotion();
  if (calm) return <span>{children}</span>;
  return <span>{children.split(/(\s+)/).map((word, i) => i % 2 ? word : (
    <motion.span className={styles.word} key={i} initial={{ opacity: 0, filter: 'blur(6px)', y: 4 }}
      whileInView={{ opacity: 1, filter: 'blur(0px)', y: 0 }} viewport={{ once: true, amount: 0.2 }}
      transition={{ duration: .32, delay: i * .025 }}>
      {word}
    </motion.span>
  ))}</span>;
}

export { BlurText as SplitReveal };

function renderAction(
  props: Action,
  classes: string,
  content: ReactNode,
  pointer?: { onMove: (event: PointerEvent<HTMLElement>) => void; onLeave: () => void },
) {
  if (typeof props.href === 'string') {
    const { href, prefetch, onPointerMove, onPointerLeave, ...rest } = props;
    const handlers = pointer ? {
      onPointerMove: (event: PointerEvent<HTMLAnchorElement>) => { onPointerMove?.(event); pointer.onMove(event); },
      onPointerLeave: (event: PointerEvent<HTMLAnchorElement>) => { onPointerLeave?.(event); pointer.onLeave(); },
    } : { onPointerMove, onPointerLeave };
    if (href.startsWith('#')) return <a {...rest} {...handlers} href={href} className={classes}>{content}</a>;
    return <Link {...rest} {...handlers} href={href} prefetch={prefetch} className={classes}>{content}</Link>;
  }
  const { onPointerMove, onPointerLeave, ...rest } = props;
  const handlers = pointer ? {
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => { onPointerMove?.(event); pointer.onMove(event); },
    onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => { onPointerLeave?.(event); pointer.onLeave(); },
  } : { onPointerMove, onPointerLeave };
  return <button type="button" {...rest} {...handlers} className={classes}>{content}</button>;
}

export function ShimmerButton(props: Action) {
  const calm = useCalmMotion();
  const classes = `${styles.action} ${calm ? '' : styles.shimmer} ${props.className ?? ''}`.trim();
  return renderAction(props, classes, props.children);
}

export function MagneticButton(props: Action) {
  const calm = useCalmMotion();
  const x = useSpring(0);
  const y = useSpring(0);
  const classes = `${styles.action} ${props.className ?? ''}`.trim();
  const label = calm ? props.children : <motion.span className={styles.word} style={{ x, y }}>{props.children}</motion.span>;
  return renderAction(props, classes, label, {
    onMove: event => {
      if (calm || event.pointerType !== 'mouse') return;
      const box = event.currentTarget.getBoundingClientRect();
      x.set((event.clientX - box.left - box.width / 2) * .1);
      y.set((event.clientY - box.top - box.height / 2) * .1);
    },
    onLeave: () => {
      x.set(0);
      y.set(0);
    },
  });
}

export function SpotlightCard({ children, className = '' }: Content & { className?: string }) {
  const calm = useCalmMotion();
  return <div className={`${styles.card} ${className}`.trim()} data-spotlight={!calm} onPointerMove={event => {
    if (calm) return;
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty('--spot-x', event.clientX - rect.left + 'px');
    event.currentTarget.style.setProperty('--spot-y', event.clientY - rect.top + 'px');
  }}>{children}</div>;
}

export function BorderBeamCard({ children, className = '' }: Content & { className?: string }) {
  const calm = useCalmMotion();
  return <div className={`${styles.card} ${className}`.trim()}>
    {!calm && <span aria-hidden className={styles.beam} />}
    {children}
  </div>;
}

export function NumberTicker({ value, decimals = 0, exact = false }: { value: number; decimals?: number; exact?: boolean }) {
  const calm = useCalmMotion();
  const number = useSpring(0, { stiffness: 115, damping: 24 });
  const display = useTransform(number, n => n.toFixed(decimals));
  useEffect(() => {
    if (!calm && !exact) number.set(value);
    else number.stop();
  }, [calm, exact, number, value]);
  // Published counts and telemetry must never display interpolated readings.
  if (exact) return <motion.span className={styles.number} key={value}
    initial={calm ? false : { y: 2 }} animate={{ y: 0 }} transition={{ duration: calm ? 0 : .15 }}>
    {value.toFixed(decimals)}
  </motion.span>;
  return <span className={styles.number}>
    {calm ? value.toFixed(decimals) : <>
      <span className={styles.srOnly}>{value.toFixed(decimals)}</span>
      <motion.span aria-hidden>{display}</motion.span>
    </>}
  </span>;
}

export function StaggerRow({ children, index = 0 }: Content & { index?: number }) {
  const calm = useCalmMotion();
  return <motion.li initial={false} animate={calm ? { opacity: 1, y: 0 } : { opacity: [0, 1], y: [5, 0] }}
    transition={{ duration: calm ? 0 : .2, delay: calm ? 0 : Math.min(index, 8) * .04 }}>
    {children}
  </motion.li>;
}

export function StaggerList({ children, className = '', label, table = false }: Content & {
  className?: string; label?: string; table?: boolean;
}) {
  const calm = useCalmMotion();
  // Keep rows directly inside semantic row groups, including paired detail rows.
  if (table) return <>{Children.map(children, (child, index) => (
    <motion.tbody initial={false} animate={{ opacity: calm ? 1 : [0, 1] }}
      transition={{ duration: calm ? 0 : .2, delay: calm ? 0 : Math.min(index, 8) * .04 }}>
      {child}
    </motion.tbody>
  ))}</>;
  return <ul className={`${styles.list} ${className}`.trim()} aria-label={label}>{Children.map(children, (child, index) => (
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
