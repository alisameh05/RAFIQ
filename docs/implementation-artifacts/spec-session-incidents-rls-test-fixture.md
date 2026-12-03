---
title: "Use the API boundary for clip incident test fixtures"
type: bugfix
created: '2026-12-03'
status: done
route: oneshot
review_loop_iteration: 0
context:
  - '{project-root}/AGENTS.md'
  - '{project-root}/docs/TRD.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Clip tests insert `session_incidents` rows directly using the restricted API database role, causing RLS failures in CI. The direct inserts also bypass the application’s normal owner-context and incident-category handling.

**Approach:** Seed incidents through the authenticated session incident-registration endpoint in the shared test helper. Keep production RLS policies and unrelated files unchanged.

</frozen-after-approval>

## Implementation Notes

- Updated `server/tests/test_clips.py` to seed incidents through the authenticated session incident-registration endpoint rather than direct SQL using the restricted `rafiq_api` role. This exercises the production owner-context/RLS boundary and supplies the selected `drowsiness` category required by clip registration.
- Reused one test helper for both incident-seeding cases and removed the unrelated `rafiq.fixture_owner` setting from the negative case. Production migrations and RLS policies are unchanged.
- `cd server && .venv/bin/python -m compileall -q tests/test_clips.py` passed. A database-free `validate_webm` smoke check passed.
- `cd server && PYTHONPATH=. .venv/bin/python -m pytest -p no:cacheprovider tests/test_clips.py` could not execute because `RAFIQ_API_DATABASE_URL` is unset. The full command collected all 74 tests but stopped with 42 fixture setup errors for the same missing URL; the remaining 32 tests passed. Docker and local PostgreSQL server tools are unavailable, so fixture-backed validation must run in CI.

## Review Triage Log

- **Resolved:** The artifact state now reflects completion and records the change and verification limitation.
- **Resolved:** Implementation notes document that the API boundary sets the transaction-local owner context and that production RLS remains unchanged.
- **Resolved:** Both the consent setup and incident registration now use the shared `CLIP_BEHAVIOR` constant, avoiding a silent mismatch if the test behavior changes.
