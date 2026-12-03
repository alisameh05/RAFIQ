---
title: "Repair clip incident RLS grant and 404 test payload"
type: bugfix
created: '2026-12-03'
status: done
route: oneshot
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Incident upsert retries fail because `rafiq_api` lacks `UPDATE` on `session_incidents`. The negative clip test must keep valid `ClipRegister` input so it reaches the intended missing-incident response.

**Approach:** Add the narrowly-scoped `UPDATE` grant in the clips migration and align the negative test with the existing six-field `ClipRegister` API contract. `sessionId` is deliberately omitted: the schema and API specification do not accept it; the server resolves session ownership from the incident.

</frozen-after-approval>

## Implementation Notes

- Updated `0013_clips` to grant `UPDATE` alongside `SELECT, INSERT` on `session_incidents`. The existing RLS policy remains unchanged; no separate role-grant script overrides table-level permissions.
- Renamed the negative test to match its actual behavior and made the body variable explicit. The test sends the six required `ClipRegister` fields for an unknown incident and asserts the exact 404 `resource_unavailable` result, showing request validation succeeds before ownership lookup.
- The upload scenario registers the same incident twice through the API, exercising the `ON CONFLICT DO UPDATE` permission path.
- `sessionId` is intentionally not added: `ClipRegister` uses the incident as the parent reference, derives session ownership server-side, forbids extra fields, and the published API schema lists the same six fields. This preserves the existing contract.
- `cd server && .venv/bin/python -m compileall -q fixture tests migrations` passed.
- The negative test JSON was checked with `ClipRegister.model_validate_json(...)` and validates against the strict request model.
- `cd server && .venv/bin/python -m alembic heads && .venv/bin/python -m alembic history --verbose` passed with a single linear head at `0013_clips`.
- `cd server && PYTHONPATH=.:tests .venv/bin/python -m pytest -p no:cacheprovider tests/test_clips.py` collected the tests but could not set up DB-backed fixtures because `RAFIQ_API_DATABASE_URL` is not set. Database-backed verification remains pending in CI.
- Attempting offline Alembic SQL generation was blocked by `migrations/env.py`, which requires the dedicated local migration connection; no database URL is available in this environment.

## Review Triage Log

- **Resolved:** Added a repeated incident registration in the clip upload scenario to execute the conflict-update path and verify the new table grant under fixture CI.
- **Resolved:** The missing-incident test now asserts `resource_unavailable` in addition to status 404, distinguishing the intended owner lookup failure from unrelated 404s.
- **Resolved:** The implementation record states that database-backed verification is pending because the fixture database URL is unavailable; `done` describes the scoped code change, not completion of hosted verification.
- **Resolved:** Clarified that the request body was already valid for the published six-field contract; the test was renamed and its expected error code strengthened. `sessionId` remains omitted because it is not part of `ClipRegister`.
- **Deferred verification:** Generated migration SQL and actual PostgreSQL RLS/update behavior require the configured fixture DB and remain for CI.
