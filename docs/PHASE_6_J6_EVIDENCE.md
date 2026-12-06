# Phase 6 local J6 evidence

6 December 2026 · [Issue #110](https://github.com/alisameh05/RAFIQ/issues/110) · [Phase 6 parent #101](https://github.com/alisameh05/RAFIQ/issues/101) · REP-01 through REP-04 · AC-19, AC-20 and NFR-05.

## Candidate and configuration

- Runtime and browser test revision `fad31d81d2586acd194d74b7dbff5d2b5d53e944`. Ran a fresh SQLite database on the developer PC with a separate render worker and the `127.0.0.1` loopback fixture. Windows 10 22H2 build `19045.6466`, Chrome `158.0.8127.108`, Playwright `1.65.1`, Python `3.14.10` and R `4.6.1`. The browser and the local issuer shared `http://127.0.0.1:8779` with MCP at `/mcp`.
- Client-neutral RAFIQ Reference Client `1.2.0` used stateless Streamable HTTP `2026-07-28`, JSON-RPC, S256 PKCE and loopback callbacks on ports `8766` and `8767`. The fixture registered `reference-client.example` and `second-client.example` and seeded synthetic Driver A and Driver B.
- Driver A's session ends in `0003`. The all-history UTC trend selects sessions ending in `0001`, `0002` and `0003`. Paused observation is unavailable in `0001`. Zero coverage in `0002` contributes to the mean. Driver B owns the distinct fixture ending in `0004`.
- Evidence used [`session-summary-v1`](../server/r/session_summary.R), the [R session fixture](../server/r/mcp_read_fixture.R), [`synthetic-trend-1`](../server/fixture/mcp_trend_results.json) and benchmark `synthetic-controlled-v1` with `synthetic-annotations-v1` and `synthetic-scoring-v1`. The template versions were `session-1` and `personal-trend-1`, with `report-input-1`, `report-draft-1` and `report-snapshot-1`.
- WeasyPrint `70.0` used DejaVu Sans `2.37` for PDF body text. python-docx `1.2.0` used Arial for Word styles. pypdf `6.21.4` and an independent OOXML reader extracted the downloaded content. Visual inspection used Poppler page renders and the local Word-compatible viewer.

## Expected and observed outcomes

| Acceptance boundary | Expected | Observed |
| --- | --- | --- |
| X02, D24 and D23 | Discover the issuer and tools, approve only selected permissions, refresh with the same scope and revoke each permission independently. Resolve a lost consent response and interrupted return without duplicate access. | The reference client discovered the issuer and completed first consent and handoff. Its read/author grant returned three sessions, two sessions with analytics and two events. An author-only grant refreshed with exactly four authoring tools and prepared evidence for the supplied session. D23 confirmed separate revocations. HTTP checks verified that a revoked permission could not return after refresh and that the surviving permission remained usable. |
| X02 job ownership and revision | Let only the initiating grant reopen its job. Reject an obsolete draft and accept the corrected submission once. | Driver B with the same client and Driver A with the second client each received the generic unavailable result for both job status and inputs. Each accepted session and trend draft was retried with the original submission ID. In both cases the same job reached ready. |
| D17 and D18 with actual PDF and DOCX files | Open the published job as its owner. Compare the same report metadata, claims, sources, methodology, limitations, and benchmark against both attachments. | The browser selected each D17 row by the job returned by the client, saved both downloads, and reopened collapsed evidence to compare content. Session coverage was `0.75` over `8000 ms`, with exactly `1` incident and `2000 ms` observed drowsiness. The trend mean was `0.375` across two measurable sessions. Benchmark counts matched exactly. The checked unrounded figures matched the expected inputs within absolute error `0.000001`. |
| Missing benchmark and hosted boundary | Prevent publication if required evidence is missing. Keep synthetic benchmark evidence out of the hosted account API. | A missing or incomplete benchmark returned `notReady` without creating a job. A previously prepared trend without a frozen benchmark failed before publication. The hosted account application constructed locally returned HTTP `404` for MCP, report and export writes carrying the synthetic benchmark and loopback token. |
| Interrupted work, source withdrawal and expiry | Reuse the request after interruption. Stop releasing bytes when a source is lost, a link expires, or the account changes. | Playwright recovered an interrupted prepare and file request and retried Word independently. Deterministic HTTP tests withdrew the source during rendering, denied full and range requests at the exact link deadline, reissued an eligible link and confirmed recovery after backup replay. Unauthorized callers received zero report bytes. |
| Keyboard, focus, reflow and motion | Complete consent, return, report review, exports and revocation with keyboard controls and predictable focus. Keep content in view at narrow width and zoom. | Chrome exercised D17, D18, D23, D24 and the X02 callback at `320` CSS px and `200%` CSS zoom in a `640` px viewport. Interactive pages checked tab focus while zoomed. Reduced-motion mode had no running animations on checked screens. Visual review of session and trend samples covered two pages per file. |

## Downloaded artifacts

| Snapshot ID | PDF SHA-256 | DOCX SHA-256 |
| --- | --- | --- |
| `413ba98e-0c7d-4476-b51a-6b4004459372` | `6ab7bce52150a28580661fd7f902fde6136ac16273381f5adddc1a752d2db8e5` | `9de57dd0f139d98880332b229c35030a6b6cf4dbcceb6dbe2af07611be4ddd42` |
| `8741ba3d-0506-4292-af55-f17470fead1c` | `a0b80306738e1310ead932837ebca183d237fd9e5d2d816fbe89b3e71820bf52` | `cf903383a2f5507524c6329619fbb1bca0e48f1fbb3289b96e3406e3719500dc` |

## Checks and remaining release evidence

- Both J6 Playwright tests and all 76 focused MCP HTTP, PDF, DOCX, withdrawal, recovery and R checks passed. Web type checking, ESLint on the J6 spec and Git whitespace checks passed. Full-stack suites require the separately configured PostgreSQL and web fixture.
- Independent review requested from `alisameh05` on the #110 pull request. Keep integrated ANA-01 R results, approved ANA-06 benchmark evidence, deployed Clerk CIMD / HTTPS compatibility and hosting cost under [#101](https://github.com/alisameh05/RAFIQ/issues/101) and REL-04.
- Campus demo qualification needs its own evidence. Public activation requires Ali Sameh's approval of the exact public candidate against the release gates. [Implementation guide](IMPLEMENTATION_GUIDE.md#phase-6--scoped-mcp-and-report-authoring-review-and-exports)
