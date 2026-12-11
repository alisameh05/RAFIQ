'use client';

import { motion, useReducedMotion } from 'motion/react';
import { Fragment, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  APPROVED_AUDIT_REASON_LABELS,
  AdminProblem,
  DEFAULT_AUDIT_ACTIONS,
  isAdminMetricsAccessLoss,
  type AdminRequest,
  type AuditActionOption,
  type AuditActorOption,
  type AuditEvent,
  type AuditOptions,
  type AuditOutcome,
  type AuditPage,
} from './admin-contract';

const AUDIT_PAGE_LIMIT = 25;
const AUDIT_RETENTION_DAYS = 90;

type DateMode = 'last90Days' | 'custom';

type AuditFilters = {
  actorId: string;
  action: string;
  outcome: '' | AuditOutcome;
  dateMode: DateMode;
  from: string;
  through: string;
};

const DEFAULT_FILTERS: AuditFilters = {
  actorId: '',
  action: '',
  outcome: '',
  dateMode: 'last90Days',
  from: '',
  through: '',
};

const OUTCOME_BADGE: Record<AuditOutcome, { icon: string; label: string; toneClass: string }> = {
  succeeded: { icon: '✓', label: 'Succeeded', toneClass: 'admin-tone-ok' },
  failed: { icon: '✕', label: 'Failed', toneClass: 'admin-tone-error' },
  denied: { icon: '⊘', label: 'Denied', toneClass: 'admin-tone-warn' },
};

function filtersEqual(a: AuditFilters, b: AuditFilters): boolean {
  return (
    a.actorId === b.actorId &&
    a.action === b.action &&
    a.outcome === b.outcome &&
    a.dateMode === b.dateMode &&
    (a.dateMode === 'last90Days' || (a.from === b.from && a.through === b.through))
  );
}

function hasNonDefaultFilters(f: AuditFilters): boolean {
  return Boolean(f.actorId || f.action || f.outcome || f.dateMode === 'custom');
}

function formatZonedDateYmd(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function zonedPartsAsUtcMs(ms: number, timeZone: string): { utcMs: number; ymd: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const y = Number(map.year);
  const m = Number(map.month);
  const d = Number(map.day);
  const hh = Number(map.hour === '24' ? '0' : map.hour);
  const mm = Number(map.minute);
  const ss = Number(map.second);
  return {
    utcMs: Date.UTC(y, m - 1, d, hh, mm, ss),
    ymd: `${map.year}-${map.month}-${map.day}`,
  };
}

function localDateStartUtcIso(ymd: string, timeZone: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const targetUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const { utcMs } = zonedPartsAsUtcMs(guess, timeZone);
    const delta = targetUtc - utcMs;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess).toISOString();
}

function formatAuditTimestamp(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

function formatActorOptionLabel(actor: AuditActorOption): string {
  const roleLabel = actor.role === 'owner' ? 'Owner' : actor.role === 'staff' ? 'Staff' : 'Historical';
  const stateSuffix = actor.state === 'revoked' ? ' (Revoked)' : actor.state === 'enrollmentRequired' ? ' (Enrollment)' : '';
  return `${actor.actorId} — ${roleLabel}${stateSuffix}`;
}

function formatAuditReason(reasonCode: string): string {
  return APPROVED_AUDIT_REASON_LABELS[reasonCode] ?? reasonCode;
}

function detectDisplayTimeZone(): string {
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected) {
      new Intl.DateTimeFormat('en-US', { timeZone: detected }).format(new Date());
      return detected;
    }
  } catch {
    // Fall back to UTC when runtime has no usable zone.
  }
  return 'UTC';
}

function AuditDetailContent({ item }: { item: AuditEvent }) {
  const reducedMotion = useReducedMotion();
  const content = (
    <dl className="admin-audit-detail-list">
      {item.reasonCode ? (
        <div className="admin-audit-detail-item">
          <dt>Reason</dt>
          <dd>{formatAuditReason(item.reasonCode)}</dd>
        </div>
      ) : null}
      {item.requestId ? (
        <div className="admin-audit-detail-item">
          <dt>Request ID</dt>
          <dd>
            <code>{item.requestId}</code>
          </dd>
        </div>
      ) : null}
    </dl>
  );

  if (reducedMotion) {
    return <div className="admin-audit-detail-panel">{content}</div>;
  }
  return (
    <motion.div
      className="admin-audit-detail-panel"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.12, ease: 'easeOut' }}
    >
      {content}
    </motion.div>
  );
}

