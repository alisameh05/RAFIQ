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

## 5. Manual Hardware / Desktop Checklist

These sign-offs remain human-owned and are not covered by the automated evidence above.

1. Stationary session with a physical built-in front-facing webcam in Windows 11 Chrome ([PRD §8.2](PRD.md#82-device-and-supervisor-qualification)).
2. Interactive test with an installed desktop MCP client (Claude Desktop, Cursor, VS Code or the MCP Inspector UI), optionally through an HTTPS dev tunnel set in `RAFIQ_MCP_PUBLIC_ORIGIN`.
3. Live Admin `A01–A09` verification once `RAFIQ_ADMIN_*_DATABASE_URL` and `RAFIQ_ADMIN_MFA_KEY` are provisioned in `.env.local` and the first Owner is bootstrapped ([Admin console setup](LOCAL_LIVE.md#9-admin-console-a01a09)).
