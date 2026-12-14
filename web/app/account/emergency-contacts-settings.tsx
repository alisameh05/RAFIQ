'use client';

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Banner, CompactArcLoader, ShimmerButton, SpotlightCard } from '../pen';
import {
  ArrowDownIcon, ArrowUpIcon, MailIcon, MessageSquareTextIcon, PlusIcon,
} from './pen-settings-icons';
import { GateProblem, type GateRequest } from './session-contract';

const base = '/emergency';
const action = 'pen-secondary-action';
const labels = {
  eligible: 'Eligible',
  notQualified: 'Channel not qualified',
  unavailable: 'Unavailable',
};
const channelLabels = { email: 'Email' };
const positions = ['First contact', 'Second contact'];
type Channel = keyof typeof channelLabels;
type Eligibility = { channel: Channel; status: keyof typeof labels };
type ContactFields = { name: string; email: string };
type Contact = ContactFields & { contactId: string; destinationVersion: string; channels: Eligibility[] };
type Snapshot = { contacts: Contact[]; availableChannels: Eligibility[]; messageTemplate: string; sharePreciseLocation: boolean };
type Draft = Record<keyof ContactFields, string> & { id: string; existing: boolean };
type Fields = Partial<Record<keyof ContactFields, string>>;
type Operation = 'contact' | 'order' | 'remove' | 'location';
type Focus = { control: 'add' | 'contacts' | 'name' } | { control: 'edit' | 'remove' | 'move'; id: string; fromTop?: number };
type UncertainWrite = {
  confirm: (value: Snapshot) => boolean;
  succeed: (value: Snapshot) => void;
  fail: (error: unknown, refreshed: boolean) => void;
  error: unknown;
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid emergency settings response');
  return value as Record<string, unknown>;
}

function eligibility(value: unknown): Eligibility[] {
  if (!Array.isArray(value) || value.length > 1) throw new Error('Invalid channel eligibility');
  return value.map((entry: unknown) => {
    const { channel, status } = record(entry);
    if (channel !== 'email' || typeof status !== 'string' || !Object.hasOwn(labels, status)) {
      throw new Error('Invalid channel eligibility');
    }
    return { channel, status: status as keyof typeof labels };
  });
}

function contact(value: unknown): Contact {
  const { contactId, name, email, destinationVersion, channels } = record(value);
  if (typeof contactId !== 'string' || typeof name !== 'string' || typeof destinationVersion !== 'string'
      || typeof email !== 'string') {
    throw new Error('Invalid contact');
  }
  return { contactId, name, email, destinationVersion, channels: eligibility(channels) };
}

function settings(value: Record<string, unknown>): Snapshot {
  const { contacts, availableChannels, messageTemplate, sharePreciseLocation } = value;
  if (!Array.isArray(contacts) || contacts.length > 2 || typeof messageTemplate !== 'string'
      || typeof sharePreciseLocation !== 'boolean') throw new Error('Invalid emergency settings');
  return { contacts: contacts.map(contact), availableChannels: eligibility(availableChannels), messageTemplate, sharePreciseLocation };
}

function needsReconciliation(error: unknown) {
  if (!(error instanceof GateProblem) || error.status === undefined) return true;
  return [404, 408, 409, 425, 429].includes(error.status) || error.status >= 500;
}

function draftFields(draft: Draft): ContactFields {
  const email = draft.email.trim();
  const domain = email.lastIndexOf('@') + 1;
  return {
    name: draft.name.trim(),
    email: email && domain > 0 ? email.slice(0, domain) + email.slice(domain).toLowerCase() : email,
  };
}

function editErrors(error: unknown): Fields {
  if (!(error instanceof GateProblem) || error.status !== 422) return {};
  const fields: Fields = {};
  if (error.fields.includes('/name')) fields.name = 'Enter a name of 1 to 100 characters.';
  if (error.fields.includes('/email') || error.fields.length === 0) fields.email = 'Enter a valid email address.';
  return fields;
}

