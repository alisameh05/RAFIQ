---
title: "Bind the incident registration handler"
type: bugfix
created: '2026-12-03'
status: done
route: oneshot
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `PUT /api/v1/sessions/{session_id}/incidents/{incident_id}` calls `register_incident` without that function being defined or imported in `fixture/accounts.py`.

**Approach:** Import the existing `register_incident` implementation from `fixture.clips` so the endpoint can register session-owned incidents through its authenticated database transaction.

</frozen-after-approval>

## Implementation Notes

- Imported the existing `register_incident` implementation from `fixture.clips` into `fixture/accounts.py`; the route's authenticated transaction and owner checks are unchanged.
- The `PUT /api/v1/sessions/{session_id}/incidents/{incident_id}` handler at `fixture/accounts.py` now resolves its called function from the module namespace.
- `cd server && .venv/bin/python -m compileall -q fixture/accounts.py` passed.
- `cd server && PYTHONPATH=. .venv/bin/python -c "from fixture.accounts import create_account_app, register_incident; from fixture.clips import register_incident as clip_register_incident; assert register_incident is clip_register_incident"` passed.
- `cd server && PYTHONPATH=.:tests .venv/bin/python -m pytest -p no:cacheprovider tests/test_clips.py` collected four tests but fixture setup could not run because `RAFIQ_API_DATABASE_URL` is unset. The database-backed endpoint behavior remains to be verified in CI.

## Review Triage Log

- **Resolved:** The review requested a reproducible import check. The exact command and successful outcome are recorded above; it imports the handler's binding and verifies it is the existing clips implementation.
- **Resolved:** The review noted that integration execution remains blocked. The spec now states explicitly that route behavior is pending CI because the fixture database URL is unavailable.
- **Resolved:** The route path and its binding are named explicitly above.
- **Rejected (false):** The import line was described as over 100 characters; it is wrapped over multiple lines and each line is under 100 characters.
- **Resolved:** The test note identifies the specific missing `RAFIQ_API_DATABASE_URL`; it no longer claims Docker/PostgreSQL are the only blocker.
