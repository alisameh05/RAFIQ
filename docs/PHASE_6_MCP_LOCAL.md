# Local MCP connection qualification

Issue [#102](https://github.com/alisameh05/RAFIQ/issues/102) exercises D23 Connections, D24 MCP authorization and the X02 external client under REP-01 and AC-20. Issue [#103](https://github.com/alisameh05/RAFIQ/issues/103) adds the REP-01 driving reads. The standalone RAFIQ loopback service uses two synthetic drivers and a local OAuth issuer. Grants, consent receipts and the synthetic driving sources persist in a local SQLite file. The service binds to IPv4 loopback and requires the configured host and origin. Use synthetic data throughout.

## Run on the developer PC

From the repository root in PowerShell, start the service in one terminal. The server lockfile pins Python and the API dependencies.

```powershell
Set-Location server
uv sync --locked
uv run --locked python -m fixture.mcp_local --database .venv/mcp-qualification.sqlite3
```

Use http://127.0.0.1:8765/account/connections to view the configured endpoint, sign in as a synthetic driver and manage grants. To link to Connections from the local RAFIQ home, set `RAFIQ_LOCAL_MCP=true` in the Next.js process environment before starting the web fixture.

From the repository root in a second terminal, start the reference client. Add `--scope driving:read` or `--scope reports:author` to request a single permission. The default requests both.

```powershell
python ops/validation/mcp_reference_client.py --endpoint http://127.0.0.1:8765/mcp
```

| Setting | Local value |
| --- | --- |
| Streamable HTTP resource | `http://127.0.0.1:8765/mcp` |
| Protected-resource discovery | `http://127.0.0.1:8765/.well-known/oauth-protected-resource/mcp` |
| Authorization server issuer | `http://127.0.0.1:8765` |
| Public client ID | `https://reference-client.example/metadata.json` |
| Authorized redirect | `http://127.0.0.1:8766/callback` |
| Identity | Driver A or Driver B on the local sign-in screen |
| Transport revision | `2026-07-28`, JSON responses over Streamable HTTP |
| Developer client | RAFIQ Reference Client 1.1.0 |

The synthetic server uses preconfigured client metadata and exact redirect matching. It requires S256 PKCE for code exchange and checks the issuer and resource during token use. Open the client’s authorization page, sign in, choose a permission or decline, then use **Return to client**. The client validates the callback state and issuer, discovers the protocol revision, lists tools and prints the granted and refreshed scopes. Keep authorization URLs, callback codes and tokens out of evidence.

D23 lists each active client’s grants independently. Reauthorization adds newly approved permission to the active connection and issues a token for the scopes selected in that request. An existing token retains only its original scopes whose grant IDs are still active. Revoking and reauthorizing a permission creates a new grant ID. After a failed return, reopen the same receipt and use **Return to client** again. A completed decision has one receipt, so reopening it also resolves an uncertain submission.

## Exercise scoped driving reads

Run the reference client with `--scope driving:read --exercise-reads` and authorize as Driver A. It uses page size one for `list_sessions` and `list_session_events`, reads each summary and requests its validated analytics. On a fresh fixture it reports three sessions, two with metrics, and two events. The HTTP suite also checks direct calls, cursor context, source expiry and revocation.

Session pages sort newest first. Event pages sort by relative start time. A cursor applies to its original driver, client, grant, tool and session, and depends on a still-eligible anchor. Start a fresh page sequence if the anchor becomes unavailable. A summary represents unavailable coverage as `null` and measured zero as `0`. Its incident count describes recorded incident IDs. Analytics omit unavailable figures and return `notReady` when a session has no validated figures. The summary, metrics and relative events follow the [PRD §8.8 allowlist](PRD.md#88-mcp-qualification-and-data-boundaries).

From `server`, run `Rscript --vanilla r/mcp_read_fixture.R` to regenerate the bundled synthetic metrics with the versioned [R session summary calculation](../server/r/session_summary.R). The R test suite regenerates and compares the file. Hosted ANA-01 validation belongs to [#101](https://github.com/alisameh05/RAFIQ/issues/101).

## Prepare evidence with an author-only grant

Issue [#104](https://github.com/alisameh05/RAFIQ/issues/104) covers REP-02 evidence preparation for the external X02 client. With the loopback service already running, start the worker from `server` using the same database file.

```powershell
uv run --locked python -m fixture.mcp_reports --database .venv/mcp-qualification.sqlite3
```

For the local handoff, Driver A supplies the observed synthetic session reference `10000000-0000-4000-8000-000000000003` directly to the client. From the repository root, run the following and approve **Author reports**. This grant lists the three report job tools. The session reference does not grant access on its own, and the service still checks ownership and source eligibility.

```powershell
python ops/validation/mcp_reference_client.py --scope reports:author --exercise-report 10000000-0000-4000-8000-000000000003 --report-request-id 22a58e95-319b-4b68-8533-da0295bedcd1
```

The client retries the start request, polls the same opaque job and prints `Report evidence: session-1, 3 figures`. Rerun with the same request ID to reopen that job after reconnecting while the initiating grant and source are eligible. For personal-trend qualification, the test suite uses a custom inclusive UTC date range, the two supplied synthetic session references and the checked synthetic aggregate. The prepared-evidence job state `ready` allows retrieval of that job's template and figures. Draft submission and publication have separate acceptance criteria.

The R fixture test regenerates both synthetic trend figures from the versioned session coverage and checks them against the bundled results. The HTTP suite exercises both report kinds, checks an interrupted lease and rejects publication by a stale generation. It also checks account suspension, source expiry, revoked grants, cross-driver and cross-client requests, and calls made with browser, chat-audience or read-only authority.

## Verification

Run the HTTP suite from `server`. It starts its own loopback service and uses a temporary database.

```powershell
uv run --locked pytest -q tests/test_mcp_local.py
```

With the service and report evidence worker running, run the browser check from `web`.

```powershell
$env:RAFIQ_MCP_ORIGIN='http://127.0.0.1:8765'
npm run test:e2e -- mcp-local.spec.ts
```

| Check | Local observation |
| --- | --- |
| Protected resource, S256, issuer, client, origin and resource | Discovery returned the configured resource and issuer. The HTTP checks rejected invalid client, redirect, resource, verifier and origin. |
| Consent and refresh | The HTTP suite exercised read only, author only, both and decline. Code exchange and refresh matched the approved scope. Zero selections, invalid and expired requests, a switched driver, and duplicate decisions granted no additional access. |
| Return and revocation | The browser loses a committed consent response, reloads its receipt, retries an interrupted handoff and completes the return to the reference client. Revocation denies the removed scope immediately and preserves the other scope. Reauthorizing the removed scope leaves previously issued tokens denied for that permission. A revocation before the return invalidates the pending authorization. |
| MCP client and tools | Reference Client 1.1.0 negotiates `2026-07-28`. The browser qualification exercises all four driving reads through the client. The HTTP qualification checks the exact data fields and safe failures for mismatched identities, cursors, expired sources and revoked grants. |
| Keyboard and reflow | Chromium at 320 CSS px with reduced motion checked consent controls, receipt focus, endpoint copy, setup disclosure, cancel focus and both revocations. Focus moves to the surviving permission and then to the MCP clients heading. |

## Clerk development qualification

Live Clerk CIMD remains pending access to an approved development instance and an HTTPS client metadata document. In that instance, enable CIMD discovery and pre-register the reference client as public with its exact authorized redirect. Configure the two custom scopes and keep consent required. Use an approved synthetic Clerk identity. Confirm the issuer, S256 discovery, resource binding at authorization and token verification, exact selected scopes on first authorization and refresh, existing-grant behavior, and a validated return. Clerk documents a binary consent submission, so qualify the independently selected scopes and recoverable receipt before activating the provider-backed flow. [Clerk CIMD configuration](https://clerk.com/docs/guides/configure/auth-strategies/oauth/client-id-metadata-documents) · [Clerk custom consent](https://clerk.com/docs/nextjs/guides/configure/auth-strategies/oauth/custom-consent-page)

The full J6 journey is tracked in [#110](https://github.com/alisameh05/RAFIQ/issues/110). Deployed HTTPS compatibility and hosting cost require public-release evidence.