export function EmergencyContactsSettings({ active, request }: { active: boolean; request: GateRequest }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft>();
  const [fields, setFields] = useState<Fields>({});
  const [draftError, setDraftError] = useState('');
  const [orderError, setOrderError] = useState('');
  const [locationRetry, setLocationRetry] = useState<boolean>();
  const [removal, setRemoval] = useState<Contact>();
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState<Operation>();
  const [movingId, setMovingId] = useState<string>();
  const [announcement, setAnnouncement] = useState('');
  const [locationStatus, setLocationStatus] = useState('');
  const operation = useRef<AbortController>(null);
  const uncertainWrites = useRef(new Map<Operation, UncertainWrite>());
  const region = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelRemoval = useRef<HTMLButtonElement>(null);
  const nextFocus = useRef<Focus>(null);

  const read = useEffectEvent(async (signal: AbortSignal) => {
    try {
      const next = settings(await request(base + '/settings', signal));
      if (!signal.aborted && !operation.current) {
        setSnapshot(next);
        setLoadFailed(false);
        const pendingWrites = [...uncertainWrites.current.values()];
        uncertainWrites.current.clear();
        for (const pending of pendingWrites) {
          if (pending.confirm(next)) pending.succeed(next);
          else pending.fail(pending.error, true);
        }
      }
    } catch {
      if (!signal.aborted) setLoadFailed(true);
    }
  });
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void read(controller.signal), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, loadAttempt]);
  useEffect(() => () => operation.current?.abort(), []);

  useLayoutEffect(() => {
    const focus = nextFocus.current;
    if (!active || !focus) return;
    nextFocus.current = null;
    const id = 'id' in focus ? CSS.escape(focus.id) : '';
    const target = region.current?.querySelector<HTMLElement>(
      `[data-contact-focus="${focus.control}${id ? '-' + id : ''}"]`,
    );
    (target ?? region.current?.querySelector<HTMLElement>('[data-contact-focus="contacts"]'))?.focus();
    if ('fromTop' in focus && focus.fromTop !== undefined && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const row = target?.closest('li');
      if (row) {
        const distance = focus.fromTop - row.getBoundingClientRect().top;
        if (distance) row.animate([{ transform: `translateY(${distance}px)` }, { transform: 'none' }],
          { duration: 140, easing: 'ease-out' });
      }
    }
  });
  useLayoutEffect(() => {
    if (active && removal && !dialog.current?.open) {
      dialog.current?.showModal();
      cancelRemoval.current?.focus();
    }
  }, [active, removal]);

  if (!active) return <p role="status">Checking account status…</p>;
  if (!snapshot || loadFailed) return loadFailed
    ? <div className="pen-alert-row"><Banner warning>Emergency settings couldn’t be loaded.</Banner><button className={action} type="button" onClick={() => {
      setLoadFailed(false);
      setLoadAttempt((attempt) => attempt + 1);
    }}>Retry</button></div>
    : <>
      <p role="status">Loading emergency settings…</p>
      <div className="pen-profile-skeletons" aria-hidden="true">
        <span className="pen-profile-skeleton-field" />
        <span className="pen-profile-skeleton-line" />
      </div>
    </>;

  const saved = snapshot;
  const contacts = saved.contacts;

  async function mutate(kind: Operation, send: (signal: AbortSignal) => Promise<Snapshot>,
    isSaved: (value: Snapshot) => boolean, succeeded: (value: Snapshot) => void,
    failed: (error: unknown, refreshed: boolean) => void) {
    if (operation.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    operation.current = controller;
    uncertainWrites.current.delete(kind);
    setBusy(kind);
    setAnnouncement('');
    try {
      const result = await send(signal);
      if (signal.aborted) return;
      if (!isSaved(result)) throw new Error('Unconfirmed emergency settings');
      setSnapshot(result);
      succeeded(result);
    } catch (error) {
      if (signal.aborted) return;
      if (needsReconciliation(error)) {
        try {
          const refreshed = settings(await request(base + '/settings', signal));
          if (signal.aborted) return;
          setSnapshot(refreshed);
          if (isSaved(refreshed)) succeeded(refreshed);
          else failed(error, true);
          return;
        } catch {
          if (signal.aborted) return;
          uncertainWrites.current.set(kind, { confirm: isSaved, succeed: succeeded, fail: failed, error });
        }
      }
      failed(error, false);
    } finally {
      if (!signal.aborted) {
        operation.current = null;
        setBusy(undefined);
        setMovingId(undefined);
      }
    }
  }

  function openEditor(existing?: Contact) {
    if (busy || removal) return;
    nextFocus.current = { control: 'name' };
    setFields({});
    setDraftError('');
    setDraft({
      id: existing?.contactId ?? crypto.randomUUID(), existing: Boolean(existing),
      name: existing?.name ?? '', email: existing?.email ?? '',
    });
  }

  function closeEditor(edit: Draft, committed = false) {
    uncertainWrites.current.delete('contact');
    nextFocus.current = edit.existing || committed ? { control: 'edit', id: edit.id } : { control: 'add' };
    setDraft(undefined);
  }

  function saveContact(edit: Draft, form: HTMLFormElement) {
    const value = draftFields(edit);
    const errors: Fields = {};
    const email = form.elements.namedItem('email') as HTMLInputElement;
    if (!value.name || Array.from(value.name).length > 100) errors.name = 'Enter a name of 1 to 100 characters.';
    if (!value.email || email.validity.typeMismatch) errors.email = 'Enter a valid email address.';
    setFields(errors);
    setDraftError('');
    if (Object.keys(errors).length) {
      const first = errors.name ? 'name' : 'email';
      (form.elements.namedItem(first) as HTMLInputElement).focus();
      return;
    }

    void mutate('contact', async (signal) => {
      const result = contact(await request(base + '/contacts/' + edit.id, signal, 'PUT', value));
      const next = edit.existing ? contacts.map((current) => current.contactId === edit.id ? result : current)
        : [...contacts, result];
      return { ...saved, contacts: next };
    }, (next) => next.contacts.some((current) => current.contactId === edit.id
      && current.name === value.name && current.email === value.email),
    () => {
      closeEditor(edit, true);
      setAnnouncement(value.name + ' saved.');
    }, (error, refreshed) => {
      const errors = editErrors(error);
      setFields(errors);
      if (Object.keys(errors).length) setDraftError('Check the highlighted contact fields.');
      else if (error instanceof GateProblem && error.code === 'contact_capacity') {
        setDraftError('Two contacts are already saved. Remove a contact before saving this draft.');
      } else if (refreshed && error instanceof GateProblem && error.code === 'contact_unavailable') {
        setDraftError('This contact was removed elsewhere. Copy any changes you want to keep.');
      } else setDraftError('The contact save couldn’t be confirmed. Your draft is ready to retry.');
    });
  }

  function moveContact(id: string) {
    if (contacts.length !== 2 || draft || removal) return;
    setOrderError('');
    const desired = [contacts[1].contactId, contacts[0].contactId];
    const moved = contacts.find((entry) => entry.contactId === id);
    if (!moved) return;
    setMovingId(id);
    const row = region.current?.querySelector(`[data-contact-focus="move-${CSS.escape(id)}"]`)?.closest('li');
    const fromTop = row?.getBoundingClientRect().top;
    void mutate('order', async (signal) => settings(await request(base + '/contact-order', signal, 'PUT', { contactIds: desired })),
      (next) => next.contacts.length === 2 && next.contacts.every((entry, index) => entry.contactId === desired[index]),
      () => {
        nextFocus.current = { control: 'move', id, fromTop };
        setAnnouncement(moved.name + ' is now ' + positions[desired.indexOf(id)].toLowerCase() + '.');
      }, (error, refreshed) => {
        nextFocus.current = { control: 'move', id };
        setOrderError(refreshed && error instanceof GateProblem && error.status === 409
          ? 'The contact list changed elsewhere. The current order is shown. Use the move controls to try again.'
          : 'The change in order couldn’t be confirmed. Use the move controls to try again.');
      });
  }

  function remove() {
    if (!removal) return;
    const { contactId, name } = removal;
    setRemoveError('');
    void mutate('remove', async (signal) => {
      await request(base + '/contacts/' + contactId, signal, 'DELETE');
      return { ...saved, contacts: contacts.filter((entry) => entry.contactId !== contactId) };
    }, (next) => !next.contacts.some((entry) => entry.contactId === contactId), (next) => {
      const survivor = next.contacts[0];
      nextFocus.current = survivor ? { control: 'edit', id: survivor.contactId } : { control: 'add' };
      if (draft) setDraftError('');
      setRemoval(undefined);
      dialog.current?.close();
      setAnnouncement(name + ' removed.');
    }, () => setRemoveError('Removal couldn’t be confirmed. You can retry.'));
  }

  function dismissRemoval() {
    if (!removal || operation.current) return;
    uncertainWrites.current.delete('remove');
    nextFocus.current = { control: 'remove', id: removal.contactId };
    setRemoval(undefined);
    dialog.current?.close();
  }

  function saveLocation(sharePreciseLocation: boolean) {
    setLocationRetry(undefined);
    setLocationStatus('');
    void mutate('location', async (signal) => {
      const result = await request(base + '/location-consent', signal, 'PUT', { sharePreciseLocation });
      if (typeof result.sharePreciseLocation !== 'boolean') throw new Error('Invalid location consent');
      return { ...saved, sharePreciseLocation: result.sharePreciseLocation };
    }, (next) => next.sharePreciseLocation === sharePreciseLocation,
    () => setLocationStatus(sharePreciseLocation ? 'Location sharing saved on.' : 'Location sharing saved off.'),
    () => setLocationRetry(sharePreciseLocation));
  }

  function editor(edit: Draft) {
    const update = (key: keyof ContactFields, value: string) => setDraft({ ...edit, [key]: value });
    return <form className="emergency-editor" noValidate onSubmit={(event) => {
      event.preventDefault();
      if (!busy) saveContact(edit, event.currentTarget);
    }}>
      <label htmlFor="emergency-name">Contact name</label>
      <input id="emergency-name" name="name" data-contact-focus="name" value={edit.name} required readOnly={busy === 'contact'}
        aria-invalid={Boolean(fields.name)} aria-describedby={fields.name ? 'emergency-name-error' : undefined}
        onChange={(event) => update('name', event.target.value)} />
      {fields.name && <p id="emergency-name-error" className="pen-field-error">{fields.name}</p>}
      <label htmlFor="emergency-email">Email address</label>
      <input id="emergency-email" name="email" type="email" value={edit.email} required readOnly={busy === 'contact'}
        aria-invalid={Boolean(fields.email)} aria-describedby={fields.email ? 'emergency-email-error' : undefined}
        onChange={(event) => update('email', event.target.value)} />
      {fields.email && <p id="emergency-email-error" className="pen-field-error">{fields.email}</p>}
      <div className="profile-actions">
        <button className={action} type="button" aria-disabled={Boolean(busy)} onClick={() => !busy && closeEditor(edit)}>Cancel</button>
        <ShimmerButton className="pen-primary-action" type="submit" aria-disabled={Boolean(busy)}>
          {busy === 'contact' && <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>}
          {edit.existing ? 'Save changes' : 'Save contact'}
        </ShimmerButton>
      </div>
      {busy === 'contact' && <p className="pen-status-inline" role="status">Saving contact…</p>}
      {draftError && <div className="pen-alert-row"><Banner warning>{draftError}</Banner></div>}
    </form>;
  }

  const preview = saved.messageTemplate.replaceAll('[driver name]', 'Jordan Lee').replaceAll('[time]', '10:30 AM');
  return <>
    <p className="pen-emergency-intro">Choose who RAFIQ should try first during Emergency Mode.</p>
    <div className="emergency-settings" ref={region}>
      <section aria-labelledby="emergency-list">
        <div className="emergency-list-heading">
          <h2 id="emergency-list" tabIndex={-1} data-contact-focus="contacts">Contacts</h2>
          {contacts.length < 2 ? contacts.length === 0
            ? <ShimmerButton className="pen-primary-action" type="button" data-contact-focus="add"
              aria-disabled={Boolean(busy || draft || removal)} onClick={() => !draft && openEditor()}>
              <PlusIcon />Add contact
            </ShimmerButton>
            : <button className={action} type="button" data-contact-focus="add"
              aria-disabled={Boolean(busy || draft || removal)} onClick={() => !draft && openEditor()}>
              <PlusIcon />Add contact
            </button>
            : <p className="pen-emergency-capacity">2 of 2 saved</p>}
        </div>
        <p>RAFIQ checks contacts in the order shown.</p>
        <p role="status" className={announcement ? 'pen-status-inline profile-status' : 'sr-only'}
          data-tone={announcement ? 'ok' : undefined}>{announcement}</p>
        {contacts.length === 0 ? <p>No emergency contacts saved.</p>
          : <ol className="emergency-list" aria-label="Contact order">
            {contacts.map((entry, index) => {
              const move = index === 0 ? 'Move down' : 'Move up';
              const blocked = Boolean(busy || draft || removal);
              const removeBlocked = Boolean(busy || removal || draft?.id === entry.contactId);
              return <li key={entry.contactId}>
                <h3>
                  <span className="pen-contact-rank" aria-hidden="true">{index + 1}</span>
                  <span className="sr-only">{positions[index]} · </span>
                  {entry.name}
                </h3>
                <ul className="emergency-destinations">
                  {entry.channels.map(({ channel, status }) => <li key={channel} className="pen-destination-row">
                    <MailIcon className="pen-destination-icon" />
                    <div className="pen-destination-body">
                      <div className="pen-destination-value">{channelLabels[channel]} · {entry.email}</div>
                      <div className="pen-eligibility-badge" data-eligibility={status}>
                        Saved <span aria-hidden="true">·</span> {labels[status]}
                      </div>
                    </div>
                  </li>)}
                </ul>
                <div className="profile-actions emergency-row-actions">
                  <button className={action} type="button" aria-label={'Edit ' + entry.name}
                    data-contact-focus={'edit-' + entry.contactId} aria-disabled={blocked}
                    onClick={() => !blocked && openEditor(entry)}>Edit</button>
                  {contacts.length === 2 && <button className={action} type="button" aria-label={move + ' ' + entry.name}
                    data-contact-focus={'move-' + entry.contactId} aria-disabled={blocked}
                    onClick={() => !blocked && moveContact(entry.contactId)}>
                    {busy === 'order' && movingId === entry.contactId
                      ? <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>
                      : index === 0 ? <ArrowDownIcon /> : <ArrowUpIcon />}
                    {move}
                  </button>}
                  <button className={action} type="button" aria-label={'Remove ' + entry.name}
                    data-contact-focus={'remove-' + entry.contactId} aria-disabled={removeBlocked} onClick={() => {
                      if (removeBlocked) return;
                      setRemoveError('');
                      setRemoval(entry);
                    }}>Remove</button>
                </div>
                {draft?.id === entry.contactId && editor(draft)}
              </li>;
            })}
          </ol>}
        {draft && !contacts.some((entry) => entry.contactId === draft.id) && editor(draft)}
        {busy === 'order' && <p className="pen-status-inline" role="status">Saving contact order…</p>}
        {orderError && <div className="pen-alert-row"><Banner warning>{orderError}</Banner></div>}
        {!contacts.some((entry) => entry.channels.some(({ status }) => status === 'eligible')) && <>
          <p>No saved destination is eligible for emergency alerts.</p>
          {contacts.length === 0 && <ul className="emergency-destinations">
            {saved.availableChannels.map(({ channel, status }) => <li key={channel} className="pen-eligibility-badge" data-eligibility={status}>
              {channelLabels[channel]} · {labels[status]}
            </li>)}
          </ul>}
        </>}
      </section>
      <div className="emergency-privacy">
        <section className="pen-location-card" aria-labelledby="emergency-location">
          <h2 id="emergency-location">Share precise location</h2>
          <label className="emergency-location-choice">
            <span className="pen-location-switch-wrap">
              <input className="pen-location-switch-input" type="checkbox" checked={saved.sharePreciseLocation}
                aria-disabled={Boolean(busy)} aria-describedby="emergency-location-policy" onChange={(event) => {
                  if (!busy) saveLocation(event.target.checked);
                }} />
              <span className="pen-location-switch-track" aria-hidden="true"><span className="pen-location-switch-thumb" /></span>
            </span>
            <span>Share precise location with emergency contacts</span>
          </label>
          <p id="emergency-location-policy">
            RAFIQ keeps precise coordinates for 24 hours after capture. Recipients control copies already delivered to them.
          </p>
          <p role="status" className="pen-status-inline profile-status"
            data-tone={busy === 'location' ? undefined : saved.sharePreciseLocation ? 'ok' : undefined}>
            {busy === 'location' ? <><span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>Saving location sharing…</>
              : locationStatus || (saved.sharePreciseLocation ? 'Sharing on' : 'Sharing off')}
          </p>
          {locationRetry !== undefined && <div className="pen-alert-row">
            <Banner warning>The location change couldn’t be confirmed.</Banner>
            <button className={action} type="button" aria-disabled={Boolean(busy)}
              onClick={() => !busy && saveLocation(locationRetry)}>Retry location sharing</button>
          </div>}
        </section>
        <section className="emergency-preview" aria-labelledby="emergency-preview">
          <h2 id="emergency-preview">Alert message preview</h2>
          <SpotlightCard className={`pen-emergency-preview-card${!saved.sharePreciseLocation ? ' pen-emergency-preview-active' : ''}`}>
            <MessageSquareTextIcon className="pen-destination-icon" />
            <h3>Example without location</h3>
            <blockquote><p>{preview}</p><p>Location unavailable.</p></blockquote>
          </SpotlightCard>
          <SpotlightCard className={`pen-emergency-preview-card${saved.sharePreciseLocation ? ' pen-emergency-preview-active' : ''}`}>
            <MessageSquareTextIcon className="pen-destination-icon" />
            <h3>Example with location</h3>
            <blockquote><p>{preview}</p><p>Example map location · 51.50°, −0.12°</p></blockquote>
          </SpotlightCard>
        </section>
      </div>
      <dialog ref={dialog} className="pen-dialog" role="alertdialog" aria-labelledby="emergency-remove-title"
        aria-describedby="emergency-remove-description"
        onCancel={(event) => {
          event.preventDefault();
          dismissRemoval();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Tab' || !dialog.current) return;
          const buttons = [...dialog.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
          if (buttons.length < 2) return;
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}>
        {removal && <>
          <h2 id="emergency-remove-title">Remove {removal.name}?</h2>
          <p id="emergency-remove-description">RAFIQ will stop trying this contact and block pending sends to their destinations.</p>
          {removeError && <div className="pen-dialog-alert" role="alert">{removeError}</div>}
          {busy === 'remove' && <p className="pen-dialog-status" role="status">
            <span className="pen-inline-loader" aria-hidden="true"><CompactArcLoader /></span>
            Removing contact…
          </p>}
          <div className="pen-dialog-actions">
            <button ref={cancelRemoval} className={action} type="button" aria-disabled={busy === 'remove'}
              onClick={dismissRemoval}>Cancel</button>
            <button className="pen-danger-action deletion-action" type="button" aria-disabled={busy === 'remove'}
              onClick={() => busy !== 'remove' && remove()}>
              Remove contact
            </button>
          </div>
        </>}
      </dialog>
    </div>
  </>;
}
