---
title: 'Issue 77: Private session and incident review'
type: 'feature'
created: '2026-12-03'
status: 'in-review'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'a67d293a8cffb0a7b5a0f8f6ed4f8c33981c0fc5'
context:
  - '{project-root}/docs/API.md'
  - '{project-root}/docs/ARCHITECTURE.md'
  - '{project-root}/docs/TRD.md'
  - '{project-root}/docs/design/screens/D05-SHAPE.md'
  - '{project-root}/docs/design/screens/D06-SHAPE.md'
  - '{project-root}/docs/design/screens/D07-SHAPE.md'
  - '{project-root}/docs/design/screens/D08-SHAPE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** A driver cannot yet reopen a ready session from D06 and inspect its durable timeline and selected incident in D07/D08 while another session is syncing.

**Approach:** Implement the DAT-04 D06 → D05/D07 → D08 journey, preserving owner authorization, session state meanings, original event spans, accessible return focus, and available evidence when optional sources are absent.

**Data boundary decision (human-selected):** D07/D08 read and decrypt only the current driver's matching encrypted IndexedDB records. Do not add a server event-read route. If those local records or their key are absent, show truthful unavailable evidence while retaining any authorized session status.

## Boundaries & Constraints

**Always:** Follow the approved D05–D08 briefs; keep private access owner-scoped and reauthorized; preserve encrypted record handling; distinguish actual evidence from unavailable or unsupplied data; keep full-session metrics independent of zoom; use synthetic fixtures only.

**Never:** Implement clip capture/playback, EME-03 dispatch, ANA-02 calculations, production key custody, or hosted qualification. Do not expose private content for stale links or across account changes.

</frozen-after-approval>

## Code Map

- `web/app/account/session-history.tsx` owns D06 paging, row routes, and ephemeral return state. It currently requests 20 rows, saves cursor/row IDs/offset by account and Clerk session, and focuses the restored row or results heading.
- `web/app/account/session-contract.ts` strictly parses session pages and statuses and builds D05/session links.
- `web/app/account/private-store.ts` stores owner-scoped IndexedDB ciphertext and wrapped keys, encrypts on enqueue, and clears data on access changes; it has no record-decryption read method.
- `web/app/account/account-gate.tsx` reauthorizes private destinations and keeps session reads scoped to the current identity; D05 is `SessionSummary`, and D07 is not implemented.
- `server/fixture/sessions.py` and `server/fixture/accounts.py` provide owner-scoped session status and a newest-first `(startedAt, sessionId)` cursor; the list defaults to 20 and has no timeline/incident handlers.
- `server/fixture/sync.py` stores opaque encrypted payloads. `0012_phase_2_records.py` already allows incident, warning, and acknowledgment item kinds.
- `web/tests/mon-01.spec.ts`, `web/tests/mon-05.spec.ts`, and `server/tests/test_sessions.py` cover D06 restoration, authenticated session/sync behavior, and durable owner-scoped test state.
- `docs/API.md` §7/§18, `docs/IMPLEMENTATION_GUIDE.md` Phase 3, `docs/SCREENS.md` D05–D08, `docs/TRD.md` §2, and the approved screen briefs govern contracts and behavior. The parent issue's testing decision confirms the two-driver authenticated browser/API/database seam.

## Tasks & Acceptance

**Execution:**
- [x] `web/app/account/session-history.tsx`, `web/app/account/session-contract.ts`, and `web/app/account/account-gate.tsx` — implement the D06 row/status/detail routing, 25-row stable paging, and identity-safe Back restoration.
- [x] `web/app/account/session-detail.tsx` and `web/app/account/private-store.ts` — implement D07/D08 from the approved historical-event read boundary, including timeline zoom, original spans, warnings, pauses, selection, and truthful missing-source states.
- [x] `server/fixture/sessions.py`, `server/fixture/accounts.py`, and `server/tests/test_sessions.py` — set the approved 25-row default and verify stable, owner-scoped session pagination; do not add an event-read route.
- [x] `web/tests/mon-01.spec.ts` and a focused session-detail journey — test each observable behavior through the confirmed browser seam.
- [x] `docs/API.md` and the affected screen brief — persist the resolved list/filter, pagination, and restoration contract.

**Acceptance Criteria:**
- Given a newer session is syncing and an older one is ready, when the driver opens Sessions, then status opens D05 and ready review opens D07 with selection opening D08.
- Given equal session timestamps across pages, when the driver pages or returns, then ordering is stable by session ID and the authorized cursor, row position, and focus are restored.
- Given a session crosses local midnight, has both pause causes, overlapping detections, and a combined warning, when reviewed, then elapsed positions, original spans, identity, and warning evidence remain correct.
- Given timeline zoom changes, when the detail is reviewed, then full-session metrics do not change.
- Given a row disappears or account B opens a stale link, when Back or access occurs, then focus falls back safely and no private content is exposed.
- Given first-use, partial-sync, interrupted, empty, unavailable, or missing optional evidence, when shown, then state meanings remain truthful and independent evidence remains visible.
- Given keyboard, assistive technology, 320 CSS px, or 200% zoom use, when navigating list/detail/Back, then actions remain operable, announced, readable, and focus is restored.

## Implementation Notes

No irreversible data mutation or deployment is planned. The confirmed primary test seam is the issue #75 two-driver browser journey with authenticated API and durable database state; rare presentation-only states may use browser mocks. Hosted/device qualification remains pending unless independently evidenced.

## Design Notes

The current approved D06 brief presents no history filter controls, so the planned UI scope is the full eligible history. The D06 brief proposes a default page of 25; API §18 still marks pagination approval pending. The issue's requested 1–50 limit and `(startedAt, sessionId)` ordering will be recorded in the owning contract after resolving the event-read boundary.

## Verification

**Commands:**
- `uv run --project server pytest server/tests/test_sessions.py` — expected: all session contract tests pass.
- `npm run test:e2e -- tests/mon-01.spec.ts` — expected: D06 restoration and session-detail journeys pass with the configured local fixture.
- `npm run typecheck` — expected: no TypeScript errors.
- `npm run lint` — expected: no lint errors.
- `npm run build` — expected: production build succeeds.
