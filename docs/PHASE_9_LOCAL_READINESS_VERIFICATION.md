# Phase 9 — Local Readiness Verification Record (`#187`)

This record captures privacy-safe local readiness verification for issue `#187` (parent spec `#183`) on the `local-live` and `local-fixture` configurations. All verification runs used synthetic accounts and synthetic payloads only; all temporary synthetic accounts, sessions, clips, grants, reports, and storage objects created during live checks were deleted at teardown. No credentials, API keys, Clerk user IDs, Supabase project references, personal contacts, or real camera recordings are stored here.

## 1. Unified Live MCP & `local-live` Runtime Topology

When started with `.\ops\local-live\start.ps1` (`compose.local-live.yaml` + local untracked `.env.local`), the local stack runs five containers against live Clerk dev, cloud Supabase PostgreSQL, Supabase private Storage, and Resend:

- `migrate`: applies Alembic migrations through revision `0038_admin_telemetry_writers`.
- `api` (`http://127.0.0.1:8000`): FastAPI backend serving `/api/v1/*`, OAuth metadata (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`), dynamic client registration (`POST /oauth/register`), D24 OAuth authorization (`/oauth/authorize`, `/oauth/token`), and Streamable HTTP `POST /mcp` backed by PostgreSQL RLS and `SECURITY DEFINER` routines.
- `worker`: claims finalized encrypted sessions, unwraps item payloads, and executes R (`r/session_summary.R`) analytics jobs.
- `report-worker`: claims MCP report jobs and renders matching WeasyPrint PDF and `python-docx` Word (`.docx`) artifacts stored in PostgreSQL for D18 downloads.
- `web` (`http://127.0.0.1:3000`): Next.js application serving driver onboarding, monitoring, analytics, D23 Connections + **Local MCP Client Gallery**, D24 consent recovery, and D17/D18 report review & exports.

Optional HTTPS dev tunnels (`cloudflared` or `ngrok`) are supported by setting `RAFIQ_MCP_PUBLIC_ORIGIN` in `.env.local` so OAuth metadata, resource binding, and the D23 Remote/Tunnel tab advertise the configured HTTPS origin alongside `http://127.0.0.1:8000`.

## 2. Live `local-live` Verification Summary (`J1–J8`)

Verified end-to-end against running `127.0.0.1:3000` and `127.0.0.1:8000` using disposable synthetic Clerk test users provisioned via Clerk Backend + Frontend dev-browser ticket auth and torn down via `DELETE /api/v1/account` and Clerk user deletion:

| Journey | Scope & Seam Verified | Observed Result |
| --- | --- | --- |
| **Health & Discovery** | Web `/healthz`, `/`, `/sign-in`, `/account/connections`, `/account/reports`; API `/internal/livez`, `/internal/readyz`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, unauth `/mcp` `401` challenge | Passed (`200` on web/discovery, `401 Bearer resource_metadata=...` on unauthenticated `POST /mcp`) |
| **J1 & J2** | Live Clerk session JWT auth (`azp=http://127.0.0.1:3000`), `GET /api/v1/account`, `PUT /api/v1/account/controlled-use`, `GET`/`PUT /api/v1/account/preferences` on cloud Supabase PostgreSQL | Passed (`200` responses, distinct driver accounts isolated) |
| **Browser Vision (`cpu-v1`)** | Automated Chromium Playwright checks (`web/scripts/local-live-e2e.mjs vision-upgrade.spec.ts` + `vision-upgrade.spec.ts` + `dataset-confidence-csv.spec.ts`): YOLOX-Nano WASM, NanoDet fallback, EAR/blink/Head-Pose detection, object/action fusion, encrypted IndexedDB sync, loss pause/resume | Passed in headless Chromium with synthetic camera fixtures; physical human webcam pose checks remain a manual Windows 11 Chrome verification step per PRD §8.2 |
| **J3** | Recording consent revisioning, encrypted sync batch, WebM clip registration + upload to Supabase private Storage, `Range: bytes=0-15` playback (`206`), cross-driver isolation (`404`), and `DELETE /api/v1/clips/{id}` immediate withdrawal (`404`) | Passed on cloud Supabase Storage & PostgreSQL |
| **J4** | Session finalization, live Docker `worker` R execution (`usableCoverage = 0.9` with `deliberatePause` excluded and `observationLoss` in monitored denominator, confidence distributions), owner CSV export (`GET /api/v1/sessions/{id}/export`), Driver B `404` | Passed against live `worker` and cloud Supabase |
| **J5** | Supervised session emergency sequence, unapproved synthetic recipient (`not-allowlisted@example.invalid`) tested against `RAFIQ_RESEND_ALLOWED_RECIPIENTS` boundary at confirmation/dispatch | Passed (unapproved recipient rejected cleanly; real contacts untouched). Live accepted-delivery dispatch is not yet verified: `delivered@resend.dev` is not in the local `RAFIQ_RESEND_ALLOWED_RECIPIENTS`. Adding that Resend test address to the allowlist in `.env.local` enables a synthetic live dispatch check without emailing a real person. The Resend adapter and dispatch boundary are covered by `tests/test_local_live.py` and `tests/test_emergency_dispatch.py` (see §3). |
| **J6 (MCP + Gallery + Reports)** | Unmodified `ops/validation/mcp_reference_client.py --endpoint http://127.0.0.1:8000/mcp --exercise-reads --exercise-report <id> --submit-report`; standard Streamable HTTP MCP client (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`); Driver B isolation; D17/D18 snapshot projection; live `report-worker` WeasyPrint PDF (`%PDF-`) & Word (`.docx` XML matching D18 title and finding claim) + range downloads (`206`); D23 independent revocation (`reports:author` revoked first -> `start_report` denied while `driving:read` succeeds, then `driving:read` revoked -> `list_sessions` denied); source session deletion withdrawing D18 report & downloads (`404`); account deletion (`DELETE /api/v1/account`) immediately revoking active MCP tokens | Passed end-to-end against live `api` + `report-worker` + cloud Supabase; D23 Client Gallery UI (`Claude Desktop`, `Cursor`, `VS Code`, `MCP Inspector`, optional `Remote / Tunnel`), keyboard navigation, D24 consent recovery, and D17/D18 export UI verified in Playwright (`mcp-gallery-live.spec.ts`) |
| **J7** | `GET /api/v1/connections/chat` independence check (`qualification: "notQualified"`) on live API + Playwright `chat-connections.spec.ts`, `temporary-chat.spec.ts`, `j7-local.spec.ts` | Passed |
| **J8** | `RAFIQ_ADMIN_*_DATABASE_URL` is intentionally unset in single-driver `.env.local`; full A01–A09 + PostgreSQL schema isolation (including all 9 `mcp_*` tables in `PRIVATE_DRIVER_TABLES`) verified via `server/tests/test_admin_j8_verification.py` | Passed against PostgreSQL RLS fixture DB |

## 3. Automated Suites Preserved & Executed

- **Server PostgreSQL & R Suite (`worker-test`):** full `pytest` suite including `test_mcp_live_pg.py`, `test_admin_j8_verification.py`, `test_local_live.py`, and dataset/analytics/emergency/chat suites. Run it with `ops` mounted read-only (`-v "${PWD}/ops:/ops:ro"`) so `test_unmodified_reference_client_e2e_over_loopback_tcp` executes instead of skipping. The `Local fixture smoke` workflow mounts `ops` the same way and fails if that test does not report `PASSED`.
- **Render & Report Lifecycle Suite (`mcp-render-test`):** WeasyPrint PDF + `python-docx` Word parity, lifecycle withdrawal, and live PostgreSQL integration rendering (`test_mcp_local.py`, `test_benchmark_publication.py`, `test_mcp_report_pdf.py`, `test_mcp_report_docx.py`, `test_mcp_report_lifecycle.py`, and `test_mcp_report_recovery.py`). `test_mcp_live_pg.py` runs in `worker-test`, not in this image.
- **Web Build & Playwright Suite:** `npm run typecheck`, `npm run lint`, `npm run build`, `mcp-gallery-live.spec.ts`, `chat-connections.spec.ts`, `local-live.spec.ts`, `dataset-confidence-csv.spec.ts`, and `local-live-e2e.mjs vision-upgrade.spec.ts`.

## 4. Observed Evidence for the `#209` Candidate (2026-12-13)

All runs used synthetic data on the Windows 11 development host with Docker Desktop. `server/fixture/mcp_pg_routes.py` was split into `mcp_pg_oauth.py` (discovery, Inspector CORS, registration, authorize, token), `mcp_pg_driver_api.py` (Clerk-authenticated D23, D24, D17 and D18 routes) and `mcp_pg_routes.py` (Streamable HTTP `POST /mcp` and `register_mcp_routes`). Route paths, `operation_id` values, status codes, headers, error codes and registration order are unchanged.

| Check | Command or seam | Observed result |
| --- | --- | --- |
| `local-live` start | `.\ops\local-live\start.ps1` | `api`, `worker`, `report-worker` and `web` healthy; `migrate` exited `0` |
| Server suite | `worker-test`, `tests --ignore=tests/test_fixture.py`, `ops` mounted, fresh `down -v` + `migrate` | `391 passed, 10 skipped`; every skip is a WeasyPrint or `python-docx` render test covered by the render image |
| Loopback reference client, J8, J5 adapters | `worker-test` with `ops:/ops:ro`: `test_mcp_live_pg.py`, `test_admin_j8_verification.py`, `test_local_live.py`, `test_emergency_dispatch.py` | `49 passed`, including `test_unmodified_reference_client_e2e_over_loopback_tcp PASSED` |
| Render suite | `rafiq-mcp-render-test:local` (CI file list) | `74 passed` |
| Web static checks | `npm run typecheck`, `npm run lint`, `npm run build` | 0 errors, 0 warnings; build succeeded |
| Web Playwright | `chat-connections`, `mcp-gallery-live`, `local-live`, `vision-upgrade`, `dataset-confidence-csv`, `temporary-chat` | `27 passed`, 4 skipped (local-live vision tests covered by the next row) |
| Local-live vision | `node scripts/local-live-e2e.mjs vision-upgrade.spec.ts` | `11 passed`, 2 skipped (landing-mode tests covered by the previous row) |
| Loopback MCP UI | `mcp-local.spec.ts` against `fixture.mcp_local` and `fixture.mcp_reports` | `3 passed` |
| J7 | `j7-local.spec.ts` against `dat04_browser_api.py` with the fixture `worker` running | `2 passed` |
| D24 compact header | `mcp-gallery-live.spec.ts` | D24 shows only the RAFIQ brand and signed-in email, with no driver navigation or skip link and one `main` and `h1`; D23 and D17 keep driver navigation |
| Live browser E2E | Headless Chromium on `127.0.0.1:3000` → `127.0.0.1:8000`, synthetic Clerk user and sign-in token | Passed: `/sign-in` ticket sign-in, controlled-use onboarding, encrypted session seeded and R analytics ready on the live `worker`, unmodified reference client through D24 consent and `/return`, report published, D23 gallery tab switching and Claude Desktop snippet copy with both active grants, D17 list, D18 PDF and Word downloads, independent revocation to 0 grants, and zero console, page, CORS or failed-request errors on both origins |
| Live PDF text parity | D18 PDF from the live `report-worker` piped into a throwaway `rafiq-mcp-render-test:local` container with `pypdf` extraction; `.docx` through `ops/validation/j6_export_text.py` | Title (1), finding claims (3) and limitations (1) from the D18 snapshot matched in both PDF and Word text. `pypdf` is not a project dependency, so it was installed only into that container's `/tmp` for this check |
| Cleanup | `DELETE /api/v1/account`, then Clerk user deletion | `202`, deletion state `accessRevoked`, Clerk user deleted on every run |
| J5 live delivery | `RAFIQ_RESEND_ALLOWED_RECIPIENTS` membership check, run as a boolean without reading values | `delivered@resend.dev` not allowlisted, so live accepted-delivery dispatch was not attempted (see J5 row) |
| PR `#209` CI | `gh pr checks 209` before this candidate (run `49161774802`) | `RAFIQ source`, `RAFIQ dependency review`, `Local fixture smoke / fixture` (including Trivy on `api` and `worker`) and `RAFIQ CI gate` passed. The candidate's own run is recorded on PR `#209` |

## 5. Full-Site `local-live` Audit After `#192` (`#224`, 2026-12-15)

`node web/scripts/local-live-full-audit.mjs` checks all 45 touchpoints with headless Chromium, direct API calls and the MCP reference client against the running `compose.local-live.yaml` stack, live Clerk dev, cloud Supabase PostgreSQL and Storage, the R `worker`, the `report-worker`, `/mcp` and allowlisted Resend. It creates five disposable Clerk users and sends email only to Resend's `delivered@resend.dev` sink. The run fails on any console error, page error, failed request or 5xx response, including a 5xx on a direct API call that a retry recovers, and on an incomplete teardown. Requests that the browser cancels on navigation (`ERR_ABORTED`) are ignored, and expected `4xx` denials are allowed only around the step that causes them. The supervised page also allows `409 incident_pending` on clip registration. That is the documented retry when a clip finishes while its incident is still open ([API](API.md)).

This supersedes the J5 and J8 rows in §2: live accepted delivery and the live admin console are now verified.

### J1–J8 results

| Journey | Touchpoint | Live behavior verified | Result |
| --- | --- | --- | --- |
| **J1–J2** | P01 | Public landing with Create account and Sign in | Pass |
| | P02 | Sign-up route renders. Submitting it opens Clerk's human check, which needs a person, so the audit does not complete a registration | Pass |
| | P03, P04, P05 | Password recovery with the emailed code, sign-in form that refuses the replaced password and accepts the new one, and the code that a new browser asks for | Pass |
| | P06 | Controlled-use conditions accepted in the UI, then Dashboard | Pass |
| | P08 | Unavailable private link shows the generic unavailable view | Pass |
| | D19, D20 | Profile `PATCH` and monitoring preferences `PUT` persist across reload | Pass |
| | D21 | Emergency contact create, edit, reorder and remove, with the order and location consent kept after reload | Pass |
| | D22 | Retention windows and enabled incident recording | Pass |
| **J3** | D02 | `cpu-v1` assets, real WASM initialization, camera permission and wrapped device key | Pass |
| | D03, D05 | Admission, telemetry, encrypted records committed during the session, clean end, and R analytics that D05 starts and opens without another action | Pass |
| | D10, D11 | Consented WebM clip in Supabase Storage, `206` range playback, Driver B `404`, deletion and immediate `404` | Pass |
| **J4** | D01, D06, D07 | Live R KPIs and the timeline panel, cursor pagination with durable analytics state, R analytics, confidence distributions, CSV export, Driver B `404` | Pass |
| | D09 | Personal Overview live R job | Pass |
| | D12, D13 | What-If replay of the created session by the live R `worker` | Pass |
| | D14, D15 | Predefined R study and `rafiq-studio-aggregate-json-v1` export | Pass |
| | D16 | `synthetic-controlled-release-v1` metrics and confusion counts | Pass |
| **J5** | D04 | Sustained synthetic drowsiness opens the live countdown, and Cancel contact alert invalidates it on the server | Pass |
| | X01 | Confirmation refused inside the 15-second cancellation window, `409` for the first contact in order because it is outside the allowlist, and confirmation accepted for the allowlisted contact as a control. The app then runs a full countdown by itself, skips the first contact and dispatches to the second through live Resend (`202 accepted`, `resend_message_id` persisted) | Pass |
| | D08 | The attempt appears as Email · Accepted in Session Detail | Pass |
| **J6** | D23, D24 | Client gallery, both grants unticked by default, consent and return, then independent revocation of report authoring and read access | Pass |
| | X02 | Unmodified `ops/validation/mcp_reference_client.py` reads data, then authors and submits a report | Pass |
| | D17, D18 | Report list and detail. The title and every finding claim match in D18, the downloaded PDF (`pdftotext`) and the Word file | Pass |
| **J7** | D25, D26 | Optional chat shows its `notQualified` state | Pass |
| **J8** | A01, A02, A03 | Bootstrapped Owner entry, TOTP enrollment, and recovery-code verification for invited staff | Pass |
| | A04 | Live worker heartbeat, and the X01 acceptance in the 24-hour email counts shown on the page | Pass |
| | A05, A06 | Six seeded release gates and R adoption aggregates from the `api` container | Pass |
| | A07, P07 | Exact-email lookup, allowlisted support email, fail-closed email outside the allowlist, step-up suspension that switches the driver's open dashboard to P07 without a reload, and reinstatement | Pass |
| | A08, A09 | Staff invitation, redemption and revocation, and the matching audit events | Pass |

Headless Chromium has no driver in front of it, so the harness supplies a synthetic camera stream and synthetic observation results after the real model initialization. The seeded review session has no intervals on the test device, so D01 shows its timeline without them. This run is evidence for wiring. Detection quality is covered by the checklist below.

### Defects found and fixed

| Area | Cause | Fix |
| --- | --- | --- |
| D06 stuck on Processing | `GET /api/v1/sessions` and `GET /api/v1/sessions/{id}` returned the stored `analytics_state`, which the durable R worker never updates | Both endpoints resolve the state from durable jobs, with one query per page. A ready result stays in place while an upgraded analysis runs |
| J5 emergency confirmation `503` (`57014`) | `PUT /sessions/{id}/sync` made about five database round trips per record while holding the driver's shared identity lock. At about 63 ms per round trip to cloud Supabase, a batch of 20 to 31 records held the lock for 7 to 10 seconds. Emergency confirmation needs the exclusive lock and timed out, even with a 15-second limit | Sync writes a batch with a fixed number of statements. A test asserts that 100 records take as many statements as one |
| `local-live` statement timeout | Supavisor ignores startup `-c` options, so the 5-second role setting applied. Dispatch can hold the identity lock across a Resend call of up to 5 seconds | `engine_for` sets 15 seconds on connect in `local-live` for `api` and `callback`, the roles that wait for that lock. Other roles keep their limits |
| Emergency countdown shown, but no contact could be authorized | The browser stopped waiting for the sequence start, stop, location settings and status requests after 2 seconds. Against cloud Supabase they take 2 to 4 seconds | In `local-live` these requests use the 10-second confirmation limit. Other modes keep 2 seconds ([dispatch qualification](PHASE_4_DISPATCH_QUALIFICATION.md)) |
| A07 lookup `503`, and deleted drivers visible to staff | `DELETE /api/v1/account` kept `registered_email` until the purge. Staff could still find the deleted account, and a driver who registered again matched two rows | Deletion and restore replay clear the registered email immediately ([DAT-03 lifecycle](DAT_03_LIFECYCLE.md)) |

**Found afterwards in a physical webcam session (15 December 2026).** D05 stayed on **Analytics unavailable** because no screen requested the calculation for a camera session. The audit had started analytics through the API, so it missed this. In `local-live`, D05 now requests it once the session has ended, and the audit's D05 check uses only the browser.

**Found in the same session: a driver locked out after a network drop.** When the connection to cloud Supabase dropped during a request, the pooler left its transaction open. The driver's identity lock stayed held, and later requests for that driver returned `503`. In `local-live`, the database now ends a transaction of the `api` or `callback` role that stays idle for 60 seconds.

**Found by the rerun: a slow emergency attempt was withheld.** The shared browser request helper stopped every request after 10 seconds, so the 15-second `local-live` attempt limit never applied. A slower attempt disconnected after its claim was saved and before the email was sent, and the contact stayed **Pending**. The attempt now passes its own limit to the helper.

**Fixed afterwards: live emergency email no longer blocks on the 8-second observation limit or redundant cloud round trips.** On slow connections, `POST /emergency/attempts` previously repeated 4 sequential Clerk lookups and 45+ cloud Supabase SQL round trips, taking 9–13 seconds and tripping the 8–10 second observation-age limit with `409`. `verified_identity` now fetches Clerk session and user records in parallel (with an 8-second `local-live` client timeout), `account_access` and emergency target/status reads are consolidated into a handful of round trips, and per owner approval ([dispatch qualification](PHASE_4_DISPATCH_QUALIFICATION.md#simulator-decision-and-owner-review)), `local-live` no longer withholds an eligible alert on the 8-second observation-age cutoff after the 15-second cancellation window (browser timeouts are 20 seconds for confirmation/control and 45 seconds for the attempt). Non-`local-live` modes keep the strict 1-second observation and 2-second challenge limits.

### Teardown

Every run ends with `DELETE /api/v1/account` for the three drivers, deletion of all five Clerk users and removal of the synthetic admin principals. The script then checks the database for live synthetic drivers and remaining admins and fails unless both are zero. Two kinds of synthetic rows stay on schedule: withdrawn driver rows until the DAT-03 purge within 30 days, and admin audit events for their 90-day retention.

### Automated suites

| Check | Result |
| --- | --- |
| `node web/scripts/local-live-full-audit.mjs` | 45 of 45 touchpoints, teardown verified |
| Server `worker-test` with `ops` mounted, on an empty database, without `test_fixture.py` | 431 passed, 10 skipped |
| Server `mcp-render-test` (PDF, Word, lifecycle and recovery) | 79 passed |
| `npm run typecheck`, `npm run lint`, `npm run build` | Passed |
| `npm run test:e2e` with `RAFIQ_LANDING_LOCAL=1` and the CI spec list | 191 passed, 17 skipped |
| `npm run test:e2e` against the fixture stack | 53 passed, 277 skipped |
| `node scripts/local-live-e2e.mjs` for `vision-upgrade.spec.ts` and `local-live.spec.ts` | 14 passed, 2 skipped |

`test_fixture.py` and the browser journeys that need the authenticated database fixture run in the `RAFIQ CI gate`.

## 6. Manual Hardware / Desktop Checklist

These sign-offs remain human-owned and are not covered by the automated evidence above.

1. Stationary session with a physical built-in front-facing webcam in Windows 11 Chrome ([PRD §8.2](PRD.md#82-device-and-supervisor-qualification)).
2. Interactive test with an installed desktop MCP client (Claude Desktop, Cursor, VS Code or the MCP Inspector UI), optionally through an HTTPS dev tunnel set in `RAFIQ_MCP_PUBLIC_ORIGIN`.
3. Register a new account in Chrome, including Clerk's human check and the emailed code.
4. Optional spot-check that an allowlisted personal inbox receives the Resend message. The audit proves provider acceptance and uses only the Resend sink.
