# Run RAFIQ `local-live` (Cloud Supabase, Clerk Dev, Resend)

Issue `#184` wires RAFIQ's desktop runtime profile (`local-live`) on the user's laptop (`http://127.0.0.1:3000` Next.js, `http://127.0.0.1:8000` FastAPI, and local Python/R worker) directly to cloud **Supabase** (PostgreSQL + private Storage), a **Clerk development instance**, and the live **Resend API**, while keeping `local-fixture` ([LOCAL_FIXTURE.md](LOCAL_FIXTURE.md)) completely untouched for CI.

## 1. Local secret setup (`.env.local`)

1. Copy the template to `.env.local` and verify Git ignores it:

   ```powershell
   Copy-Item .env.local.example .env.local
   git check-ignore .env.local
   ```

2. Never commit `.env.local`, Supabase credentials, Clerk secret keys, Resend keys, or personal test email addresses.

## 2. Cloud Supabase PostgreSQL & Private Storage setup

1. Create a dedicated free-tier cloud **Supabase** project for `local-live` (`eu-central-1` recommended, paid add-ons disabled). Do not reuse the hosted-validation project: its `rafiq_fixture` objects belong to `rafiq_validation_migration`, and the bootstrap refuses any `rafiq_fixture` schema holding objects owned by another role.
2. In Supabase **Connect** -> **Session Pooler** (IPv4-compatible, port `5432`), note your pooler host and project ref (`YOUR_PROJECT_REF`). Copy the host exactly: it can be `aws-0-<region>.pooler.supabase.com` or `aws-1-<region>.pooler.supabase.com`, and the wrong one fails with `Tenant or user not found`.
   - Session Pooler usernames have the form `<role>.<project_ref>`, e.g., `rafiq_local_api.YOUR_PROJECT_REF`.
   - Use `sslmode=require`, or download Supabase's `prod-ca-2021.crt` from **Database Settings -> SSL Configuration** and use `sslmode=verify-full&sslrootcert=/path/to/prod-ca-2021.crt`.
3. Copy [ops/local-live/bootstrap-supabase.sql](../ops/local-live/bootstrap-supabase.sql) outside the repository, replace every `REPLACE_WITH_*` password placeholder in the copy (use hex passwords so they need no URL or SQL escaping, and never edit or commit the tracked file), and execute it once as `postgres` in the Supabase SQL Editor (or `psql`). PostgreSQL also accepts a `SCRAM-SHA-256$...` verifier in place of each plaintext password.
   - This creates least-privilege runtime roles (`rafiq_local_migration`, `rafiq_local_api`, `rafiq_local_worker`, `rafiq_local_callback`, `rafiq_local_admin_*`) inheriting `rafiq_migrate`, `rafiq_api`, `rafiq_worker`, `rafiq_callback`, and `rafiq_admin_*` with `NOBYPASSRLS`, revokes `rafiq_fixture` access from `anon`/`authenticated`, and creates the private `rafiq-clips` Storage bucket (`public = false`, `20 MB` max, `video/webm` only).
4. Set `RAFIQ_MIGRATE_DATABASE_URL`, `RAFIQ_API_DATABASE_URL`, `RAFIQ_WORKER_DATABASE_URL`, `RAFIQ_SUPABASE_URL`, `RAFIQ_SUPABASE_SECRET_KEY`, and `RAFIQ_SUPABASE_STORAGE_BUCKET=rafiq-clips` in `.env.local`.
5. Run Alembic migrations and seed the initial controlled-use & email qualification rows:

   ```powershell
   docker compose -f compose.local-live.yaml --env-file .env.local run --rm migrate
   ```

   Then execute [ops/local-live/seed-supabase.sql](../ops/local-live/seed-supabase.sql) once as `rafiq_local_migration` to publish `controlled-use-1`, set `emergency_channel_qualification` (`email`) to `'eligible'` and add the baseline A05 release gates. The migrated tables belong to `rafiq_local_migration`, and Supabase `postgres` is not a superuser, so the SQL Editor fails with `permission denied`. Run the idempotent seed through the `migrate` image instead:

   ```powershell
   Get-Content ops/local-live/seed-supabase.sql -Raw | docker compose -f compose.local-live.yaml --env-file .env.local run --rm -T migrate python -c "import os,sys,psycopg; c=psycopg.connect(os.environ['RAFIQ_MIGRATE_DATABASE_URL'].replace('postgresql+psycopg','postgresql'),autocommit=True); c.execute(sys.stdin.read()); print('seeded as', c.execute('select current_user').fetchone()[0])"
   ```

   To verify the bootstrap itself, run [test-local-live-bootstrap.sql](../ops/local-live/test-local-live-bootstrap.sql) and [test-local-live-bootstrap-foreign-schema.sql](../ops/local-live/test-local-live-bootstrap-foreign-schema.sql), each on its own fresh disposable `postgres:17.12-bookworm` container (`psql -X -U postgres -d rafiq -f <test>`).

