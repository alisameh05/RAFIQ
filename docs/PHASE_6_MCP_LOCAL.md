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
| Developer client | RAFIQ Reference Client 1.2.0 |

The synthetic server uses preconfigured client metadata and exact redirect matching. It requires S256 PKCE for code exchange and checks the issuer and resource during token use. Open the client’s authorization page, sign in, choose a permission or decline, then use **Return to client**. The client validates the callback state and issuer, discovers the protocol revision, lists tools and prints the granted and refreshed scopes. Keep authorization URLs, callback codes and tokens out of evidence.

D23 lists each active client’s grants independently. Reauthorization adds newly approved permission to the active connection and issues a token for the scopes selected in that request. An existing token retains only its original scopes whose grant IDs are still active. Revoking and reauthorizing a permission creates a new grant ID.

If saving is interrupted, use **Check decision status**. A saved choice opens its receipt. If the request is still open, RAFIQ retires the earlier submission attempt before restoring the selected permissions for retry. If the status check is interrupted, the decision controls stay disabled until a check succeeds. After a failed return, reopen the same receipt and use **Return to client** again.

The fixture adds the consent attempt field to an existing SQLite database at startup or when reopening after a backup restore. Existing confirmed grants remain available under their original eligibility rules.

## Exercise scoped driving reads

Run the reference client with `--scope driving:read --exercise-reads` and authorize as Driver A. It uses page size one for `list_sessions` and `list_session_events`, reads each summary and requests its validated analytics. On a fresh fixture it reports three sessions, two with metrics, and two events. The HTTP suite also checks direct calls, cursor context, source expiry and revocation.

