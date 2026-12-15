'use client';

import { FaceScannerLoader, StaggerList } from '../pen';

import { motion, useReducedMotion } from 'motion/react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdminProblem,
  formatAdminUtc,
  isAdminMetricsAccessLoss,
  type AdminRequest,
  type ReleaseGate,
  type ReleaseReadinessResponse,
} from './admin-contract';

function isUsableEvidenceRef(ref: string): boolean {
  return ref.startsWith('https://') || ref.startsWith('/');
}

function gateStatusBadge(status: ReleaseGate['status']): { icon: string; label: string; toneClass: string } {
  switch (status) {
    case 'passed':
      return { icon: '✓', label: 'Passed', toneClass: 'admin-tone-ok' };
    case 'failed':
      return { icon: '✕', label: 'Failed', toneClass: 'admin-tone-error' };
    case 'pending':
    default:
      return { icon: '…', label: 'Pending', toneClass: 'admin-tone-warn' };
  }
}

function EvidenceDetailPanel({ detail }: { detail: string }) {
  const reducedMotion = useReducedMotion();
  if (reducedMotion) {
    return <div className="admin-readiness-detail">{detail}</div>;
  }
  return (
    <motion.div
      className="admin-readiness-detail"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.12, ease: 'easeOut' }}
    >
      {detail}
    </motion.div>
  );
}

