'use client';

import { motion } from 'motion/react';
import Link from 'next/link';
import { useId, useRef, useState, type ReactNode } from 'react';
import { PenIcon } from './icons';
import { useCalmMotion } from './safety';
import styles from './pen.module.css';

type Tab = { label: string; content: ReactNode };

type TabsProps = { label: string; tabs: Tab[] } | {
  label: string;
  links: { label: string; href: string; current?: 'page' | 'true' }[];
};

export function AnimatedTabs(props: TabsProps) {
  const calm = useCalmMotion();
  const [selected, setSelected] = useState(0);
  const id = useId();
  // Page destinations keep native link behavior, including opening in another tab.
  if ('links' in props) return <div className={styles.tabs}>
    {props.links.map(link => <Link key={link.href} href={link.href} prefetch={false} aria-current={link.current}>
      {link.current && <motion.span className={styles.pill} layoutId={calm ? undefined : props.label}
        transition={{ type: 'spring', stiffness: 420, damping: 36 }} />}
      {link.label}
    </Link>)}
  </div>;
  const { label, tabs } = props;
  const active = tabs[selected] ? selected : 0;
  return <>
    <div className={styles.tabs} role="tablist" aria-label={label}>
      {tabs.map((tab, index) => (
        <button key={tab.label} type="button" role="tab" id={id + '-tab-' + index}
          aria-selected={active === index} aria-controls={id + '-panel-' + index}
          tabIndex={active === index ? 0 : -1} onClick={() => setSelected(index)}
          onKeyDown={event => {
            const keys: Record<string, number> = {
              ArrowRight: (index + 1) % tabs.length,
              ArrowLeft: (index + tabs.length - 1) % tabs.length,
              Home: 0, End: tabs.length - 1,
            };
            const next = keys[event.key];
            if (next === undefined) return;
            event.preventDefault();
            setSelected(next);
            document.getElementById(id + '-tab-' + next)?.focus();
          }}>
          {active === index && <motion.span className={styles.pill} layoutId={calm ? undefined : id}
            transition={{ type: 'spring', stiffness: 420, damping: 36 }} />}
          {tab.label}
        </button>
      ))}
    </div>
    {tabs.map((tab, index) => (
      <div key={tab.label} role="tabpanel" hidden={active !== index} id={id + '-panel-' + index}
        aria-labelledby={id + '-tab-' + index} tabIndex={0}>
        {active === index && tab.content}
      </div>
    ))}
  </>;
}

type Panel = { children: ReactNode; label: string };

type DisclosureProps = {
  children: ReactNode;
  label: ReactNode;
  /** Pen chevron trigger (RcI4y and the D24 permission details) instead of the pill action. */
  chevron?: boolean;
  /** Native details/summary keeps find-in-page and the browser's open state for consumers that rely on it. */
  native?: boolean;
  className?: string;
  triggerClassName?: string;
  /** Seconds; the D24 permission storyboard (WkVM6) specifies 140 ms. */
  duration?: number;
};

export function AnimatedDisclosure({
  label, children, chevron = false, native = false, className, triggerClassName, duration = .2,
}: DisclosureProps) {
  const [expanded, setExpanded] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  const marker = chevron && <span className={styles.chevron}><PenIcon name="chevron-right" /></span>;
  if (native) return <details className={className} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className={`${styles.disclosureSummary} ${triggerClassName ?? ''}`.trim()}>{marker}{label}</summary>
    <motion.div initial={false}
      animate={{ opacity: expanded ? 1 : 0, y: expanded ? 0 : -4 }} transition={{ duration: calm ? 0 : duration, ease: 'easeOut' }}>
      {children}
    </motion.div>
  </details>;
  const panel = <motion.div id={id} initial={false} inert={!expanded}
    className={styles.disclosure}
    animate={{ height: expanded ? 'auto' : 0, opacity: expanded ? 1 : 0 }}
    transition={{ duration: calm ? 0 : duration, ease: 'easeOut' }}>
    {children}
  </motion.div>;
  const trigger = <button type="button" className={triggerClassName ?? styles.action} aria-expanded={expanded}
    aria-controls={id} onClick={() => setExpanded(!expanded)}>{marker}{label}</button>;
  return className ? <div className={className}>{trigger}{panel}</div> : <>{trigger}{panel}</>;
}

type DialogProps = Panel & {
  trigger: string;
  triggerSuffix?: ReactNode;
  triggerClassName?: string;
  dialogClassName?: string;
  closeLabel?: string;
  closeClassName?: string;
  closeFirst?: boolean;
  eyebrow?: string;
};

export function AnimatedDialog({
  label, trigger, triggerSuffix, triggerClassName = '', dialogClassName = '',
  closeLabel = 'Close', closeClassName = '', closeFirst = false, eyebrow, children,
}: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  const closeButton = (
    <button ref={closeRef} type="button" className={`${styles.action} ${closeClassName}`.trim()}
      onClick={() => dialog.current?.close()}>{closeLabel}</button>
  );

  return <>
    <button ref={triggerRef} type="button" className={`${styles.action} ${triggerClassName}`.trim()}
      aria-haspopup="dialog" onClick={() => {
        dialog.current?.showModal();
        setOpen(true);
        if (closeFirst) closeRef.current?.focus();
      }}>{trigger}{triggerSuffix ? <> {triggerSuffix}</> : null}</button>
    <dialog ref={dialog} aria-labelledby={id} className={`${styles.card} ${dialogClassName}`.trim()}
      onClose={() => { setOpen(false); triggerRef.current?.focus(); }}>
      <motion.div initial={false} animate={{ opacity: open ? 1 : 0, y: open ? 0 : 6 }}
        transition={{ duration: calm ? 0 : .16 }}>
        {closeFirst && <div className={styles.dialogHead}>{closeButton}</div>}
        {eyebrow && <p className={styles.dialogEyebrow}>{eyebrow}</p>}
        <h2 id={id}>{label}</h2>
        {children}
        {!closeFirst && closeButton}
      </motion.div>
    </dialog>
  </>;
}