## 3. Clerk development instance setup

1. Create a **Development** Clerk application (`pk_test_...`, `sk_test_...`).
2. Under **Configure -> Domains / Paths** (or URLs), allow `http://127.0.0.1:3000` (the JWT `azp` claim must match `RAFIQ_WEB_ORIGIN=http://127.0.0.1:3000`, so the app redirects `localhost:3000` there).
3. Enable **Email + Password** with **Email verification code** and password recovery, and set the minimum password length to 15, which the signup and recovery hints state. To also enable social sign-in locally, enable **Google** and/or **Apple** in the Clerk development instance (using the Clerk-supplied OAuth callback URIs) and set `RAFIQ_GOOGLE_SIGN_IN=true` and/or `RAFIQ_APPLE_SIGN_IN=true` in `.env.local` (both default to `false` and remain independently gated; see [ACCOUNT_ENTRY_TEST.md](ACCOUNT_ENTRY_TEST.md#google-sign-in)).
4. From **API Keys**, copy into `.env.local`:
   - `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (`pk_test_...`)
   - `CLERK_SECRET_KEY` (`sk_test_...`)
   - `CLERK_ISSUER` (`https://<your-slug>.clerk.accounts.dev`)
   - `CLERK_JWT_KEY` (PEM RSA public key formatted on one line with `\n` escapes)

## 4. Resend emergency email setup

1. Create a free Resend API key (`re_...`) and set `RESEND_API_KEY` in `.env.local`.
2. Set `RAFIQ_RESEND_FROM` (`RAFIQ Alerts <onboarding@resend.dev>` for Resend sandbox tests, or a verified sender domain) and `RAFIQ_RESEND_ALLOWED_RECIPIENTS` to a comma-separated list of **approved test email addresses** (for example, your own test inbox). FastAPI fails closed for any recipient outside this allowlist.
3. Without an inbound webhook tunnel, emergency email dispatch returns `202 Accepted` with attempt state `accepted` (`resend_message_id` persisted in Supabase) and distinguishes provider acceptance from confirmed delivery (`delivered`).
4. Each authenticated request to cloud Supabase and Clerk can take several seconds, longer than the protocol's 2-second confirmation challenge and 1-second observation freshness. Under the [approved local-live policy](PHASE_4_DISPATCH_QUALIFICATION.md#simulator-decision-and-owner-review), once the 15-second cancellation window elapses `local-live` does not block an eligible emergency email on the 8-second observation-age cutoff or a short challenge expiry; dispatch remains bounded by the 120-second sequence lifetime, live cancellation/invalidation, active session/tab authority, and `RAFIQ_RESEND_ALLOWED_RECIPIENTS`, with browser timeouts of 20 seconds for confirmation/control/status requests and 45 seconds for the attempt. Other modes keep the 2-second and 1-second limits.

## 5. Start & verify `local-live`

Use the PowerShell helper or Docker Compose directly:

```powershell
.\ops\local-live\start.ps1 -CheckOnly
.\ops\local-live\start.ps1
```

Or directly:

```powershell
docker compose -f compose.local-live.yaml --env-file .env.local up --build --wait --wait-timeout 240
```

Verify local health & readiness probes:

```powershell
Invoke-WebRequest http://127.0.0.1:3000/healthz
Invoke-WebRequest http://127.0.0.1:8000/internal/livez
Invoke-WebRequest http://127.0.0.1:8000/internal/readyz
```

Open `http://127.0.0.1:3000` in Chrome on Windows 11, sign up / verify email / sign in, accept controlled-use conditions, enable recording consent, run a monitoring session with consented clip upload & byte-range playback, and test Supervised Emergency Mode with your approved test recipient.

## 6. Unified live MCP server, D23 Client Gallery, and D17/D18 reports

In `local-live`, the main FastAPI backend mounts Streamable HTTP `/mcp` and OAuth 2.0 Protected Resource discovery directly on `http://127.0.0.1:8000` alongside `/api/v1/*`:

- Metadata & discovery: `http://127.0.0.1:8000/.well-known/oauth-protected-resource/mcp` and `http://127.0.0.1:8000/.well-known/oauth-authorization-server`
- Dynamic Client Registration & OAuth endpoints: `POST /oauth/register`, `GET /oauth/authorize`, `POST /oauth/token`
- Streamable HTTP MCP endpoint: `http://127.0.0.1:8000/mcp` (independent `driving:read` and `reports:author` grants backed by live Supabase PostgreSQL + Clerk authentication)
- Background renderer (`report-worker` in `compose.local-live.yaml`): claims MCP report publication jobs and renders matching PDF (`weasyprint`) and Word (`.docx`) exports for D18.

MCP uses driver consent. It works without an admin account. Run this check from the repository root before connecting a client. It checks discovery without opening a browser or granting access.

```powershell
python ops/validation/mcp_reference_client.py --endpoint http://127.0.0.1:8000/mcp --discovery-only
```

To connect a local MCP client (Claude Desktop, Cursor, VS Code, or MCP Inspector):

1. Start the `local-live` stack (`.\ops\local-live\start.ps1`) and sign in at `http://127.0.0.1:3000`.
2. Open **Connections** (`/account/connections`) to view the live MCP endpoint (`http://127.0.0.1:8000/mcp`), manage active `driving:read` / `reports:author` grants, and copy client-specific setup snippets from the **Local MCP Client Gallery** (including an optional HTTPS dev-tunnel URL for remote MCP clients).
3. Approve requested scopes on the D24 consent page (`/account/mcp-authorize?ticket=...`) when prompted by the client's OAuth flow, then review authored reports and PDF/Word exports under **Reports** (`/account/reports`).
4. To verify end-to-end with the reference client against live data (using synthetic test records):

```bash
python ops/validation/mcp_reference_client.py --endpoint http://127.0.0.1:8000/mcp --scope driving:read --exercise-reads
```

For local readiness evidence across journeys J1–J8, see [PHASE_9_LOCAL_READINESS_VERIFICATION.md](PHASE_9_LOCAL_READINESS_VERIFICATION.md).

## 7. Driver analytics (D12–D16)

What-If, Experiment Studio and Benchmark run in `local-live` against Supabase and the local R worker. Non-local modes keep them closed: What-If returns no sources, Studio is not mounted, and Benchmark stays `pending` and rejects synthetic artifacts.

- **Session analytics (D05, D07).** After a session ends, its D05 status page requests the R calculation and shows **Open session details** when the result is ready. Opening the status page of an older session does the same. A session with more than 1,024 observation, detection, incident and warning records is refused (`analytics_input_too_large`), and D05 gives that reason.
- **What-If (D12–D13).** Lists the signed-in driver's own ended sessions that hold a complete supported score series (`local-live-what-if-series-v1` from live camera sessions with at least 2.5 s of usable view and at most 10 min duration, as well as `fixture-what-if-series-v1` / `fixture-what-if-labeled-series-v1`). Live camera monitoring records aligned `250 ms` per-behavior score batches during D03 so finalized camera sessions appear directly in D12–D13. See the [saved What-If contract](API.md#saved-what-if-comparison-fixture).
- **Experiment Studio (D14–D15).** Runs the labeled synthetic studies. The aggregate JSON download is on by default through `RAFIQ_STUDY_EXPORT_APPROVED_FORMAT=rafiq-studio-aggregate-json-v1`. This applies to `local-live` only. Approval for other environments stays with [#132](https://github.com/alisameh05/RAFIQ/issues/132).
- **Benchmark (D16).** Serves the bundled `synthetic-controlled-release-v1`, labeled as synthetic. To use your own release index, mount its folder into `api` and `report-worker`, and set the path as the containers see it. The artifact must sit beside the index. An unreadable or mismatched index returns an error and never falls back to the bundled release.

To mount an index, save this as `.env.local.compose.yaml` (Git ignores it):

```yaml
services:
  api:
    volumes: ["C:/path/to/benchmark:/benchmark:ro"]
  report-worker:
    volumes: ["C:/path/to/benchmark:/benchmark:ro"]
```

Set `RAFIQ_BENCHMARK_REGISTRY=/benchmark/releases.json` in `.env.local`, then start with both files:

```powershell
docker compose -f compose.local-live.yaml -f .env.local.compose.yaml --env-file .env.local up --build --wait --wait-timeout 240
```

## 8. Optional dev tunnel for live Clerk, Resend & remote MCP clients

Set `RAFIQ_MCP_PUBLIC_ORIGIN` in `.env.local` to your HTTPS tunnel origin (for example `https://rafiq-dev.example.trycloudflare.com`) and restart `api` + `report-worker` so OAuth metadata and `resource` validation advertise the tunnel URL in addition to `127.0.0.1:8000`.

Base `local-live` operation requires **no** public tunnel. When you want to verify live inbound signed webhooks (`POST /webhooks/clerk` and `POST /webhooks/resend` -> `accepted` transitioning to `delivered`/`failed`):

1. Configure `RAFIQ_CALLBACK_DATABASE_URL` (using `rafiq_local_callback`) in `.env.local`.
2. Start an HTTPS tunnel pointing at local FastAPI (`127.0.0.1:8000`):
   - **Cloudflare Quick Tunnel** (no account required):
     ```powershell
     cloudflared tunnel --url http://127.0.0.1:8000
     ```
   - **Or ngrok**:
     ```powershell
     ngrok http 127.0.0.1:8000
     ```
3. Register the temporary `https://<tunnel-host>` webhook URLs in your provider dashboards:
   - Clerk Dev Webhooks -> `https://<tunnel-host>/webhooks/clerk` (subscribe to `user.created`, `user.updated`, `user.deleted`) -> copy `CLERK_INSTANCE_ID` and `CLERK_WEBHOOK_SIGNING_SECRET` (`whsec_...`) into `.env.local`.
   - Resend Webhooks -> `https://<tunnel-host>/webhooks/resend` (subscribe to `email.sent`, `email.delivered`, `email.bounced`, `email.failed`, `email.suppressed`) -> copy `RESEND_WEBHOOK_SIGNING_SECRET` (`whsec_...`) into `.env.local`.
4. Restart the `api` container (`.\ops\local-live\start.ps1`) so FastAPI activates the verified webhook routes.

## 9. Admin console (A01–A09)

With the stack running, check the admin roles, schema, Owner status and signed-out API responses from PowerShell. This reads no driver records and makes no changes.

```powershell
Get-Content -Raw ops/local-live/check-admin.py | docker compose -f compose.local-live.yaml --env-file .env.local exec -T api python -
```

If an Owner exists, open [Admin](http://127.0.0.1:3000/admin) with that account. If a different account is signed in, use a private window. Complete any Clerk email check. For first enrollment, scan the QR code in an authenticator app, enter the current code and save the recovery codes privately. On later visits use the authenticator challenge. Admin permissions do not grant MCP access.

Only bootstrap when there is no Owner. Use the verified **primary** email and the matching `user_…` ID from **Users** in the same Clerk instance as the running app.

The admin console uses the same Supabase project under its own login roles, which `bootstrap-supabase.sql` already created. The `migrate` and `api` services use the `local-live-api` image, which includes R for A06 Adoption.

1. In `.env.local`, set the admin connections with the same pooler host and `sslmode` as the other URLs, and the MFA key:
   - `RAFIQ_ADMIN_AUTH_DATABASE_URL` as `rafiq_local_admin_auth`
   - `RAFIQ_ADMIN_SUPPORT_DATABASE_URL` as `rafiq_local_admin_support`
   - `RAFIQ_ADMIN_METRICS_DATABASE_URL` as `rafiq_local_admin_metrics`
   - `RAFIQ_ADMIN_MFA_KEY`, a random secret of at least 32 characters. It encrypts authenticator secrets, so changing it invalidates every enrolled authenticator. Generate one with `python -c "import secrets; print(secrets.token_hex(32))"`.
2. Sign up at `http://127.0.0.1:3000` with the Owner's email and verify it. Copy that user's ID (`user_...`) from **Clerk Dashboard -> Users**.
3. Provision the Owner:

   ```powershell
   .\ops\local-live\bootstrap-admin.ps1 -Subject user_... -Email owner@example.com
   ```

   The script checks that the five values are set and that each URL uses its role. It prints names, never values. It then applies migrations and runs the audited `python -m fixture.admin_operator bootstrap-owner` command through the `migrate` container. The Owner starts in `enrollmentRequired`. A second Owner bootstrap fails closed. Pass `-SkipMigrate` when the database is already at head.
4. Restart the stack with `.\ops\local-live\start.ps1`, open `http://127.0.0.1:3000/admin`, sign in as the Owner and set up the authenticator (A02).

**Password-only admin login (optional, local exception).** Set `RAFIQ_ADMIN_PASSWORD_ONLY=true` in `.env.local` and restart the stack to skip the authenticator at sign-in and before sensitive actions. The PRD still requires admin MFA, so this is off by default and is not release evidence. The API refuses to start with it unless the mode is `local-live`, both origins are `127.0.0.1`, and `RAFIQ_MCP_PUBLIC_ORIGIN` is empty. Anyone with the Owner's password can then use every Owner permission on the connected Supabase project. Role, revocation, last-Owner and audit rules still apply, and appointing another Owner still needs an enrolled authenticator. Set it back to `false` to require enrollment again.

What each screen reads in `local-live`:

- **A04 Service Health.** Every 60 seconds the `worker` records `workerAvailability`, `queueDepth`, `oldestPendingJob`, `reportQueueDepth` and `purgeOverdue`, plus the email channel state. It reads job and purge backlogs as counts only, never job rows. Signals with no local producer, such as API latency or backups, stay **Unknown**. Email delivery counts come from live Resend dispatches and signed Resend webhooks, and a redelivered webhook counts once. Without a webhook tunnel, an accepted email becomes **Unconfirmed** after 15 minutes.
- **A05 Release Readiness.** The seed adds six baseline gates, all **Pending**, each linked to its governing record. Reruns never overwrite a recorded result. To record one, run an update as `rafiq_local_migration` the same way as the seed, for example `UPDATE rafiq_fixture.admin_release_gates SET status = 'passed', last_verified_at = now(), evidence_reference = 'https://...' WHERE gate_id = 'emergency-email';`.
- **A06 Adoption.** Runs R inside the `api` container. No setup is needed.
- **A07 Account Support.** Verification and recovery emails go through Resend from `RAFIQ_RESEND_FROM`, and only to addresses in `RAFIQ_RESEND_ALLOWED_RECIPIENTS`. Without `RESEND_API_KEY` or with an empty allowlist, the request fails with `503 support_messaging_unavailable` before anything is recorded. A registered email outside the allowlist fails with `409 support_recipient_not_approved`, and the attempt is recorded and audited. The email links to sign-in or **Recover access** and carries no codes. Suspend and reinstate still use Clerk.
