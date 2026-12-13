# Phase 9 — Local Readiness Verification Record (`#187`)

This record captures privacy-safe local readiness verification for issue `#187` (parent spec `#183`) on the `local-live` and `local-fixture` configurations. All verification runs used synthetic accounts and synthetic payloads only; all temporary synthetic accounts, sessions, clips, grants, reports, and storage objects created during live checks were deleted at teardown. No credentials, API keys, Clerk user IDs, Supabase project references, personal contacts, or real camera recordings are stored here.

## 1. Unified Live MCP & `local-live` Runtime Topology

When started with `.\ops\local-live\start.ps1` (`compose.local-live.yaml` + local untracked `.env.local`), the local stack runs five containers against live Clerk dev, cloud Supabase PostgreSQL, Supabase private Storage, and Resend:

- `migrate`: applies Alembic migrations through revision `0037_harden_mcp_and_reports`.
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
| **J5** | Supervised session emergency sequence, unapproved synthetic recipient (`not-allowlisted@example.invalid`) tested against `RAFIQ_RESEND_ALLOWED_RECIPIENTS` boundary at confirmation/dispatch | Passed (unapproved recipient rejected cleanly; real contacts untouched) |
| **J6 (MCP + Gallery + Reports)** | Unmodified `ops/validation/mcp_reference_client.py --endpoint http://127.0.0.1:8000/mcp --exercise-reads --exercise-report <id> --submit-report`; standard Streamable HTTP MCP client (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`); Driver B isolation; D17/D18 snapshot projection; live `report-worker` WeasyPrint PDF (`%PDF-`) & Word (`.docx` XML matching D18 title and finding claim) + range downloads (`206`); D23 independent revocation (`reports:author` revoked first -> `start_report` denied while `driving:read` succeeds, then `driving:read` revoked -> `list_sessions` denied); source session deletion withdrawing D18 report & downloads (`404`); account deletion (`DELETE /api/v1/account`) immediately revoking active MCP tokens | Passed end-to-end against live `api` + `report-worker` + cloud Supabase; D23 Client Gallery UI (`Claude Desktop`, `Cursor`, `VS Code`, `MCP Inspector`, optional `Remote / Tunnel`), keyboard navigation, D24 consent recovery, and D17/D18 export UI verified in Playwright (`mcp-gallery-live.spec.ts`) |
| **J7** | `GET /api/v1/connections/chat` independence check (`qualification: "notQualified"`) on live API + Playwright `chat-connections.spec.ts`, `temporary-chat.spec.ts`, `j7-local.spec.ts` | Passed |
| **J8** | `RAFIQ_ADMIN_*_DATABASE_URL` is intentionally unset in single-driver `.env.local`; full A01–A09 + PostgreSQL schema isolation (including all 9 `mcp_*` tables in `PRIVATE_DRIVER_TABLES`) verified via `server/tests/test_admin_j8_verification.py` | Passed against PostgreSQL RLS fixture DB |

## 3. Automated Suites Preserved & Executed

- **Server PostgreSQL & R Suite (`worker-test`):** full `pytest` suite including `test_mcp_live_pg.py`, `test_admin_j8_verification.py`, `test_local_live.py`, and dataset/analytics/emergency/chat suites.
- **Render & Report Lifecycle Suite (`mcp-render-test`):** WeasyPrint PDF + `python-docx` Word parity, lifecycle withdrawal, and live PostgreSQL integration rendering (`test_mcp_local.py`, `test_benchmark_publication.py`, `test_mcp_report_pdf.py`, `test_mcp_report_docx.py`, `test_mcp_report_lifecycle.py`, `test_mcp_report_recovery.py`, and `test_mcp_live_pg.py`).
- **Web Build & Playwright Suite:** `npm run typecheck`, `npm run lint`, `npm run build`, `mcp-gallery-live.spec.ts`, `chat-connections.spec.ts`, `local-live.spec.ts`, `dataset-confidence-csv.spec.ts`, and `local-live-e2e.mjs vision-upgrade.spec.ts`.
