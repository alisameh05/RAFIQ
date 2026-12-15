# Held-out benchmark qualification and publication

**9 December 2026 (Cairo)** · [Issue #134](https://github.com/alisameh05/RAFIQ/issues/134) under [#122](https://github.com/alisameh05/RAFIQ/issues/122) · ANA-06 / MON-06 · FR-18 / AC-18 · SM-02–SM-05 · J5 · D16 · REL-03 / REL-04 handoff. [Benchmark policy](PRD.md#83-benchmark-and-behavior-policy) · [Study qualification plan](PHASE_0_STUDY_QUALIFICATION.md) · [D16 screen brief](design/screens/D16-SHAPE.md) · [TRD release gates](TRD.md#8-measurable-acceptance-and-release-gates) · [API benchmark contract](API.md#ana-06-local-benchmark-release-for-133)

This record tracks qualification and publication of the exact held-out benchmark aggregate for D16 and applicable reports. Raw participant recordings, consent forms, split manifests and scoring inputs remain in the institution-approved restricted study store and out of Git.

## Disposition for REL-03 and REL-04

| Gate | Disposition | Missing prerequisite | Accountable owner |
| --- | --- | --- | --- |
| Institutional approval, participant consent, stationary/simulator protocol, driver-disjoint 60/20/20 splits and prior-to-scoring freeze | **Pending** | No institutional approval, consent records, reserved study store, adjudicated label revision or 5-driver / 20-episode-per-class / 5-hour held-out manifest is recorded in the [qualification register](PHASE_0_QUALIFICATION_REGISTER.md) (STU-02). | Study coordinator, Institutional approver, Browser vision and Ali Sameh |
| Pinned R 10 Hz scoring, exposure, counts, uncertainty rules and normal vs degraded separation | **Pending** | Scoring pipeline and R engine are verified on synthetic fixtures; frozen held-out dataset inputs are not yet available. | Analytics and R with Browser vision |
| Windows 11 x64 reference floor (4 logical cores, 8 GB RAM, CPU-only, 720p/30 fps built-in camera) across latest patched current and previous Chrome majors, plus SM-02–SM-05 targets | **Pending** | No reserved reference laptop or recorded 30-minute runs on both Chrome majors exist (STU-01). | Browser vision and Study coordinator |
| Independent reviewer reproduction, class dispositions and Ali Sameh release approval | **Pending** | No held-out aggregate exists to reproduce, no independent reviewer is assigned (STF-01 / STF-11), and Ali Sameh has not approved a release candidate or partial-class release. Reaching remains separately gated. | Independent reviewer and Ali Sameh |
| Exact approved revision verified in D16 and applicable reports (including withheld and withdrawn states) and REL-03 / REL-04 evidence | **Pending** | Hosted D16 and hosted reports stay in `pending` until an approved non-synthetic release index is published via `RAFIQ_BENCHMARK_REGISTRY`. | Analytics, MCP/Reports and Release |

**Held-out benchmark stays pending.** Hosted accounts return `{"state": "pending"}` on `GET /api/v1/analysis/benchmark` (and `{"state": "missing"}` for explicit unknown or synthetic references) until `RAFIQ_BENCHMARK_REGISTRY` points to an approved, non-synthetic release index. Synthetic fixtures (`synthetic-controlled-release-v1`) are scoped strictly to CI and the local `local-fixture` and `local-live` profiles and cannot satisfy any row above.

## Engineering and synthetic evidence available

| Seam | Verification evidence |
| --- | --- |
| Pinned R 10 Hz scoring (`server/r/benchmark_score.R`, `server/r/score_benchmark.R`) | [R benchmark scoring tests](../server/tests/test_r_benchmark_score.py) verify confusion counts, class-unusable exclusions, coverage exposure, combined false warnings, nearest-rank p95 delay from dwell qualification and explicit missing-evidence rules. |
| Freeze/split validation, SM-02–SM-05 gates, R-to-publication packaging and withdrawal (`server/fixture/benchmark_qualification.py`) | [Held-out qualification tests](../server/tests/test_benchmark_qualification.py) verify driver-disjoint 60/20/20 splits, 5-driver / 20-episode / 5-hour minimums, Chrome major matrix enforcement, independent R parity (`abs_tol <= 1e-6`), SM-02–SM-05 gate checks, partial-class approval/withholding, pending-until-approved staging and withdrawal. |
| Hosted gate, D16 API and report parity (`server/fixture/benchmark_publication.py`, `server/fixture/accounts.py`, `server/fixture/mcp_reports.py`, `server/fixture/mcp_report_content.py`) | [Benchmark publication tests](../server/tests/test_benchmark_publication.py) verify private `no-store` reads, hosted pending default, synthetic exclusion in hosted mode, exact `ReleaseIndex` SHA-256 verification, withheld/withdrawn propagation blocking new and existing `personalTrend` reports and matching D16 drill-down. |
| D16 browser UI (`web/app/account/benchmark.tsx`) | [D16 Playwright tests](../web/tests/benchmark.spec.ts) verify all five baseline behaviors, keyboard selection, focus retention, withheld/unavailable/zero/pending/missing/retry states, semantic exact-value table parity and 320 px / 390 px reflow. |

## Prepare, score, reproduce and publish

1. **Institutional sign-off and freeze.** Study coordinator and institutional approver record consent, procedure and study-store access. Vision owner, annotation reviewer and Ali Sameh freeze the driver-disjoint 60/20/20 split manifest (at least 5 held-out drivers, 20 independently staged positive episodes per evaluated baseline behavior and 5 monitored hours), behavior catalog, annotation guide, model/runtime bundle, thresholds, matching rules (`10 Hz`, `predictedUnavailable`, `uncertainIntervals`) and warning policy before held-out scoring. Keep reaching excluded under its separate gate.
2. **Reference device runs.** Run representative 30-minute CPU-only sessions on Windows 11 x64 (4 logical cores, 8 GB RAM, built-in 720p/30 fps camera) across the latest patched current and immediately preceding Chrome Stable majors. Record `winver`, `chrome://version`, CPU/RAM, negotiated camera mode, candidate SHA, bundle/asset hashes and normal vs degraded run conditions.
3. **Score and stage pending aggregate.** Execute pinned R scoring and gate evaluation in the restricted environment:
   ```text
   python -m fixture.benchmark_qualification \
     --manifest <manifest.json> \
     --scoring-input <frozen-10hz-input.json> \
     --output-dir <release-dir> \
     --registry <release-dir>/benchmark_releases.json
   ```
   Without independent reproduction and Ali Sameh approval, the registry entry stays `"pending"` and discloses no aggregate. Degraded-condition runs stay separate and are recorded as `"withheld"` from normal release publication.
4. **Independent reproduction and approval.** An independent reviewer reruns pinned `server/r/score_benchmark.R` on the frozen input, confirms exact confusion/warning counts and numerical parity (`<= 1e-6`), records class dispositions (`drowsiness >= 90%/90%`, `distraction >= 85%/85%`, `phoneUse/eating/drinking >= 85%/80%`, `<= 2` false warnings/hour, `p95 <= 750 ms`, `>= 90%` normal overall coverage) and records the exact SHA-256 `digest` in `approvals.reproducedDigest`. Ali Sameh records approval of the exact release candidate (and any explicit decision to release fewer than the five baseline classes, leaving unapproved classes withheld). Re-running `benchmark_qualification` with the complete approvals transitions the release index entry to `"approved"`.
5. **Hosted publication and withdrawal check.** Point `RAFIQ_BENCHMARK_REGISTRY` to the approved release index in the hosted API environment (never a synthetic fixture). Verify the exact `releaseId`, metrics, counts, coverage, warning delay and limitations in D16 and a `personalTrend` report + PDF/Word exports. Verify `--withdraw` transitions the release to `"withdrawn"` (served as `"withheld"` on `getBenchmark` and blocking `personalTrend` authoring/review).

## Device and SM-02–SM-05 qualification worksheet

| Check | Target | Observed | Status |
| --- | --- | --- | --- |
| Current Chrome Stable major (Windows 11 x64, 4 logical cores, 8 GB RAM, CPU-only, 720p/30 fps) | Representative 30-min run; exact `chrome://version` & `winver` | Pending | Pending |
| Previous Chrome Stable major (same reference floor) | Representative 30-min run; exact `chrome://version` & `winver` | Pending | Pending |
| Split & sample minimums | Disjoint 60/20/20 target; >=5 held-out drivers, >=20 staged episodes/class, >=5 monitored hours | Pending | Pending |
| Drowsiness (SM-02) | Precision >= 90%, Recall >= 90% | Pending | Pending |
| Distraction (SM-02) | Precision >= 85%, Recall >= 85% | Pending | Pending |
| Active phone use (SM-02) | Precision >= 85%, Recall >= 80% | Pending | Pending |
| Eating (SM-02) | Precision >= 85%, Recall >= 80% | Pending | Pending |
| Drinking (SM-02) | Precision >= 85%, Recall >= 80% | Pending | Pending |
| False warnings (SM-03) | <= 2.0 combined false warnings per monitored hour | Pending | Pending |
| Visible warning delay (SM-04) | p95 <= 750 ms from labeled dwell qualification | Pending | Pending |
| Normal overall coverage (SM-05) | >= 90% usable observation coverage (degraded reported separately) | Pending | Pending |
| Reaching | Separately gated; excluded from baseline release | Excluded | Held |

## Candidate record

| Field | Value |
| --- | --- |
| Candidate SHA and CI run | Pending |
| Approved `releaseId` and aggregate SHA-256 `digest` | Pending |
| Institutional approval, consent and adjudication references | Pending |
| Frozen dataset, label, catalog, guide, bundle, policy, runtime and scoring versions | Pending |
| Held-out split counts (dev / cal / held-out drivers, staged episodes/class, monitored hours) | Pending |
| Chrome current & previous major builds and OS builds | Pending |
| Independent reviewer and reproduction date | Pending |
| Class dispositions and partial-release decision (if < 5 baseline classes) | Pending |
| Ali Sameh release approval reference and date | Pending |
| Privacy-safe restricted evidence reference | Pending |

## REL-03 and REL-04 handoff

Carry the **Disposition** table and exact approved `releaseId` / `digest` (or **Pending** status) into [REL-03](IMPLEMENTATION_GUIDE.md#phase-9--qualification-campus-rehearsal-and-public-promotion) and [REL-04](IMPLEMENTATION_GUIDE.md#7-day-17-approval-and-day-18-release-record). Keep D16 and hosted report evidence `pending` until every required row is **Passed**, an independent reviewer reproduces the aggregate, and Ali Sameh signs off on the exact candidate. Any change to the model bundle, warning policy, thresholds, dataset split or scoring implementation invalidates prior held-out evidence.
