# Phase 7 local J7 evidence

10 December 2026 (Cairo) · [Issue #154](https://github.com/alisameh05/RAFIQ/issues/154) under [#149](https://github.com/alisameh05/RAFIQ/issues/149) · CHT-01 / CHT-02 local exit · FR-02 / AC-02, FR-21 / AC-21, NFR-04, NFR-05 · J7 · D23, D25, D26.

## Candidate and configuration

- **Candidate branch:** `feature/154-local-j7-a11y` based on `master` (`960a18e`, PR [#160](https://github.com/alisameh05/RAFIQ/pull/160)), PR [#161](https://github.com/alisameh05/RAFIQ/pull/161).
- **Environments:**
  - **Local Windows 11 workstation:** Node `v24.20.0`, npm `11.19.0`, Next.js `16.4.6`, Playwright `1.65.1` (Chromium `1255`), Python `3.15.2` (syntax check only; Docker, PostgreSQL, and R containers are unavailable on this Windows host).
  - **CI full-stack fixture (`ubuntu-24.04`):** Docker Compose stack in [`.github/workflows/local-fixture.yml`](../.github/workflows/local-fixture.yml) running PostgreSQL `17.12` at Alembic head `0027_chat_lifecycle_recovery` (with `rafiq_api`, `rafiq_migrate`, `rafiq_worker`, and `rafiq_callback` runtime roles + RLS), FastAPI `0.165.0`, Python `3.14.10`, R `4.6.2` (`session-summary-v1`), Next.js `16.4.6`, and Playwright `1.65.1`.
- **Synthetic fixtures and identifiers:**
  - **Chat provider adapter:** Isolated deterministic [`LocalTestChatAdapter`](../server/fixture/chat_adapters.py) (`adapter_kind = "local_test"`, `is_synthetic = True`; rejected outside `local-fixture` mode by [`resolve_chat_adapter`](../server/fixture/chat_adapters.py#L312-L318)).
  - **Disclosure versions tested:** `chat-disclosure-1` (default synthetic disclosure) and `chat-disclosure-2` (version-bump invalidation & re-consent check).
  - **Controlled-use & session versions:** `controlled-use-1`, `fixture-catalog-1`, `fixture-model-1`, `fixture-policy-1`, `session-summary-v1` (R worker analytics).
  - **Durable browser fixture drivers ([`dat04_browser_api.py`](../server/tests/dat04_browser_api.py)):**
    - `j7-signup`: fresh un-onboarded Clerk identity verifying onboarding completion while both `chatgpt` and `claude` are `notQualified` / `unavailable`.
    - `j7-a` (and `j7-a-reauth` sharing `j7-a`'s Clerk `sub` with a distinct `sid`): admitted driver with emergency contact (`j7-private-contact@example.net`), display name (`Synthetic J7 Driver`), four completed M03 sessions (`session1` with `EXCLUDED_RAW_SERIES_J7` measurement + drowsiness detection/incident/warning + uploaded WebM clip + R analytics, `session2` with R analytics, `sessionDelete`, and `sessionExpire`), and active `mcp_local` grants (`driving:read` and `reports:author`) for `RAFIQ Reference Client`.
    - `j7-b`: independent second admitted driver with completed M03/M06 session `sessionB` and independent `mcp_local` session.

## Expected and observed boundaries

| Acceptance boundary | Expected | Verification coverage |
| --- | --- | --- |
| Unqualified providers, signup, and MCP independence | Both `chatgpt` and `claude` default to `notQualified` / `unavailable`; public landing, sign-in, onboarding, and `driving:read` + `reports:author` MCP grants work cleanly; revoking/disconnecting chat never alters MCP grants and revoking an MCP grant never alters chat state. | Covered in [`test_chat_connections.py`](../server/tests/test_chat_connections.py), [`chat-connections.spec.ts`](../web/tests/chat-connections.spec.ts), and [`j7-local.spec.ts`](../web/tests/j7-local.spec.ts) against [`dat04_browser_api.py`](../server/tests/dat04_browser_api.py) + `mcp_local`. |
| Full J7 journey (`D23 → D25 → D26 → D23`) | Separate subscription linking (`POST /link` → single-use `state` → `POST /link/completion`) and explicit versioned consent (`PUT /consent`, including **Decline** and `409 disclosure_version_changed` on `chat-disclosure-2`); multi-turn Q&A with starter fill, follow-up history, clickable **Sessions used**, report-authoring boundary, **Close chat**, **Revoke sharing**, and **Disconnect**. | Covered in [`j7-local.spec.ts`](../web/tests/j7-local.spec.ts), [`chat-connections.spec.ts`](../web/tests/chat-connections.spec.ts), and [`temporary-chat.spec.ts`](../web/tests/temporary-chat.spec.ts). |
| PRD §8.8 outbound allowlist audit | Outbound `drivingContext` carries `allowlistVersion = "prd-8.8-v1"` with owner-only completed sessions (`sessionId`, `startedAt`, `endedAt`, `durationMs`, `coverage`, `incidentCount`, `behaviorCounts`, `validatedMetrics` with `unit` & `method`, `events` metadata, `limitations`). Excludes raw camera media, WebM clips/links, emergency contacts (`j7-private-contact@example.net`), display name, raw measurements (`EXCLUDED_RAW_SERIES_J7`), finished reports, and foreign driver (`j7-b`) sessions. | Verified by [`test_chat_conversations.py`](../server/tests/test_chat_conversations.py) and live `/fixture/j7/audit` inspection in [`j7-local.spec.ts`](../web/tests/j7-local.spec.ts). |
| Two-driver isolation, failure recovery, mid-flight suppression, and restore | Foreign `sessionIds` return `404 resource_unavailable`; cross-owner and wrong-session link callbacks return `400 link_state_invalid`; `502`/`504`/`429` (`Retry-After`)/`409 provider_connection_expired` map to distinct recovery flows; held sends cleared immediately on outage close, revoke, disconnect, sign-out, account switch, suspension, deletion, and source deletion/expiry; DAT-03 backup restore reapplies revokes/disconnects/deletions/suspensions before reopening M08; zero persisted transcripts and zero sensitive server log entries. | Verified by [`test_chat_conversations.py`](../server/tests/test_chat_conversations.py) (including `test_zero_sensitive_logging_across_turns_retries_invalidations_and_errors` and `test_chat_backup_restore_non_resurrection_with_dat03_lifecycle`) and [`j7-local.spec.ts`](../web/tests/j7-local.spec.ts). |
| NFR-04 accessibility, reflow, and reduced motion | Complete keyboard-only traversal (`Tab`/`Enter`/`Space`/`Escape`) across D23, D25, and D26; `role="alertdialog"` with initial focus on **Cancel** and focus restoration to opener/provider row; native `<details>`/`<summary>` focus preservation; focus movement to consent/confirmed heading on provider return; concise `role="status"` announcements; non-color status labels + cues (`✓`, `○`, `!`, `—`); zero horizontal scroll at `1440`, `1024`, `390`, `320` CSS px and `200%` zoom (`1440`, `1024`, `640`, `390`); `prefers-reduced-motion: reduce` skips D25-C02 (`chat-confirm-fade`) and D26-C03 (`chat-reply-fade`) animations immediately. | Verified locally in [`chat-connections.spec.ts`](../web/tests/chat-connections.spec.ts) & [`temporary-chat.spec.ts`](../web/tests/temporary-chat.spec.ts), and full-stack in [`j7-local.spec.ts`](../web/tests/j7-local.spec.ts). |

## Verification runs

- **Local workstation checks (Windows 11, 10 December 2026):**
  - `python -m py_compile server/tests/dat04_browser_api.py server/tests/test_chat_connections.py`: pass (`dat04_browser_api.py` re-checked cleanly after final edit on `f3a1232`).
  - `npm.cmd --prefix web run typecheck` (`tsc --noEmit`): pass (re-checked after final Playwright edit on `80077c1`).
  - `npm.cmd --prefix web run lint` (`eslint .`): pass (re-checked after final Playwright edit on `80077c1`).
  - `npm.cmd --prefix web run verify:vision` + `npm.cmd --prefix web run build`: pass (`11` vision assets + Next.js production build verified after `chat-connection-settings.tsx` update).
  - `$env:RAFIQ_LANDING_LOCAL = '1'; npm.cmd --prefix web run test:e2e -- chat-connections.spec.ts temporary-chat.spec.ts j7-local.spec.ts --reporter=line`: `9 passed (14.3s)`, `2 skipped` (`j7-local.spec.ts` skips when `RAFIQ_DAT04_BROWSER_API` is unset and executes against the full Docker/PostgreSQL/R stack in CI).
- **CI full-stack suite (`.github/workflows/local-fixture.yml`, run [`48580466190`](https://github.com/alisameh05/RAFIQ/actions/runs/48580466190) at revision `f3a1232`):**
  - `RAFIQ source`: pass (`10s`).
  - `RAFIQ dependency review`: pass (`9s`).
  - `Local fixture smoke / fixture`: pass (`14m42s`), including `worker-test` (`311 passed, 9 skipped, 3 warnings in 117.43s`), `mon-01`/`studio`/`what-if` against `dat04_browser_api.py` (`12 passed`), `j4-j5-local.spec.ts` (`2 passed`), and `j7-local.spec.ts --workers=1` (`2 passed (17.1s)` against live FastAPI M08, PostgreSQL `17.12` RLS, R `4.6.2`, `LocalTestChatAdapter`, and `mcp_local`).
  - `RAFIQ CI gate`: pass (`3s`).

## Open hosted qualification items (`CHT-03` / `CHT-04` -> `REL-04`)

- **`CHT-03` · ChatGPT hosted qualification (`IDN-07` / `REQ-09`, status: `Pending`):**
  - Hosted RAFIQ keeps `chatgpt` `notQualified` / `unavailable` (`HostedDisabledChatAdapter`) until OpenAI hosted partner/program eligibility, subscription-backed inference on eligible test accounts, approved production disclosure text/version, privacy controls, zero-project-cost confirmation, and live end-to-end `AC-21` evidence are recorded and approved by Ali Sameh. See the [hosted ChatGPT qualification record](PHASE_7_CHATGPT_QUALIFICATION.md).
- **`CHT-04` · Claude hosted qualification (`IDN-08` / `REQ-10`, status: `Pending`):**
  - Hosted RAFIQ keeps `claude` `notQualified` / `unavailable` because Anthropic’s current linked-billing model excludes consumer subscriptions for hosted third-party use; revisit only if an official consumer-subscription route becomes available with matching privacy and zero-cost verification.
- **Unresolved API / UI contract items tracked under [#149](https://github.com/alisameh05/RAFIQ/issues/149):**
  - Confirm provider-specific OAuth callback shape and credential rotation custody for live providers, align the `putChatConsent` response example in [`docs/API.md`](API.md), and confirm final approved copy/brand-asset permissions before live provider activation.
