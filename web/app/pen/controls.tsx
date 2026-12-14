'use client';

import { motion } from 'motion/react';
import Link from 'next/link';
import { useId, useRef, useState, type ReactNode } from 'react';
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
type DisclosureProps = Panel & {
  chevron?: boolean;
  triggerClassName?: string;
  panelClassName?: string;
};

export function AnimatedDisclosure({
  label, children, chevron = false, triggerClassName = '', panelClassName = '',
}: DisclosureProps) {
  const [expanded, setExpanded] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  const triggerClasses = chevron
    ? `${styles.disclosureTrigger} ${triggerClassName}`.trim()
    : `${styles.action} ${triggerClassName}`.trim();
  return <>
    <button type="button" className={triggerClasses} aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>
      {chevron && <svg className={styles.disclosureChevron} aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="m9 18 6-6-6-6" />
      </svg>}
      {label}
    </button>
    <motion.div id={id} initial={false} inert={!expanded} className={`${styles.disclosure} ${panelClassName}`.trim()}
      animate={{ height: expanded ? 'auto' : 0, opacity: expanded ? 1 : 0 }}
      transition={{ duration: calm ? 0 : .2 }}>
      {children}
    </motion.div>
  </>;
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