export function AdminAuditPanel({
  request,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const [displayTimeZone] = useState<string>(() => detectDisplayTimeZone());
  const [anchorNowMs, setAnchorNowMs] = useState<number>(() => Date.now());
  const [actors, setActors] = useState<AuditActorOption[]>([]);
  const [actions, setActions] = useState<AuditActionOption[]>([...DEFAULT_AUDIT_ACTIONS]);
  const [optionsError, setOptionsError] = useState('');
  const [optionsLoading, setOptionsLoading] = useState(true);

  const [draftFilters, setDraftFilters] = useState<AuditFilters>(DEFAULT_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState<AuditFilters>(DEFAULT_FILTERS);
  const [dateValidationError, setDateValidationError] = useState('');
  const [invalidDateField, setInvalidDateField] = useState<'from' | 'through' | 'both' | null>(null);

  const [items, setItems] = useState<AuditEvent[]>([]);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [expiredCursorState, setExpiredCursorState] = useState(false);
  const [retryWaitSeconds, setRetryWaitSeconds] = useState(0);
  const [announcement, setAnnouncement] = useState('');

  const [currentCursor, setCurrentCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([]);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const auditAbortRef = useRef<AbortController | null>(null);
  const optionsAbortRef = useRef<AbortController | null>(null);
  const auditSeqRef = useRef(0);
  const optionsSeqRef = useRef(0);
  const fromInputRef = useRef<HTMLInputElement | null>(null);
  const throughInputRef = useRef<HTMLInputElement | null>(null);
  const resultsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const tableWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (retryWaitSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setRetryWaitSeconds((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryWaitSeconds]);

  const clearAllProtected = useCallback(() => {
    auditAbortRef.current?.abort();
    optionsAbortRef.current?.abort();
    auditSeqRef.current += 1;
    optionsSeqRef.current += 1;
    setItems([]);
    setHasLoadedOnce(false);
    setLoading(false);
    setReadError('');
    setExpiredCursorState(false);
    setRetryWaitSeconds(0);
    setExpandedKey(null);
    setActors([]);
    setCurrentCursor(null);
    setNextCursor(null);
    setCursorStack([]);
    setDraftFilters(DEFAULT_FILTERS);
    setAppliedFilters(DEFAULT_FILTERS);
    setDateValidationError('');
    setInvalidDateField(null);
    setAnnouncement('');
  }, []);

  const handleAuthLoss = useCallback(
    (err: AdminProblem) => {
      clearAllProtected();
      if (err.status === 401 || err.code === 'staff_access_revoked' || err.code === 'staff_access_required') {
        onRevoked();
      } else {
        onAuthorityLost();
      }
    },
    [clearAllProtected, onAuthorityLost, onRevoked],
  );

  const loadOptions = useCallback(async () => {
    optionsAbortRef.current?.abort();
    const controller = new AbortController();
    optionsAbortRef.current = controller;
    const seq = ++optionsSeqRef.current;
    setOptionsLoading(true);
    setOptionsError('');
    try {
      const res = await request<AuditOptions>('/audit/options', controller.signal);
      if (controller.signal.aborted || seq !== optionsSeqRef.current) return;
      setActors(res.data.actors);
      if (res.data.actions.length > 0) {
        setActions(res.data.actions);
      }
      setOptionsError('');
    } catch (err) {
      if (controller.signal.aborted || seq !== optionsSeqRef.current) return;
      if (isAdminMetricsAccessLoss(err)) {
        handleAuthLoss(err);
        return;
      }
      setOptionsError('Couldn’t load staff options.');
    } finally {
      if (!controller.signal.aborted && seq === optionsSeqRef.current) {
        setOptionsLoading(false);
      }
    }
  }, [handleAuthLoss, request]);

  const fetchAuditPage = useCallback(
    async (
      filters: AuditFilters,
      cursor: string | null,
      {
        tz = displayTimeZone,
        moveFocusToHeading = false,
      }: { tz?: string; moveFocusToHeading?: boolean } = {},
    ) => {
      auditAbortRef.current?.abort();
      const controller = new AbortController();
      auditAbortRef.current = controller;
      const seq = ++auditSeqRef.current;

      setLoading(true);
      setReadError('');
      setExpiredCursorState(false);
      setExpandedKey(null);

      const params = new URLSearchParams();
      params.set('limit', String(AUDIT_PAGE_LIMIT));
      if (cursor) params.set('cursor', cursor);
      if (filters.actorId) params.set('actorId', filters.actorId);
      if (filters.action) params.set('action', filters.action);
      if (filters.outcome) params.set('outcome', filters.outcome);
      if (filters.dateMode === 'custom' && filters.from && filters.through) {
        params.set('from', localDateStartUtcIso(filters.from, tz));
        params.set('before', localDateStartUtcIso(addDaysYmd(filters.through, 1), tz));
      }

      try {
        const res = await request<AuditPage>(`/audit?${params.toString()}`, controller.signal);
        if (controller.signal.aborted || seq !== auditSeqRef.current) return;
        setItems(res.data.items);
        setNextCursor(res.data.nextCursor);
        setCurrentCursor(cursor);
        setAppliedFilters(filters);
        setHasLoadedOnce(true);
        setAnchorNowMs(Date.now());
        setLoading(false);
        setRetryWaitSeconds(0);

        if (cursor !== null && res.data.items.length === 0) {
          setExpiredCursorState(true);
          setAnnouncement('Older records are no longer available in this view.');
        } else {
          const count = res.data.items.length;
          setAnnouncement(
            count === 0
              ? 'No audit records loaded.'
              : `${count} ${count === 1 ? 'audit record' : 'audit records'} loaded.`,
          );
        }

        if (moveFocusToHeading) {
          window.requestAnimationFrame(() => {
            resultsHeadingRef.current?.focus();
          });
        }
      } catch (err) {
        if (controller.signal.aborted || seq !== auditSeqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          handleAuthLoss(err);
          return;
        }
        setLoading(false);
        if (err instanceof AdminProblem && err.code === 'invalid_audit_cursor' && cursor !== null) {
          setItems([]);
          setNextCursor(null);
          setExpiredCursorState(true);
          setAnnouncement('Older records are no longer available in this view.');
          return;
        }
        if (err instanceof AdminProblem && err.status === 429) {
          const waitSecs = Math.max(1, err.retryAfterSeconds || 1);
          setRetryWaitSeconds(waitSecs);
          setReadError(`Couldn’t load audit records. Wait ${waitSecs} seconds before retrying.`);
          setAnnouncement(`Too many audit requests. Wait ${waitSecs} seconds.`);
          return;
        }
        setReadError('Couldn’t load audit records.');
        setAnnouncement('Couldn’t load audit records.');
      }
    },
    [displayTimeZone, handleAuthLoss, request],
  );

  useEffect(() => {
    const optController = new AbortController();
    optionsAbortRef.current?.abort();
    optionsAbortRef.current = optController;
    const optSeq = ++optionsSeqRef.current;

    const auditController = new AbortController();
    auditAbortRef.current?.abort();
    auditAbortRef.current = auditController;
    const auditSeq = ++auditSeqRef.current;

    void (async () => {
      try {
        const res = await request<AuditOptions>('/audit/options', optController.signal);
        if (optController.signal.aborted || optSeq !== optionsSeqRef.current) return;
        setActors(res.data.actors);
        if (res.data.actions.length > 0) {
          setActions(res.data.actions);
        }
        setOptionsError('');
      } catch (err) {
        if (optController.signal.aborted || optSeq !== optionsSeqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          handleAuthLoss(err);
          return;
        }
        setOptionsError('Couldn’t load staff options.');
      } finally {
        if (!optController.signal.aborted && optSeq === optionsSeqRef.current) {
          setOptionsLoading(false);
        }
      }
    })();

    void (async () => {
      try {
        const params = new URLSearchParams({ limit: String(AUDIT_PAGE_LIMIT) });
        const res = await request<AuditPage>(`/audit?${params.toString()}`, auditController.signal);
        if (auditController.signal.aborted || auditSeq !== auditSeqRef.current) return;
        setItems(res.data.items);
        setNextCursor(res.data.nextCursor);
        setCurrentCursor(null);
        setAppliedFilters(DEFAULT_FILTERS);
        setHasLoadedOnce(true);
        setAnchorNowMs(Date.now());
        setLoading(false);
        setRetryWaitSeconds(0);
        const count = res.data.items.length;
        setAnnouncement(
          count === 0
            ? 'No audit records loaded.'
            : `${count} ${count === 1 ? 'audit record' : 'audit records'} loaded.`,
        );
      } catch (err) {
        if (auditController.signal.aborted || auditSeq !== auditSeqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          handleAuthLoss(err);
          return;
        }
        setLoading(false);
        if (err instanceof AdminProblem && err.status === 429) {
          const waitSecs = Math.max(1, err.retryAfterSeconds || 1);
          setRetryWaitSeconds(waitSecs);
          setReadError(`Couldn’t load audit records. Wait ${waitSecs} seconds before retrying.`);
          setAnnouncement(`Too many audit requests. Wait ${waitSecs} seconds.`);
          return;
        }
        setReadError('Couldn’t load audit records.');
        setAnnouncement('Couldn’t load audit records.');
      }
    })();

    return () => {
      optController.abort();
      auditController.abort();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const todayDate = formatZonedDateYmd(anchorNowMs, displayTimeZone);
  const minRetentionDate = formatZonedDateYmd(
    anchorNowMs - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    displayTimeZone,
  );

  const actionLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const opt of DEFAULT_AUDIT_ACTIONS) map.set(opt.action, opt.label);
    for (const opt of actions) map.set(opt.action, opt.label);
    return map;
  }, [actions]);

  const hasUnappliedEdits = !filtersEqual(draftFilters, appliedFilters);
  const appliedIsFiltered = hasNonDefaultFilters(appliedFilters);

  const appliedSummaryText = useMemo(() => {
    const parts: string[] = [];
    parts.push(appliedFilters.actorId ? `Staff member: ${appliedFilters.actorId}` : 'All staff');
    parts.push(
      appliedFilters.action
        ? `Action: ${actionLabelMap.get(appliedFilters.action) ?? appliedFilters.action}`
        : 'All actions',
    );
    parts.push(
      appliedFilters.outcome ? `Outcome: ${OUTCOME_BADGE[appliedFilters.outcome].label}` : 'All outcomes',
    );
    parts.push(
      appliedFilters.dateMode === 'custom' && appliedFilters.from && appliedFilters.through
        ? `Dates: ${appliedFilters.from} to ${appliedFilters.through}`
        : 'Last 90 days',
    );
    return parts.join(' · ');
  }, [actionLabelMap, appliedFilters]);

  function validateCustomDates(filters: AuditFilters): boolean {
    if (filters.dateMode !== 'custom') {
      setDateValidationError('');
      setInvalidDateField(null);
      return true;
    }
    if (!filters.from || !filters.through) {
      setDateValidationError('Select both From and Through dates.');
      setInvalidDateField(!filters.from && !filters.through ? 'both' : !filters.from ? 'from' : 'through');
      window.requestAnimationFrame(() => {
        if (!filters.from) fromInputRef.current?.focus();
        else throughInputRef.current?.focus();
      });
      return false;
    }
    if (filters.from > filters.through) {
      setDateValidationError('From date must be on or before Through date.');
      setInvalidDateField('both');
      window.requestAnimationFrame(() => fromInputRef.current?.focus());
      return false;
    }
    if (filters.from > todayDate || filters.through > todayDate) {
      setDateValidationError('Dates cannot be in the future.');
      setInvalidDateField(filters.from > todayDate && filters.through > todayDate ? 'both' : filters.from > todayDate ? 'from' : 'through');
      window.requestAnimationFrame(() => {
        if (filters.from > todayDate) fromInputRef.current?.focus();
        else throughInputRef.current?.focus();
      });
      return false;
    }
    if (filters.from < minRetentionDate || filters.through < minRetentionDate) {
      setDateValidationError(`Dates must intersect the 90-day retention window (${minRetentionDate} to ${todayDate}).`);
      setInvalidDateField(
        filters.from < minRetentionDate && filters.through < minRetentionDate
          ? 'both'
          : filters.from < minRetentionDate
            ? 'from'
            : 'through',
      );
      window.requestAnimationFrame(() => {
        if (filters.from < minRetentionDate) fromInputRef.current?.focus();
        else throughInputRef.current?.focus();
      });
      return false;
    }
    setDateValidationError('');
    setInvalidDateField(null);
    return true;
  }

  function handleApplyFilters(event: FormEvent) {
    event.preventDefault();
    if (loading) return;
    if (!validateCustomDates(draftFilters)) return;
    const nextApplied: AuditFilters = {
      ...draftFilters,
      from: draftFilters.dateMode === 'custom' ? draftFilters.from : '',
      through: draftFilters.dateMode === 'custom' ? draftFilters.through : '',
    };
    setCursorStack([]);
    setCurrentCursor(null);
    setNextCursor(null);
    void fetchAuditPage(nextApplied, null);
  }

  function handleClearFilters() {
    if (loading) return;
    setDraftFilters(DEFAULT_FILTERS);
    setDateValidationError('');
    setInvalidDateField(null);
    setCursorStack([]);
    setCurrentCursor(null);
    setNextCursor(null);
    void fetchAuditPage(DEFAULT_FILTERS, null);
  }

  function handleOlderPage() {
    if (loading || !nextCursor) return;
    const focusInsideTable = Boolean(
      typeof document !== 'undefined' && tableWrapRef.current?.contains(document.activeElement),
    );
    setCursorStack((prev) => [...prev, currentCursor]);
    void fetchAuditPage(appliedFilters, nextCursor, { moveFocusToHeading: focusInsideTable });
  }

  function handleNewerPage() {
    if (loading || cursorStack.length === 0) return;
    const focusInsideTable = Boolean(
      typeof document !== 'undefined' && tableWrapRef.current?.contains(document.activeElement),
    );
    const nextStack = cursorStack.slice(0, -1);
    const targetCursor = cursorStack[cursorStack.length - 1] ?? null;
    setCursorStack(nextStack);
    void fetchAuditPage(appliedFilters, targetCursor, { moveFocusToHeading: focusInsideTable });
  }

  function handleReturnToNewest() {
    if (loading) return;
    setCursorStack([]);
    setCurrentCursor(null);
    setNextCursor(null);
    void fetchAuditPage(appliedFilters, null, { moveFocusToHeading: true });
  }

  function handleRetry() {
    if (loading || retryWaitSeconds > 0) return;
    void fetchAuditPage(appliedFilters, currentCursor);
  }

  return (
    <div className="admin-audit-root">
      <p className="admin-muted">Audit records are retained for 90 days.</p>

      <form className="admin-panel admin-audit-filter-bar" onSubmit={handleApplyFilters} noValidate>
        <div className="admin-audit-filter-grid">
          <div className="admin-audit-field">
            <label htmlFor="audit-filter-actor">Staff member</label>
            <select
              id="audit-filter-actor"
              value={draftFilters.actorId}
              onChange={(e) => setDraftFilters((prev) => ({ ...prev, actorId: e.target.value }))}
            >
              <option value="">All staff</option>
              {actors.map((actor) => (
                <option key={actor.actorId} value={actor.actorId}>
                  {formatActorOptionLabel(actor)}
                </option>
              ))}
            </select>
            {optionsError ? (
              <div className="admin-audit-inline-error" role="alert">
                <span>{optionsError}</span>
                <button
                  type="button"
                  className="admin-btn-link"
                  disabled={optionsLoading}
                  onClick={() => void loadOptions()}
                >
                  Retry
                </button>
              </div>
            ) : null}
          </div>

          <div className="admin-audit-field">
            <label htmlFor="audit-filter-action">Action</label>
            <select
              id="audit-filter-action"
              value={draftFilters.action}
              onChange={(e) => setDraftFilters((prev) => ({ ...prev, action: e.target.value }))}
            >
              <option value="">All actions</option>
              {actions.map((act) => (
                <option key={act.action} value={act.action}>
                  {act.label}
                </option>
              ))}
            </select>
          </div>

          <div className="admin-audit-field">
            <label htmlFor="audit-filter-outcome">Outcome</label>
            <select
              id="audit-filter-outcome"
              value={draftFilters.outcome}
              onChange={(e) =>
                setDraftFilters((prev) => ({ ...prev, outcome: e.target.value as '' | AuditOutcome }))
              }
            >
              <option value="">All outcomes</option>
              <option value="succeeded">Succeeded</option>
              <option value="failed">Failed</option>
              <option value="denied">Denied</option>
            </select>
          </div>

          <div className="admin-audit-field">
            <label htmlFor="audit-filter-date">Date</label>
            <select
              id="audit-filter-date"
              value={draftFilters.dateMode}
              onChange={(e) => {
                const mode = e.target.value as DateMode;
                setDateValidationError('');
                setInvalidDateField(null);
                setDraftFilters((prev) => ({
                  ...prev,
                  dateMode: mode,
                  from: mode === 'custom' ? (prev.from || minRetentionDate) : prev.from,
                  through: mode === 'custom' ? (prev.through || todayDate) : prev.through,
                }));
              }}
            >
              <option value="last90Days">Last 90 days</option>
              <option value="custom">Custom range</option>
            </select>

            {draftFilters.dateMode === 'custom' ? (
              <div className="admin-audit-custom-dates">
                <div>
                  <label htmlFor="audit-filter-from">From</label>
                  <input
                    ref={fromInputRef}
                    id="audit-filter-from"
                    type="date"
                    min={minRetentionDate}
                    max={todayDate}
                    value={draftFilters.from}
                    aria-invalid={invalidDateField === 'from' || invalidDateField === 'both' ? 'true' : undefined}
                    aria-describedby={dateValidationError ? 'audit-date-error' : undefined}
                    onChange={(e) => {
                      setDateValidationError('');
                      setInvalidDateField(null);
                      setDraftFilters((prev) => ({ ...prev, from: e.target.value }));
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="audit-filter-through">Through</label>
                  <input
                    ref={throughInputRef}
                    id="audit-filter-through"
                    type="date"
                    min={minRetentionDate}
                    max={todayDate}
                    value={draftFilters.through}
                    aria-invalid={invalidDateField === 'through' || invalidDateField === 'both' ? 'true' : undefined}
                    aria-describedby={dateValidationError ? 'audit-date-error' : undefined}
                    onChange={(e) => {
                      setDateValidationError('');
                      setInvalidDateField(null);
                      setDraftFilters((prev) => ({ ...prev, through: e.target.value }));
                    }}
                  />
                </div>
                {dateValidationError ? (
                  <p id="audit-date-error" className="admin-error admin-audit-date-error" role="alert">
                    {dateValidationError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="admin-audit-filter-actions">
            <button type="submit" className="admin-btn" disabled={loading}>
              Apply filters
            </button>
            <button type="button" className="admin-btn admin-btn-secondary" disabled={loading} onClick={handleClearFilters}>
              Clear filters
            </button>
          </div>
        </div>

        {(hasUnappliedEdits || dateValidationError) && (
          <p className="admin-muted admin-audit-applied-summary">
            Showing applied filters: {appliedSummaryText}
          </p>
        )}
      </form>

      <section className="admin-audit-results" aria-labelledby="audit-records-heading" aria-busy={loading}>
        <div className="admin-audit-results-header">
          <div>
            <h2 id="audit-records-heading" ref={resultsHeadingRef} tabIndex={-1}>
              Audit records
            </h2>
            <p className="admin-muted admin-audit-cues">
              Newest first · Display time zone: {displayTimeZone}
            </p>
          </div>
          {!loading && !readError && !expiredCursorState && items.length > 0 ? (
            <p className="admin-muted admin-audit-page-count">
              {items.length} {items.length === 1 ? 'record' : 'records'} on this page
            </p>
          ) : null}
        </div>

        <p className="admin-status" role="status" aria-live="polite">
          {loading ? 'Loading audit records…' : announcement}
        </p>

        {readError ? (
          <div className="admin-panel" role="alert">
            <p className="admin-error">{readError}</p>
            <div className="admin-actions">
              <button
                type="button"
                className="admin-btn"
                disabled={loading || retryWaitSeconds > 0}
                onClick={handleRetry}
              >
                {retryWaitSeconds > 0 ? `Retry (${retryWaitSeconds}s)` : 'Retry'}
              </button>
            </div>
          </div>
        ) : null}

        {loading ? (
          <div className="admin-table-wrap" aria-hidden="true">
            <table className="admin-table admin-audit-table admin-audit-skeleton-table">
              <thead>
                <tr>
                  <th scope="col">Timestamp</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Action</th>
                  <th scope="col">Target reference</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {[0, 1, 2, 3].map((idx) => (
                  <tr key={idx}>
                    <td><span className="admin-audit-skeleton-bar" /></td>
                    <td><span className="admin-audit-skeleton-bar" /></td>
                    <td><span className="admin-audit-skeleton-bar" /></td>
                    <td><span className="admin-audit-skeleton-bar" /></td>
                    <td><span className="admin-audit-skeleton-bar admin-audit-skeleton-short" /></td>
                    <td><span className="admin-audit-skeleton-bar admin-audit-skeleton-short" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : expiredCursorState ? (
          <div className="admin-panel" role="status">
            <p>Older records are no longer available in this view.</p>
            <div className="admin-actions">
              <button type="button" className="admin-btn" onClick={handleReturnToNewest}>
                Return to newest records
              </button>
            </div>
          </div>
        ) : !readError && hasLoadedOnce && items.length === 0 ? (
          <div className="admin-panel">
            {appliedIsFiltered ? (
              <>
                <p>No audit records match these filters.</p>
                <div className="admin-actions">
                  <button type="button" className="admin-btn admin-btn-secondary" onClick={handleClearFilters}>
                    Clear filters
                  </button>
                </div>
              </>
            ) : (
              <p>No audit activity in the last 90 days.</p>
            )}
          </div>
        ) : items.length > 0 ? (
          <div ref={tableWrapRef} className="admin-table-wrap">
            <table className="admin-table admin-audit-table">
              <caption>
                Audit records ({displayTimeZone}, newest first)
              </caption>
              <thead>
                <tr>
                  <th scope="col">Timestamp</th>
                  <th scope="col">Actor</th>
                  <th scope="col">Action</th>
                  <th scope="col">Target reference</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item, idx) => {
                  const rowKey = `${item.at}:${item.actorId}:${item.action}:${item.requestId}:${idx}`;
                  const detailId = `audit-detail-${idx}`;
                  const isOpen = expandedKey === rowKey;
                  const hasDetails = Boolean(item.reasonCode) || Boolean(item.requestId);
                  const badge = OUTCOME_BADGE[item.outcome];
                  const actionLabel = actionLabelMap.get(item.action) ?? item.action;
                  const formattedTs = formatAuditTimestamp(item.at, displayTimeZone);
                  return (
                    <Fragment key={rowKey}>
                      <tr>
                        <td data-label="Timestamp" className="admin-audit-ts">
                          <time dateTime={item.at}>{formattedTs}</time>
                        </td>
                        <td data-label="Actor" className="admin-audit-actor">
                          <code>{item.actorId}</code>
                        </td>
                        <td data-label="Action" className="admin-audit-action">
                          {actionLabel}
                        </td>
                        <td data-label="Target reference" className="admin-audit-target">
                          {item.targetReference ? (
                            <code>{item.targetReference}</code>
                          ) : (
                            <span className="admin-muted">No target shown</span>
                          )}
                        </td>
                        <td data-label="Outcome" className="admin-audit-outcome">
                          <span className={`admin-status-badge ${badge.toneClass}`}>
                            <span aria-hidden="true">{badge.icon}</span> {badge.label}
                          </span>
                        </td>
                        <td data-label="Details" className="admin-audit-details-cell">
                          {hasDetails ? (
                            <button
                              type="button"
                              className="admin-btn admin-btn-secondary admin-audit-details-btn"
                              aria-expanded={isOpen}
                              aria-controls={detailId}
                              aria-label={`Details for ${actionLabel} at ${formattedTs}`}
                              onClick={() => setExpandedKey((prev) => (prev === rowKey ? null : rowKey))}
                            >
                              Details
                            </button>
                          ) : (
                            <span className="admin-muted" aria-hidden="true">
                              —
                            </span>
                          )}
                        </td>
                      </tr>
                      {hasDetails && isOpen ? (
                        <tr className="admin-audit-detail-row">
                          <td colSpan={6} id={detailId}>
                            <AuditDetailContent item={item} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {!loading && (items.length > 0 || cursorStack.length > 0) && !expiredCursorState ? (
          <nav className="admin-audit-pagination" aria-label="Audit pagination">
            <button
              type="button"
              className="admin-btn admin-btn-secondary"
              disabled={loading || cursorStack.length === 0}
              onClick={handleNewerPage}
            >
              Newer records
            </button>
            <button
              type="button"
              className="admin-btn admin-btn-secondary"
              disabled={loading || nextCursor === null}
              onClick={handleOlderPage}
            >
              Older records
            </button>
          </nav>
        ) : null}
      </section>
    </div>
  );
}
