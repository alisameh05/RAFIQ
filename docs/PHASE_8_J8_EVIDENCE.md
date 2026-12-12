# Phase 8 local J8 evidence

11 December 2026 (Cairo) · [Issue #172](https://github.com/alisameh05/RAFIQ/issues/172) under [#164](https://github.com/alisameh05/RAFIQ/issues/164) · J8 local exit · FR-02 / AC-02, FR-08 / AC-08, FR-20 / AC-20, FR-22 / AC-22, NFR-04, NFR-05 · M01, M06, M09, M10 · A01–A09, P07.

## Candidate and configuration

- **Candidate branch:** `feature/172-verify-j8-a11y-isolation` based on `master` (`4959e27`, PR [#181](https://github.com/alisameh05/RAFIQ/pull/181)).
- **Environments:**
  - **Local Windows 11 workstation:** Node `v24.20.0`, npm `11.19.0`, Next.js `16.4.6`, Playwright `1.65.1`, Python `3.15.2` (syntax verification only; Docker, PostgreSQL, and R containers run in CI).
  - **CI full-stack fixture (`ubuntu-24.04`):** Docker Compose stack in [`.github/workflows/local-fixture.yml`](../.github/workflows/local-fixture.yml) running PostgreSQL `17.12` at Alembic head `0034_admin_audit` (least-privilege runtime roles `rafiq_api`, `rafiq_migrate`, `rafiq_worker`, `rafiq_callback`, `rafiq_admin_auth`, `rafiq_admin_support`, and `rafiq_admin_metrics` with row-level security), FastAPI, Python `3.14.10`, R `4.6.2` (`adoption.R`, `adoption-v1`), Next.js `16.4.6`, `mcp_local`, and Playwright `1.65.1`.
- **Synthetic fixtures and identifiers (no secrets or real driver data):**
  - **Admin Owner (`j8-rana`):** `rana.j8@example.net` (bootstrapped into `enrollmentRequired` via [`admin_operator.py`](../server/fixture/admin_operator.py)).
  - **Admin Staff (`j8-omar`):** `omar.j8@example.net` (invited via A08 with `accountSupport` + `suspension`).
  - **Public/social non-admin drivers (`j8-wrong`, `j8-nour`, `j8-unverified`):** `wrong.j8@example.net`, `nour.j8@example.net` (admitted driver with session, emergency contact, active `chatgpt` [`LocalTestChatAdapter`](../server/fixture/chat_adapters.py) consent, and `mcp_local` `driving:read` + `reports:author` grants), and `unverified.j8@example.net`.
  - **Versions:** `controlled-use-1`, `adoption-v1`, `chat-disclosure-1`.

## Expected and observed boundaries

| Acceptance boundary | Expected | Verification coverage (local & CI-wired) |
| --- | --- | --- |
| Full multi-actor J8 storyline (`A01`–`A09`, `P07`) | Owner Rana enrolls TOTP (`A01`→`A02`), inspects fresh/stale/outage/zero health and email delivery (`A04`), checks read-only readiness (`A05`) returning with range and focus preserved, reviews R-validated Adoption including `< 10` suppression and expired totals (`A06`), invites Omar (`A08`), Omar redeems bound invite and enrolls (`A01`→`A02`→`A07`), runs unmatched/exact lookup and rate-limited recovery message (`A07`), suspends Nour during offline monitoring/chat/MCP state (`P07`, active offline warning continuity, restore-drill enforcement), reinstates Nour (requiring fresh sign-in and fresh MCP consent), and Rana inspects `A09` Audit, tests `A03` recovery, Owner reset, last-Owner protection, and immediate live cross-tab revocation. | Mocked UI specs [`admin-entry-mfa.spec.ts`](../web/tests/admin-entry-mfa.spec.ts) through [`admin-audit.spec.ts`](../web/tests/admin-audit.spec.ts) passed locally (`18 passed`); durable full-stack [`j8-local.spec.ts`](../web/tests/j8-local.spec.ts) against [`dat04_browser_api.py`](../server/tests/dat04_browser_api.py) + [`test_accounts.py`](../server/tests/test_accounts.py) is wired into CI (`RAFIQ CI gate` / `local-fixture.yml`, awaiting PR gate run). |
| Negative isolation (HTTP and PostgreSQL roles) | `rafiq_admin_auth`, `rafiq_admin_support`, and `rafiq_admin_metrics` have zero direct SQL read/write access to driver sessions, items/observations, clips, emergency contacts, precise locations, chat, analytics, or release-gate writes; Owner/Staff cannot read driver data, impersonate (`act` claim), issue MCP grants, send emergency alerts, delete driver accounts, or mutate release gates; public/social drivers are denied on all `/api/v1/admin/*` routes. | Implemented in [`test_admin_j8_verification.py`](../server/tests/test_admin_j8_verification.py) (`test_j8_negative_isolation_http_and_postgres_roles`), [`test_admin_metrics.py`](../server/tests/test_admin_metrics.py), [`test_admin_account_support.py`](../server/tests/test_admin_account_support.py), [`test_admin_account_lifecycle.py`](../server/tests/test_admin_account_lifecycle.py), and [`test_admin_audit.py`](../server/tests/test_admin_audit.py); wired into `worker-test` in CI (`local-fixture.yml`, awaiting PR gate run). |
| FR-22 metrics, R adoption, and operator CLI drills | Duplicate job/completion sync and callback deduplication, overlapping ranges, 7-day cohort boundary, in-progress vs complete cohorts, late completion, 30/31 daily-to-weekly boundary, `< 10` and complementary suppression, deleted-input scrubbing, and post-expiry unavailable totals with retained anonymous buckets; `admin_operator` CLI drills (`bootstrap-owner`, `recover-last-owner`, `purge-audit`) and `lifecycle_operator` restore replay applying suspension and revocations before reopening reads. | Implemented in [`test_admin_j8_verification.py`](../server/tests/test_admin_j8_verification.py), [`test_admin_adoption_r.py`](../server/tests/test_admin_adoption_r.py), [`test_admin_adoption_api.py`](../server/tests/test_admin_adoption_api.py), and [`test_admin_recovery_staff.py`](../server/tests/test_admin_recovery_staff.py); wired into `worker-test` in CI (`local-fixture.yml`, awaiting PR gate run). |
| NFR-04 accessibility floor across `A01`–`A09` and `P07` | Keyboard-only traversal, modal focus traps and focus restoration, single-tabbable 6-slot OTP control, keyboard chart arrow navigation with accessible data tables (`A04`, `A06`), non-color status text, concise `role="status"` announcements, `1440`/`1024`/`390`/`320` CSS px reflow with zero horizontal overflow at `200%` zoom, and `prefers-reduced-motion: reduce` bypassing `A01-C01`, `A05-C02`, `A08-C05`, and `A09` detail fades while keeping access-loss clearing instantaneous. | Verified locally across all 18 admin Playwright tests (`admin-entry-mfa.spec.ts`–`admin-audit.spec.ts`); full-stack NFR-04 test in [`j8-local.spec.ts`](../web/tests/j8-local.spec.ts) wired into CI (`local-fixture.yml`, awaiting PR gate run). |

## Verification runs

- **Local workstation checks (Windows 11, 11 December 2026):**
  - `python -m py_compile server/fixture/accounts.py server/tests/test_accounts.py server/tests/dat04_browser_api.py server/tests/test_admin_j8_verification.py`: pass.
  - `npm.cmd --prefix web run typecheck` (`tsc --noEmit`): pass.
  - `npm.cmd --prefix web run lint` (`eslint .`): pass.
  - `npm.cmd --prefix web run build` (`verify:vision` + `next build`): pass.
  - `$env:RAFIQ_LANDING_LOCAL = '1'; npm.cmd --prefix web run test:e2e -- admin-entry-mfa.spec.ts admin-recovery-staff.spec.ts admin-health-readiness.spec.ts admin-adoption.spec.ts admin-account-support.spec.ts admin-account-lifecycle.spec.ts admin-audit.spec.ts j8-local.spec.ts --workers=2 --reporter=line`: `18 passed`, `2 skipped` (`j8-local.spec.ts` skips when `RAFIQ_DAT04_BROWSER_API` is unset and executes in CI against the live Docker/PostgreSQL/R stack).
- **CI full-stack fixture (`.github/workflows/local-fixture.yml`):**
  - Wired `test_admin_j8_verification.py` (via `worker-test`) and `j8-local.spec.ts --workers=1` into [`local-fixture.yml`](../.github/workflows/local-fixture.yml) for PR gate execution (`RAFIQ CI gate`).

## Open hosted qualification items (`#173` -> `REL-04`)

- **Hosted J8 administration and zero-cost qualification (`#173`, status: `Pending`):**
  - Deployed Clerk Owner bootstrap, invited Staff identity verification, TOTP enrollment/recovery, zero-cost hosted support messaging delivery, deployed multi-role PostgreSQL isolation checks, and Ali Sameh release sign-off remain tracked under [#173](https://github.com/alisameh05/RAFIQ/issues/173) before public self-service opens in `REL-04`.
