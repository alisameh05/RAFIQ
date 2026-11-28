# Landing film release qualification

**Pending · film unpublished** · 28 November 2026 (Cairo) · [Issue #38](https://github.com/alisameh05/RAFIQ/issues/38) · ACC-06 · NFR-04 · [P01 public entry](SCREENS.md#p01-public-entry) · REL-04 input. The Pen references are the launch ending `dYJ5V` and film ending `mXNJd`. [RAFIQ Pen canvas](https://app.pen.dev/s/fZ1Fr2k_GIRpAwvABYPvw8LcwmOajmza6vjtx0ivitU)

## Disposition for REL-04

| Release evidence | Status | Owner and next check |
| --- | --- | --- |
| Approved asset set and copy | **Pending**. The approved manifest, final poster, film, English WebVTT revisions and clearance references are outstanding. | Asset owner supplies the matching files and provenance. Product UI verifies the set and obtains sign-off. Release checks the copy and claims. Check at the Day 6 approval review on 1 December 2026 (Cairo), or when the set is available. |
| Hosted candidate and privacy-safe player and caption check | **Pending**. Approved HTTPS environment, deployment ID, source SHA, effective configuration, approved test identity if needed, browser evidence and independent hosted reviewer are outstanding. | Platform provides the deployment details. Release approves the exact candidate, names an independent reviewer and records the check at the Day 6 review. Product UI runs the hosted checks once the candidate and asset set are ready. |
| Release-owner disposition | **Pending · hold film activation**. Ali Sameh's exact-candidate approval is outstanding. The launch ending remains the release default. | Release carries this record into REL-04. Ali Sameh reviews the asset clearance and independent hosted evidence before approving activation against their exact revisions at the release review. |

Keep `RAFIQ_LANDING_FILM` unset or `false` on the public deployment. **Join RAFIQ** follows the existing signup configuration from the launch ending. Keep the film held if a required asset, approval or hosted check is outstanding, or if a deployed asset must be rolled back. [Landing configuration](ACCOUNT_ENTRY_TEST.md#public-landing-film) · [Release review](IMPLEMENTATION_GUIDE.md#7-day-17-approval-and-day-18-release-record)

## Asset manifest and approvals

**Approved manifest reference** · Pending from Product UI. Link the approved manifest here when available. If the full record is restricted, publish the sanitized evidence reference.

| Required item | Evidence for the exact candidate | Status and owner |
| --- | --- | --- |
| Poster | Signed-off P01 composition, immutable revision or SHA-256, deployed path, original source, rights holder and permission for public web use. Cover any third-party branding or imagery. | Pending · Asset owner supplies, Product UI and Release sign off. |
| Final film | Signed-off cut with immutable revision or SHA-256, deployed path, rights holder, provenance and public web clearance for all included visuals, audio, branding and any appearances. | Pending · Asset owner supplies, Product UI and Release sign off. |
| English captions | Matching WebVTT revision or SHA-256, deployed path and permission to publish. Record who checked completeness and synchronization of dialogue and relevant sounds against the exact signed-off cut. | Pending · Asset owner supplies, Product UI verifies against the final cut. |
| Landing and film copy and claims | Exact approved copy revision and evidence supporting any performance claims on the landing ending, poster or in the film. Record the Release approval reference. | Pending · Product UI supplies, Release approves. |

Confirm all three deployed asset revisions match the same approved manifest before activation. Check the same-origin paths under `/landing/film/`, the poster and video media types, video byte ranges for seeking, and the `text/vtt` English caption response. Record the effective landing film and signup configuration with the deployment. [Asset and configuration contract](ACCOUNT_ENTRY_TEST.md#public-landing-film)

## Hosted acceptance checks

Run in the approved HTTPS environment against the recorded candidate and asset revisions. Compare its held and film-enabled test configurations in supported Chrome on Windows 11. Use a fresh browser session and an approved test identity where the CTA reaches approved test signup. Simulate failures in the test browser so visitors and the hosted media are unaffected. [Accessibility floor](EXPERIENCE.md#accessibility-floor)

| Check | Expected outcome and evidence to capture | Hosted result |
| --- | --- | --- |
| Launch ending and default CTA | With the flag held, and with each required input absent in the controlled test configuration, reach the configured destination with the keyboard. Confirm film controls and media requests are absent. Record the destination and its signup state. | Pending · candidate and test access. |
| Accessible playback and real captions | Confirm the poster and named Play action. Use only the keyboard to start playback, pause, seek, toggle English captions, close the player and continue to the CTA. Confirm visible focus, no autoplay, focus return, readable English cues and synchronization across the final cut. Capture a sanitized captioned playback reference with checked cue times. | Pending · candidate, matched asset set and independent review. |
| Desktop, narrow layout, zoom and motion fallback | Verify player controls, captions and CTA on desktop and at 320 CSS px, at 200% browser zoom, with reduced motion, and with graphics motion unavailable. Record browser version, viewport, zoom and motion settings. Check for clipped controls, unreadable cues and horizontal overflow. | Pending · candidate and supported browser run. |
| Video and caption failures | In separate runs, fail the hosted film request and then the hosted caption request. Check the status message, keyboard access to Retry, recovery once the request is restored, and **Join RAFIQ** reaching its configured destination in each failure state. Record the failed request and observed fallback with a sanitized screenshot or trace. | Pending · candidate and approved failure simulation. |

Record the expected and observed outcome, **Passed**, **Failed** or **Pending**, check timestamp with time zone, test setup, approved test identity or fixture reference, operator, independent reviewer and evidence link per run. Include the exact candidate SHA and deployment ID, environment, relevant runtime and configuration versions, and poster, film and caption revisions. Use **Failed** for an executed check that misses its expected result and record the retest condition. Use **Pending** when evidence or approval is outstanding and keep the next owner and check date current. Release records the disposition and Ali Sameh's decision for that exact set. [Release evidence fields](IMPLEMENTATION_GUIDE.md#5-traceability-and-release-evidence)

## Evidence checked on 28 November 2026

- The Phase 0 HTTPS handoff records hosting approval as Pending. GitHub listed no deployments or environments, and the connected Vercel scope returned no project by RAFIQ name or repository. The reviewed source contained only the synthetic film and WebVTT under the test fixtures. No approved hosted candidate or asset manifest was available in these sources. [HTTPS handoff](PHASE_0_VALIDATION_CANDIDATE.md) · [Implementation and asset handoff](ACCOUNT_ENTRY_TEST.md#public-landing-film)
- **Passed · synthetic implementation check.** The merged source `99cbaa050ea6622282716ae8a50b6928f202a2cf` ran the held, missing-video, missing-captions and ready configurations on the isolated Ubuntu 24.04 Next.js 16.4.6 browser fixture, 28 November 2026 at 12:27 UTC. The Playwright step passed and uploaded the synthetic browser evidence. The fixture assertions cover the default CTA, keyboard playback, English cues, narrow layout, zoom, reduced motion and separate video and caption failures. Ali Sameh independently approved the implementation in PR #52. That review covers the synthetic evidence and implementation. Hosted results, live media approval and activation remain Pending. [Merged-source CI](https://github.com/alisameh05/RAFIQ/actions/runs/46144621157) · [Synthetic browser evidence](https://github.com/alisameh05/RAFIQ/actions/runs/46144621157/artifacts/15263321526) · [Implementation review](https://github.com/alisameh05/RAFIQ/pull/52)
- The engineering fixture revisions below identify a generated color-pattern film and its matching poster and English track in the merged source. [Synthetic fixture files](../web/tests/fixtures/)

| Synthetic fixture | SHA-256 |
| --- | --- |
| `landing-film.png` | `3b8707bf547b9206380c16c663b4ead39f68ead3eb0405df9642363728e41377` |
| `landing-film.webm` | `eccb346fde90d6f0ce832268cf802904394a69df072dafc8d75e1cc81c15846f` |
| `landing-film.vtt` | `3e3f1b8cce3f3f7ce1e9e087b4a2ec48849568a561115c7c6c2849268596def5` |