Session pages sort newest first. Event pages sort by relative start time. A cursor applies to its original driver, client, grant, tool and session, and depends on a still-eligible anchor. Start a fresh page sequence if the anchor becomes unavailable. A summary represents unavailable coverage as `null` and measured zero as `0`. Its incident count describes recorded incident IDs. Analytics omit unavailable figures and return `notReady` when a session has no validated figures. The summary, metrics and relative events follow the [PRD §8.8 allowlist](PRD.md#88-mcp-qualification-and-data-boundaries).

From `server`, run `Rscript --vanilla r/mcp_read_fixture.R` to regenerate the bundled synthetic metrics with the versioned [R session summary calculation](../server/r/session_summary.R). The R test suite regenerates and compares the file. Hosted ANA-01 validation belongs to [#101](https://github.com/alisameh05/RAFIQ/issues/101).

## Prepare evidence with an author-only grant

Issue [#104](https://github.com/alisameh05/RAFIQ/issues/104) covers REP-02 evidence preparation for the external X02 client. With the loopback service already running, start the worker from `server` using the same database file.

```powershell
uv run --locked python -m fixture.mcp_reports --database .venv/mcp-qualification.sqlite3
```

For the local handoff, Driver A supplies the observed synthetic session reference `10000000-0000-4000-8000-000000000003` directly to the client. From the repository root, run the following and approve **Author reports**. The grant exposes start, status, input retrieval, and draft submission. The service checks ownership and current eligibility for the supplied session reference.

```powershell
python ops/validation/mcp_reference_client.py --scope reports:author --exercise-report 10000000-0000-4000-8000-000000000003 --report-request-id 22a58e95-319b-4b68-8533-da0295bedcd1
```

The client retries the start request, polls the same opaque job and prints `Report evidence: session-1, 3 figures`. Rerun with the same request ID to reopen that job after reconnecting while the initiating grant and source are eligible. The fixture also checks personal-trend evidence for a custom inclusive UTC date range and two selected sessions.

The R fixture test regenerates both synthetic trend figures from the versioned session coverage and checks them against the bundled results. The HTTP suite exercises both report kinds, checks an interrupted lease and rejects publication by a stale generation. It also checks account suspension, source expiry, revoked grants, cross-driver and cross-client requests, and calls made with browser, chat-audience or read-only authority.

## Submit and review a checked report

For [#105](https://github.com/alisameh05/RAFIQ/issues/105), add `--submit-report` to the preceding reference-client command. It submits a stale template, verifies revision feedback, corrects the draft under a new submission ID and retries that accepted ID. After the worker publishes, open [Reports on the local fixture](http://127.0.0.1:8765/account/reports) as Driver A and select **Review report**. Expand each finding's evidence with Enter or Space. **Back to reports** returns focus to the original row when it remains eligible. A signed-in Driver B sees the same unavailable screen for this report and for an unknown identifier.

### Local contract for review

| Boundary | Fixture behavior and fields |
| --- | --- |
| Prepared inputs | `get_report_inputs` adds `inputVersion` (`report-input-1`), `draftVersion` (`report-draft-1`), `sectionVersions`, `allowedTitles` and `claimOptions` to the frozen evidence response. Every claim option names a section and one evidence ID. The session template groups usable coverage under `coverage` and incident count and drowsiness duration under `incidents`. The trend template groups the synthetic coverage mean under `trend`. Each of those sections has version `1`. |
| Draft | `submit_report_draft` takes the input, draft and template versions, with a section version per finding. Titles and claims come from the approved options. A finding may join approved sentences in the order of its same-section citations. The worker inserts every figure from frozen evidence. The tool returns up to 20 safe field errors for a revision. An identical submission ID and body replays the recorded outcome with current job state. A corrected draft uses a new ID. |
| Publication | One accepted draft per job. The worker checks the current lease generation, active account, original authoring grant and eligible frozen sources before writing one snapshot. The agent receives a job state and can retrieve its approved inputs while eligible. Before any draft arrives, agent state `ready` means the #104 evidence is prepared. Only an authorized owner sees a review link after publication. |
| List and lifecycle | D17 orders rows by creation time descending and opaque job ID descending as the tie-breaker. A cursor is bound to the current driver. D17 rechecks visible pages on refresh, pagination and when the window regains focus. A snapshot remains available to its eligible owner after revocation of the external agent's author grant. Revocation blocks uncompleted publication. Source loss withdraws a ready report immediately. Report expiry is capped at the earliest required source expiry. The local fixture can retain safe owner-only terminal status for up to 30 days beyond the job or report retention boundary. |
| Review and display | D18 exposes `report-snapshot-1`, the selected sessions' calendar-date span and time zone, scoped evidence links, methods, versions and limitations. For the trend mean, the provenance links only to sessions with measurable coverage, while the scope and limitations account for every selected session. The session coverage figure uses its frozen R denominator in milliseconds when available. An unreadable snapshot has no review or export affordance. |

The table records the implementation proposed for Reports, Analytics, Identity and Product UI review. Hosted approval of the versioned draft, mapping, lifecycle projection and display fields remains an explicit Phase 6 decision. The loopback test uses checked synthetic fixtures and does not exercise hosted Clerk, ANA-01 or export infrastructure.

## Prepare and download the reviewed report

Issues [#106](https://github.com/alisameh05/RAFIQ/issues/106) and [#107](https://github.com/alisameh05/RAFIQ/issues/107)
cover REP-03 and AC-19 on D18. Start the evidence worker with the render dependency group and the WeasyPrint native
dependencies for the platform. The `mcp-render-test` Docker target inherits the pinned Linux renderer and DejaVu Sans.
[WeasyPrint installation](https://doc.courtbouillon.org/weasyprint/stable/first_steps.html)

```powershell
uv run --locked --group render python -m fixture.mcp_reports --database .venv/mcp-qualification.sqlite3
```

Open a reviewed report and choose **Export PDF** or **Export Word (.docx)**. Both formats can prepare at the same time.
Each format shows its own preparation, readiness, retry and link expiry. Use **Check PDF status** or **Check
Word status** after an interrupted response. When a link expires, **Get new PDF link** or **Get new Word link**
rechecks eligibility and reuses the eligible artifact. Both downloads require the current authorized browser session,
including when requesting a byte range. Download links last five minutes or until the report expires, whichever is
earlier. Downloaded files stay under the driver's control. RAFIQ can withdraw future access to its copy, and the
driver manages any file already saved outside RAFIQ.

The worker uses the same frozen document shown in D18 for both formats and includes evidence from closed panels.
New synthetic personal-trend snapshots freeze the [versioned synthetic benchmark](../server/fixture/mcp_synthetic_benchmark.json)
at job creation. Previously published snapshots preserve their frozen benchmark. A required benchmark that is
missing or incomplete blocks new trend publication, review and export. The benchmark summarizes controlled
fixture values and is labeled synthetic. Applicable hosted reports require the approved ANA-06 aggregate.

SQLite retains private artifacts by report, snapshot fingerprint and format. Preparation uses a caller-generated
request key. Polling returns the existing session-bound link and its original deadline. Every attachment request
checks current account, report ownership and source eligibility before returning bytes or range metadata. The
worker clears expired link credentials and removes artifacts and receipts when their parent snapshot becomes
ineligible.

From `server`, run `uv run --locked --group render pytest -q tests/test_mcp_local.py tests/test_mcp_report_pdf.py tests/test_mcp_report_docx.py`
to verify both formats, their independent outcomes and private delivery. Hosted storage, capacity, project cost and
approved benchmark verification remain in [#101](https://github.com/alisameh05/RAFIQ/issues/101).

## Report withdrawal and recovery

[#108](https://github.com/alisameh05/RAFIQ/issues/108) covers REP-04, AC-13, AC-19 and AC-20 in the local J6 fixture.
The matrix records the behavior for Identity, Reports and Driver Records review.

| Change | Agent and in-flight work | Owner review and downloads |
| --- | --- | --- |
| Revoke **Author reports** | Only the affected grant loses its authoring tools. Its unfinished jobs stop, even after the driver authorizes the client again. **Read driving data** keeps its independent permission. | The eligible owner can still review and export a snapshot already published before revocation. An export of that snapshot can finish while the author grant is revoked. |
| Revoke **Read driving data** | The affected grant loses its general read tools. A separate author grant can still use evidence scoped to its own jobs. | Eligible snapshots and owner downloads stay available. |
| Lose a required session through deletion, expiry or loss of ownership | The job stops releasing evidence or accepting drafts. A stale worker cannot publish. | D17 and D18 remove access to the affected snapshot. Full and range requests through either format's existing link deny access before returning bytes or range metadata. An eligible owner can see safe terminal status. |
| Delete only a clip | Current report inputs depend on retained session and analysis metadata. Driver Records preserves that metadata on clip deletion. | Reports based on the retained metadata stay eligible. |
| Reach the report deadline | Evidence, publication and rendering stop. | The deadline is the earlier of 30 days from report creation or the expiry of a required source. The eligible owner can see the expired state. |
| Lose the active account or switch browser identity | An inactive account cannot author. | Current account and ownership are checked at every review and download. D17 and D18 clear stale content when revalidation detects access loss. |

The local worker clears invalidated evidence, drafts, documents and export receipts. It retains a minimal owner-only
status receipt for up to 30 days from terminal withdrawal or the retention deadline, whichever is sooner. A fresh
agent request using eligible sources can publish a separate snapshot with a new report ID. Existing report IDs and
download links cannot resolve to the new version. [Driver Records lifecycle checks](DAT_03_LIFECYCLE.md#acceptance-evidence)

Run `uv run --locked pytest -q tests/test_mcp_report_lifecycle.py` for the deterministic expiry, revocation, range
denial and regeneration checks. The Playwright check below also switches identities while D17 and D18 are open.
Contributor confirmation of the matrix remains part of the Phase 6 review.

### Isolated backup drill

[#109](https://github.com/alisameh05/RAFIQ/issues/109) exercises the recovery sequence for the same loopback
fixture using two synthetic drivers. The operator stores the access gate, worker epoch, replay cursor and
withdrawal journal in the current `<database>.recovery` SQLite file. Preserve that file when restoring the
application database. A withdrawal and its journal entry commit together. Replay applies each batch and advances
its cursor in one transaction. Both SQLite files use rollback journals. [SQLite attached transactions](https://www.sqlite.org/lang_attach.html)

From `server`, start the MCP service with a disposable database under `.venv`. Create a backup and keep the
printed backup ID. Exercise source deletion and suspension through the operator and grant revocation through
the driver’s MCP connections page. Use synthetic driver and session identifiers.

```powershell
$fixtureDb = '.venv/mcp-qualification.sqlite3'
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb backup
$backupId = Read-Host 'Backup ID'
```

Revoke the authoring grant before running the remaining commands.

```powershell
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb delete-source driver-a 10000000-0000-4000-8000-000000000003
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb suspend driver-a
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb close
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb restore $backupId
do {
    $result = uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb replay --batch-size 1
    if ($LASTEXITCODE -ne 0) { throw 'Replay failed. Keep the fixture closed.' }
} until ($result -eq "{'replayed': 0}")
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb reopen
uv run --locked python -m fixture.mcp_recovery_operator --database $fixtureDb purge
```

Run `replay` until it reports that it processed zero events. An interrupted run resumes after the last committed batch.
`reopen` rejects incomplete replay and reconciles retained reports, artifacts, links and stale leases before
opening access. Replayed session invalidation and token rotation keep old browser links and consumed
refresh tokens unusable. The local journal carries withdrawal and authorization changes, and the fixture
recovers positive report and export state from the selected snapshot. Keep the fixture closed if any
restore or reconciliation step fails.

The worker runs purge during normal operation. The operator can also run it directly. Active cleanup removes
ineligible report and export data and orphaned export records. Each registered backup is eligible for disposal
at 29 days from capture, allowing a day for retries before the 30-day deadline. Purge can recover from an
interrupted local backup write or removal and retires journal entries once all remaining backups have
incorporated them. If replay stays paused until a withdrawal approaches its deadline, purge applies the
overdue replay prefix and disposes its artifacts while access stays closed. The journal contains synthetic
identifiers, credential hashes and event times. The local drill uses temporary SQLite files and an advanced
fixture clock. Hosted encrypted backup storage,
independent failure domains, key recovery and provider purge remain release qualification under
[TRD §7](TRD.md#7-infrastructure-deployment-and-recovery).

Run `uv run --locked pytest -q -s tests/test_mcp_report_recovery.py` to produce the sanitized evidence. The
local-fixture CI job prints the tested candidate SHA.

| Boundary | Expected and observed in the synthetic drill |
| --- | --- |
| Pre-withdrawal snapshot and interrupted replay | The backup held both report formats. The operator exited after one committed event and resumed the other two. Reopen rejected incomplete replay and direct requests stayed closed across startup. |
| Retry old work and access | Direct review, accepted work, old PDF and Word links, full and range requests released zero unauthorized bytes. The unaffected driver regained review and both eligible downloads, including the original export receipts. Previous workers stayed fenced, invalidated browser access stayed denied, and an in-flight range response released zero bytes after a withdrawal committed. |
| Retained copies, orphan outputs and repeat purge | The invalidated active exports and drafts were absent. The stale render never became downloadable. Purge removed the synthetic orphan output and interrupted backup remnant, removed the managed backup at simulated day 29, and returned zero on a repeat. A paused replay reached the purge deadline with access closed and the withdrawn bytes disposed. |

## Verification

Run the HTTP suite from `server`. It starts its own loopback service and uses a temporary database.

```powershell
uv run --locked pytest -q tests/test_mcp_local.py
```

With just the loopback service running, use the following from `web` to check D24 consent recovery without starting the render worker.

```powershell
$env:RAFIQ_MCP_ORIGIN='http://127.0.0.1:8765'
npm run test:e2e -- mcp-local.spec.ts --grep 'consent recovery keeps'
```

Start the service and render worker with a fresh database. Install Poppler and put `pdftotext` on PATH, or
set `RAFIQ_MCP_PDF_PYTHON` to a Python executable with `pypdf` installed. CI uses Poppler in its existing render
container. Set `RAFIQ_MCP_ARTIFACTS` to a disposable directory if you need copies for visual inspection. Run
the browser check from `web`.

```powershell
$env:RAFIQ_MCP_ORIGIN='http://127.0.0.1:8765'
npm run test:e2e -- mcp-local.spec.ts
```

| Check | Local observation |
| --- | --- |
| Protected resource, S256, issuer, client, origin and resource | Discovery returned the configured resource and issuer. The HTTP checks rejected invalid client, redirect, resource, verifier and origin. |
| Consent and refresh | The HTTP suite exercised read only, author only, both and decline. Code exchange and refresh matched the approved scope. Zero selections, invalid and expired requests, a switched driver, and duplicate decisions granted no additional access. |
| Interrupted save | The HTTP check rejected a late submission after status recovery and returned the same new attempt when the status response was lost. At 320 CSS px, Chrome kept the decision controls disabled through the lost response, then restored the original read-only choice and keyboard focus. Reference Client 1.2.0 negotiated `2026-07-28`, discovered the four read tools and refreshed with only `driving:read`. |
| Return and revocation | The browser loses a committed consent response, reloads its receipt, retries an interrupted handoff and completes the return to the reference client. Revocation denies the removed scope immediately and preserves the other scope. Reauthorizing the removed scope leaves previously issued tokens denied for that permission. A revocation before the return invalidates the pending authorization. |
| MCP client and tools | Reference Client 1.2.0 negotiates `2026-07-28`. The browser qualification exercises all four driving reads through the client. The HTTP qualification checks the exact data fields and safe failures for mismatched identities, cursors, expired sources and revoked grants. |
| Keyboard and reflow | Chromium at 320 CSS px with reduced motion checked consent controls, receipt focus, endpoint copy, setup disclosure, cancel focus and both revocations. Focus moves to the surviving permission and then to the MCP clients heading. |
| Draft and review | The reference-client journey covers revision and publication. The HTTP checks cover stale versions, fabricated claims, extra fields, foreign citations, concurrent first submission and a dropped response, lease reclaim, last-moment authority loss, creation-order paging, trend provenance, owner-only review and incomplete snapshots. The browser checks independently open evidence panels, jump to a source, restore focus on a later page and clear Driver A’s list after an account switch. |

## Clerk development qualification

Live Clerk CIMD remains pending access to an approved development instance and an HTTPS client metadata document. In that instance, enable CIMD discovery and pre-register the reference client as public with its exact authorized redirect. Configure the two custom scopes and keep consent required. Use an approved synthetic Clerk identity. Confirm the issuer, S256 discovery, resource binding at authorization and token verification, exact selected scopes on first authorization and refresh, existing-grant behavior, and a validated return. Clerk documents a binary consent submission, so qualify the independently selected scopes and recoverable receipt before activating the provider-backed flow. [Clerk CIMD configuration](https://clerk.com/docs/guides/configure/auth-strategies/oauth/client-id-metadata-documents) · [Clerk custom consent](https://clerk.com/docs/nextjs/guides/configure/auth-strategies/oauth/custom-consent-page)

[Local J6 candidate evidence](PHASE_6_J6_EVIDENCE.md) records the results for
[#110](https://github.com/alisameh05/RAFIQ/issues/110). Deployed HTTPS compatibility and hosting cost require
public-release evidence.
