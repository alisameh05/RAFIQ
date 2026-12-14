'use client';

import { useId, useState, type ComponentProps, type ReactNode } from 'react';
import styles from './pen.module.css';

type FieldParts = {
  label: string;
  /** Beside the label but outside it, such as a recovery link. */
  aside?: ReactNode;
  /** Inside the control after the input, such as a reveal toggle. */
  adornment?: ReactNode;
  /** Guidance linked to the input through aria-describedby. */
  hint?: ReactNode;
  /** Scoping class for the field wrapper, so a screen can size it without reaching into module classes. */
  fieldClassName?: string;
};

function describedBy(given: string | undefined, id: string, hint: boolean) {
  return [given, hint && id + '-hint'].filter(Boolean).join(' ') || undefined;
}

function FieldLabel({ id, label, aside }: { id: string; label: string; aside?: ReactNode }) {
  return aside
    ? <div className={styles.fieldHead}><label htmlFor={id}>{label}</label>{aside}</div>
    : <label htmlFor={id}>{label}</label>;
}

function FieldHint({ id, hint }: { id: string; hint?: ReactNode }) {
  return hint ? <p id={id + '-hint'} className={styles.hint}>{hint}</p> : null;
}

export type FieldProps = ComponentProps<'input'> & FieldParts;

export function Field({ label, aside, adornment, hint, fieldClassName = '', className = '', id: given, ...input }: FieldProps) {
  const generated = useId();
  const id = given ?? generated;
  return <div className={`${styles.field} ${fieldClassName}`.trim()}>
    <FieldLabel id={id} label={label} aside={aside} />
    <div className={styles.control}>
      <input {...input} id={id} className={`${styles.input} ${className}`.trim()}
        aria-describedby={describedBy(input['aria-describedby'], id, Boolean(hint))} />
      {adornment}
    </div>
    <FieldHint id={id} hint={hint} />
  </div>;
}

type CodeProps = Omit<ComponentProps<'input'>, 'value' | 'defaultValue' | 'onChange' | 'type'> & FieldParts & {
  length?: number;
  value?: string;
  onValueChange?: (code: string) => void;
};

/** One numeric input drawn as segmented boxes, so typing, paste and autofill keep native behavior. */
export function CodeInput({
  label, aside, hint, fieldClassName = '', length = 6, value, onValueChange, id: given, onSelect, ...input
}: CodeProps) {
  const generated = useId();
  const id = given ?? generated;
  const [uncontrolled, setUncontrolled] = useState('');
  const [selection, setSelection] = useState([0, 0]);
  const code = value ?? uncontrolled;
  const [start, end] = selection;
  const caret = start === end ? Math.min(length - 1, start) : -1;

  return <div className={`${styles.field} ${fieldClassName}`.trim()}>
    <FieldLabel id={id} label={label} aside={aside} />
    <div className={styles.segments}>
      {Array.from({ length }, (_, index) => (
        <span key={index} aria-hidden="true" data-caret={index === caret ? '' : undefined}
          data-selected={index >= start && index < end ? '' : undefined}>{code[index]}</span>
      ))}
      <input {...input} id={id} type="text" value={code} inputMode="numeric" autoComplete="one-time-code"
        spellCheck={false} className={styles.segmentInput}
        aria-describedby={describedBy(input['aria-describedby'], id, Boolean(hint))}
        onChange={event => {
          const next = event.target.value.replace(/\D/g, '').slice(0, length);
          if (value === undefined) setUncontrolled(next);
          onValueChange?.(next);
        }}
        onSelect={event => {
          setSelection([event.currentTarget.selectionStart ?? 0, event.currentTarget.selectionEnd ?? 0]);
          onSelect?.(event);
        }} />
    </div>
    <FieldHint id={id} hint={hint} />
  </div>;
}
