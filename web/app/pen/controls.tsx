'use client';

import { motion } from 'motion/react';
import { useId, useRef, useState, type ReactNode } from 'react';
import { useCalmMotion } from './safety';
import styles from './pen.module.css';

type Tab = { label: string; content: ReactNode };

export function AnimatedTabs({ label, tabs }: { label: string; tabs: Tab[] }) {
  const calm = useCalmMotion();
  const [selected, setSelected] = useState(0);
  const id = useId();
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

export function AnimatedDisclosure({ label, children }: Panel) {
  const [expanded, setExpanded] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  return <>
    <button type="button" className={styles.action} aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>{label}</button>
    <motion.div id={id} initial={false} inert={!expanded} className={styles.disclosure}
      animate={{ height: expanded ? 'auto' : 0, opacity: expanded ? 1 : 0 }}
      transition={{ duration: calm ? 0 : .2 }}>
      {children}
    </motion.div>
  </>;
}

export function AnimatedDialog({ label, trigger, children }: Panel & { trigger: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  return <>
    <button type="button" className={styles.action} aria-haspopup="dialog"
      onClick={() => { dialog.current?.showModal(); setOpen(true); }}>{trigger}</button>
    <dialog ref={dialog} aria-labelledby={id} className={styles.card} onClose={() => setOpen(false)}>
      <motion.div initial={false} animate={{ opacity: open ? 1 : 0, y: open ? 0 : 6 }}
        transition={{ duration: calm ? 0 : .16 }}>
        <h2 id={id}>{label}</h2>
        {children}
        <button type="button" className={styles.action} onClick={() => dialog.current?.close()}>Close</button>
      </motion.div>
    </dialog>
  </>;
}
