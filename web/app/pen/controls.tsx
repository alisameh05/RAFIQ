'use client';

import { motion, type HTMLMotionProps } from 'motion/react';
import Link from 'next/link';
import { useId, useRef, useState, type ReactNode } from 'react';
import { useCalmMotion } from './safety';
import styles from './pen.module.css';

type Tab = { label: string; content: ReactNode };

type TabsProps = { label: string; tabs: Tab[]; className?: string } | {
  label: string;
  className?: string;
  links: { label: string; href: string; current?: 'page' | 'true'; icon?: ReactNode }[];
};

export function AnimatedTabs(props: TabsProps) {
  const calm = useCalmMotion();
  const [selected, setSelected] = useState(0);
  const id = useId();
  // Page destinations keep native link behavior, including opening in another tab.
  if ('links' in props) return <div className={`${styles.tabs} ${props.className ?? ''}`.trim()}>
    {props.links.map(link => <Link key={link.href} href={link.href} prefetch={false} aria-current={link.current}>
      {link.current && <motion.span className={styles.pill} layoutId={calm ? undefined : props.label}
        transition={{ type: 'spring', stiffness: 420, damping: 36 }} />}
      {link.icon}
      <span>{link.label}</span>
    </Link>)}
  </div>;
  const { label, tabs, className = '' } = props;
  const active = tabs[selected] ? selected : 0;
  return <>
    <div className={`${styles.tabs} ${className}`.trim()} role="tablist" aria-label={label}>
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
  /** Optional button content while expanded, such as "Hide evidence". */
  expandedLabel?: ReactNode;
  chevron?: ReactNode;
  triggerClassName?: string;
  panelClassName?: string;
};

export function AnimatedDisclosure({
  label, expandedLabel, children, chevron = false, triggerClassName = '', panelClassName = '',
}: DisclosureProps) {
  const [expanded, setExpanded] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  const builtInChevron = chevron === true;
  const customChevron = typeof chevron === 'boolean' || chevron == null ? null : chevron;
  const shown = expanded && expandedLabel !== undefined ? expandedLabel : label;
  const triggerClasses = builtInChevron
    ? `${styles.disclosureTrigger} ${triggerClassName}`.trim()
    : `${triggerClassName ? '' : styles.action} ${triggerClassName}`.trim();
  return <>
    <button type="button" className={triggerClasses} aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>
      {builtInChevron && <svg className={styles.disclosureChevron} aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="m9 18 6-6-6-6" />
      </svg>}
      {customChevron ? <><span>{shown}</span>{customChevron}</> : shown}
    </button>
    <motion.div id={id} initial={false} inert={!expanded} className={`${styles.disclosure} ${panelClassName}`.trim()}
      animate={{ height: expanded ? 'auto' : 0, opacity: expanded ? 1 : 0 }}
      transition={{ duration: calm ? 0 : .2 }}>
      {children}
    </motion.div>
  </>;
}

const focusableSelector = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

type DialogProps = Panel & {
  trigger: string;
  triggerSuffix?: ReactNode;
  triggerClassName?: string;
  dialogClassName?: string;
  closeLabel?: string;
  closeClassName?: string;
  closeFirst?: boolean;
  eyebrow?: string;
  role?: 'dialog' | 'alertdialog';
  describedBy?: string;
  preventClose?: boolean;
  canClose?: () => boolean;
  onOpenChange?: (open: boolean) => void;
  actions?: ReactNode;
  footerClassName?: string;
};

// Multi-phase confirmations already own their trigger, title, focus trap
// and cancel policy. Keep a single dialog mounted through verification.
type ManagedDialogProps = Pick<HTMLMotionProps<'div'>, 'children' | 'className' | 'onKeyDown' | 'aria-describedby'> & {
  'aria-labelledby': string;
  ref: React.Ref<HTMLDivElement>;
};

export function AnimatedDialog(props: DialogProps | ManagedDialogProps) {
  const calm = useCalmMotion();
  if ('aria-labelledby' in props) {
    return <motion.div {...props} role="dialog" aria-modal="true"
      initial={calm ? false : { opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}
      transition={{ duration: calm ? 0 : .16 }} />;
  }
  return <TriggeredDialog {...props} />;
}

function TriggeredDialog({
  label, trigger, triggerSuffix, triggerClassName = '', dialogClassName = '',
  closeLabel = 'Close', closeClassName = '', closeFirst = false, eyebrow,
  role, describedBy, preventClose = false, canClose, onOpenChange, actions, footerClassName = '', children,
}: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const calm = useCalmMotion();
  const id = useId();
  const blocked = () => preventClose || (canClose ? !canClose() : false);
  const closeButton = (
    <button ref={closeRef} type="button" className={`${styles.action} ${closeClassName}`.trim()}
      disabled={preventClose} onClick={() => { if (!blocked()) dialog.current?.close(); }}>{closeLabel}</button>
  );

  return <>
    <button ref={triggerRef} type="button" className={`${styles.action} ${triggerClassName}`.trim()}
      aria-haspopup="dialog" onClick={() => {
        onOpenChange?.(true);
        dialog.current?.showModal();
        setOpen(true);
        if (closeFirst || actions) closeRef.current?.focus();
      }}>{trigger}{triggerSuffix ? <> {triggerSuffix}</> : null}</button>
    <dialog ref={dialog} role={role} aria-labelledby={id} aria-describedby={describedBy}
      className={`${styles.card} ${dialogClassName}`.trim()}
      onCancel={event => { if (blocked()) event.preventDefault(); }}
      onClose={() => { setOpen(false); onOpenChange?.(false); triggerRef.current?.focus(); }}
      onKeyDown={event => {
        if (event.key !== 'Tab' || !dialog.current) return;
        const nodes = [...dialog.current.querySelectorAll<HTMLElement>(focusableSelector)]
          .filter(node => node.offsetParent !== null);
        if (!nodes.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          const beforeFirst = active instanceof Node && Boolean(active.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING);
          if (!active || active === first || beforeFirst || !dialog.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else {
          const afterLast = active instanceof Node && Boolean(active.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_PRECEDING);
          if (!active || active === last || afterLast || !dialog.current.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        }
      }}>
      <motion.div initial={false} animate={{ opacity: open ? 1 : 0, y: open ? 0 : 6 }}
        transition={{ duration: calm ? 0 : .16 }}>
        {closeFirst && !actions && <div className={styles.dialogHead}>{closeButton}</div>}
        {eyebrow && <p className={styles.dialogEyebrow}>{eyebrow}</p>}
        <h2 id={id}>{label}</h2>
        {children}
        {actions ? <div className={footerClassName}>{closeButton}{actions}</div> : !closeFirst && closeButton}
      </motion.div>
    </dialog>
  </>;
}