export function AdminReleaseReadinessPanel({
  request,
  onRevoked,
  onAuthorityLost,
}: {
  request: AdminRequest;
  onRevoked: () => void;
  onAuthorityLost: () => void;
}) {
  const [gates, setGates] = useState<ReleaseGate[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const refreshBtnRef = useRef<HTMLButtonElement | null>(null);

  const clearState = useCallback(() => {
    abortRef.current?.abort();
    seqRef.current += 1;
    setGates(null);
    setExpanded({});
    setErrorMessage('');
    setLoading(false);
  }, []);

  const fetchReadiness = useCallback(
    async ({ userRequested = false }: { userRequested?: boolean } = {}) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = ++seqRef.current;

      const hadFocusInside = Boolean(
        typeof document !== 'undefined' && rootRef.current?.contains(document.activeElement),
      );
      const focusedGateId =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement.dataset.gateControl ?? null
          : null;

      try {
        const res = await request<ReleaseReadinessResponse>('/release-readiness', controller.signal);
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        setGates(res.data.gates);
        setErrorMessage('');
        setLoading(false);
        if (userRequested) {
          setLiveAnnouncement(`Release readiness refreshed. ${res.data.gates.length} gates loaded.`);
          if (hadFocusInside && focusedGateId) {
            const surviving = res.data.gates.some((g) => g.gateId === focusedGateId);
            if (!surviving) {
              window.requestAnimationFrame(() => {
                const fallbackControl = rootRef.current?.querySelector<HTMLElement>('[data-gate-control]');
                (fallbackControl ?? refreshBtnRef.current)?.focus();
              });
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          clearState();
          if (err.code === 'staff_access_revoked') onRevoked();
          else onAuthorityLost();
          return;
        }
        setLoading(false);
        setErrorMessage(err instanceof AdminProblem ? err.title : 'Couldn’t load release gates');
        if (userRequested) {
          setLiveAnnouncement('Couldn’t load release gates.');
        }
      }
    },
    [clearState, onAuthorityLost, onRevoked, request],
  );

  const loadReadiness = useCallback(
    (opts: { userRequested?: boolean } = {}) => {
      setLoading(true);
      setErrorMessage('');
      void fetchReadiness(opts);
    },
    [fetchReadiness],
  );

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    const reqId = ++seqRef.current;

    void (async () => {
      try {
        const res = await request<ReleaseReadinessResponse>('/release-readiness', controller.signal);
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        setGates(res.data.gates);
        setErrorMessage('');
        setLoading(false);
      } catch (err) {
        if (controller.signal.aborted || reqId !== seqRef.current) return;
        if (isAdminMetricsAccessLoss(err)) {
          clearState();
          if (err.code === 'staff_access_revoked') onRevoked();
          else onAuthorityLost();
          return;
        }
        setLoading(false);
        setErrorMessage(err instanceof AdminProblem ? err.title : 'Couldn’t load release gates');
      }
    })();

    return () => {
      controller.abort();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = useMemo(() => {
    let passed = 0;
    let failed = 0;
    let pending = 0;
    for (const g of gates ?? []) {
      if (g.status === 'passed') passed += 1;
      else if (g.status === 'failed') failed += 1;
      else pending += 1;
    }
    return { passed, failed, pending };
  }, [gates]);

  return (
    <div ref={rootRef} className="admin-readiness-root">
      <div className="admin-readiness-top">
        <button
          ref={refreshBtnRef}
          type="button"
          className="admin-btn admin-btn-secondary"
          onClick={() => void loadReadiness({ userRequested: true })}
          disabled={loading}
        >
          Refresh
        </button>
      </div>

      <p className="admin-status" role="status" aria-live="polite">
        {liveAnnouncement}
      </p>

      {loading && gates === null && (
        <p className="admin-status" role="status">
          <FaceScannerLoader label="Loading release gates…" />
        </p>
      )}

      {errorMessage && (
        <div className="admin-panel" role="alert">
          <p className="admin-error">Couldn’t load release gates</p>
          <div className="admin-actions">
            <button
              type="button"
              className="admin-btn"
              onClick={() => void loadReadiness({ userRequested: true })}
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {gates !== null && (
        <>
          {errorMessage && (
            <p className="admin-muted" role="status">
              Last loaded results
            </p>
          )}

          <GateStatusCounts counts={counts} />

          {gates.length === 0 ? (
            <p className="admin-muted">No release gates are available</p>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table admin-readiness-table">
                <caption>Release readiness gates (read-only)</caption>
                <thead>
                  <tr>
                    <th scope="col">Gate</th>
                    <th scope="col">Status</th>
                    <th scope="col">Last verified</th>
                    <th scope="col">Approved evidence</th>
                  </tr>
                </thead>
                <StaggerList table>
                  {gates.map((gate) => {
                    const badge = gateStatusBadge(gate.status);
                    const isOpen = Boolean(expanded[gate.gateId]);
                    const detailId = `gate-detail-${gate.gateId}`;
                    return (
                      <Fragment key={gate.gateId}>
                        <tr>
                          <td data-label="Gate">{gate.gateId}</td>
                          <td data-label="Status">
                            <span className={`admin-status-badge ${badge.toneClass}`}>
                              <span aria-hidden="true">{badge.icon}</span> {badge.label}
                            </span>
                          </td>
                          <td data-label="Last verified">
                            {gate.lastVerifiedAt ? formatAdminUtc(gate.lastVerifiedAt) : 'No verification date recorded'}
                          </td>
                          <td data-label="Approved evidence">
                            <div className="admin-evidence-cell">
                              {gate.evidenceReference === null ? (
                                <span>No approved evidence recorded</span>
                              ) : isUsableEvidenceRef(gate.evidenceReference) ? (
                                <a href={gate.evidenceReference} target="_blank" rel="noreferrer" data-gate-control={gate.gateId}>
                                  Evidence for {gate.gateId}
                                </a>
                              ) : (
                                <span>Evidence unavailable</span>
                              )}
                              {gate.supportingDetail ? (
                                <button
                                  type="button"
                                  className="admin-btn admin-btn-secondary"
                                  data-gate-control={gate.gateId}
                                  aria-expanded={isOpen}
                                  aria-controls={detailId}
                                  aria-label={`Evidence details for ${gate.gateId}`}
                                  onClick={() =>
                                    setExpanded((prev) => ({
                                      ...prev,
                                      [gate.gateId]: !prev[gate.gateId],
                                    }))
                                  }
                                >
                                  Evidence details
                                </button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                        {gate.supportingDetail && isOpen ? (
                          <tr className="admin-readiness-detail-row">
                            <td colSpan={4} id={detailId}>
                              <EvidenceDetailPanel detail={gate.supportingDetail} />
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </StaggerList>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function GateStatusCounts({ counts }: { counts: { passed: number; failed: number; pending: number } }) {
  return (
    <div className="admin-readiness-counts" aria-label="Gate status counts">
      <span className="admin-count-pill admin-tone-ok">
        Passed: <strong>{counts.passed}</strong>
      </span>
      <span className="admin-count-pill admin-tone-error">
        Failed: <strong>{counts.failed}</strong>
      </span>
      <span className="admin-count-pill admin-muted">
        Pending: <strong>{counts.pending}</strong>
      </span>
            </div>
  );
}
