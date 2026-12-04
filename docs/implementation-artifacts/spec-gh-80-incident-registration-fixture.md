---
title: "Repair MON-04 incident registration fixture"
type: bugfix
created: '2026-12-03'
status: done
route: oneshot
review_loop_iteration: 1
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The MON-04 Playwright fixture rejects the valid incident-registration request emitted on escalation. That aborts the local fixture flow before the passive countdown behavior can be verified.

**Approach:** Model the registered incident endpoint in the test's HTTP boundary fixture, retain strict handling of unexpected requests, and assert that escalation registers the expected session and behavior without changing production warning or emergency behavior.

</frozen-after-approval>

## Implementation Notes

- Root cause: the MON-04 API fixture rejected valid `PUT /sessions/{sessionId}/incidents/{incidentId}` traffic because its accepted session paths covered only sync, finalization and analytics.
- Updated `web/tests/mon-01.spec.ts` to model session-owned incident registration at the HTTP boundary and assert the escalation registers the expected session and `drowsiness` behavior.
- The regression test was observed failing before the fixture handler was added; the handler and stronger assertions then passed.
- No production warning, emergency, migration or ownership behavior changed.
- Verified `cd web && RAFIQ_LANDING_LOCAL=1 RAFIQ_BROWSER_CHANNEL=chrome npm run test:e2e -- mon-01.spec.ts mon-04.spec.ts --workers=2` (32 passed), plus the exact MON-04 test repeated three times (3 passed).
- Verified `cd web && npm run typecheck && npm run lint` (both passed).
- Verified `cd server && PYTHONPATH=. .venv/bin/python -m pytest tests/test_database_config.py tests/test_callback.py tests/test_identity.py tests/test_r_benchmark_score.py tests/test_r_session_summary.py tests/test_render.py tests/test_serve.py tests/test_storage.py` (32 passed), and `cd server && .venv/bin/python -m compileall -q fixture tests migrations` (passed).
- Verified `cd server && .venv/bin/python -m alembic heads && .venv/bin/python -m alembic history --verbose` (one linear head at `0013_clips`, parent `0012_phase_2_records`) and `git diff --check && git diff --cached --check` (passed).
- An earlier broad 83-test fixture browser run had one unrelated D20 select-keyboard failure under local macOS Chrome; the final focused MON-01/MON-04 set passed. Docker-backed fixture tests could not run because Docker is unavailable.

## Review Triage

- **Resolved:** The review confirmed the change is limited to the fixture's valid incident-registration request and keeps unknown requests strict. The MON-04 assertions now verify the registered session, canonical incident ID, and `drowsiness` behavior.
- **Not part of this CI fix:** Review of the broader Ticket #76 branch identified existing clip-path work still requiring implementation or evidence: pre-event context capture; durable reload/driver-switch qualification; terminal expiry handling; atomic quota races; lost-ack/conflict/orphan-cleanup outcomes; and the hosted store/key-custody and device qualification evidence. It also flagged that retries omitting behavior categories can clear previously registered categories. These findings are recorded as remaining Ticket #76 work and were not altered in this fixture-only fix.
- **Judgement calls:** Suggested data-context bundling and centralizing clip limits were not taken up because they are unrelated refactors for this bug fix.
- **Scope note:** The branch review also flagged non-clip Phase 2/vision/R changes in the branch delta. No upstream or unrelated branch work was removed as part of this CI repair.

This artifact is complete for the MON-04 CI regression only; it does not claim that all Ticket #76 acceptance criteria or hosted qualification have passed.
