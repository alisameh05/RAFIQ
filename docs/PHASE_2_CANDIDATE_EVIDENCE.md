# Phase 2 candidate evidence

The integration branch `feature/65-phase-2-integration` starts at `4404fbd9a2975cd182a2ed284ff5c38179626578`. Its baseline includes merged PR #64 and the passing baseline RAFIQ CI gate. A final candidate and its hosted evidence are pending. [Baseline PR](https://github.com/alisameh05/RAFIQ/pull/64) · [Baseline CI run](https://github.com/alisameh05/RAFIQ/actions/runs/46624589481)

For the final review, record the integration head, `master` base, tested merge revision, image digests, schema, bundle and policy IDs. Record the environment, workload, observed result, timestamp, owner, independent reviewer and a privacy-safe evidence link for each row. Changes to the candidate or setup require a check of which evidence still applies. [Issue #65](https://github.com/alisameh05/RAFIQ/issues/65) · [Acceptance appendix](https://github.com/alisameh05/RAFIQ/issues/53#issuecomment-7247801073)

## Acceptance rows

Every row has final status **Pending** until the named evidence applies to the exact candidate.

| Acceptance | Evidence needed | Owner for review |
| --- | --- | --- |
| AC-04 · D02 setup | Eligible stationary admission, exact replay, denial/dismissal/missing/busy/disconnected camera, low light and framing, file and initialization failure, offline and authority changes, cancel/focus, and effective clip preference. | Browser Vision, Identity, Records and Media |
| AC-04 · D03 end and authority | End from active and paused states, Stay and End focus, camera closure before sync, stale result rejection, stationary delegated action and revocation. | Browser Vision, Records, Product and Emergency |
| AC-05 · CPU observation | Exact signed-off model bundle, detector reference parity, all five positives and contrasts, independent unavailability, overlaps and bounded scheduling on the reference device. | Browser Vision and independent reviewer |
| AC-06 · camera loss | Immediate warning and emergency qualification clearance, camera loss recorded as exposure, restored view stays paused, manual resume starts fresh dwell, and deliberate pause remains distinct. | Browser Vision, Emergency and Records |
| AC-07 · policy and warning | Threshold edges, overlaps, acknowledgment, recurring warnings, exact linked records, saved audio/visibility, non-color cues and reduced motion. | Browser Vision, Product and Records |
| AC-08 · offline operation | Thirty continuous minutes on both supported Chrome builds on the reference camera with local warnings, bounded queues, exactly one durable result per eligible record, and separate reload, close and crash recovery runs. | Browser Vision, Records and Platform |
| AC-08 / AC-02 · privacy | Ciphertext and wrapped keys, fresh same-driver device authority, cross-account denial, suspension and reinstatement, expiry and revocation. Include database runtime-role evidence. | Identity, Records and Platform |
| AC-08 / AC-11 · durability | Partial batches, missing parents, immutable retries, conflicting writes, complete finalization, runtime restart and compatible rollback. | Records and Platform |
| AC-11 · summary | Known overlap and coverage examples through the ordinary UI/API/R journey, validated publication, lease loss, retry, restart and source revocation. | Analytics and Records |
| J2 · media | Effective session decline, optional clip states, withdrawal, cap and readiness independence. Supply DAT-01/03 integrated evidence. | Media and Records |
| NFR-04 · accessibility | Keyboard, screen reader, focus, high zoom/reflow, audio-off and reduced-motion checks across D02/D03/D05/D06, including authorized Back restoration. | Product UI and accessibility reviewer |
| AC-18 / SM-02–05 · study | Approved and consented split by driver, five held-out drivers, 20 positive episodes per class, five hours, adjudicated labels and candidate freeze, exact independent rerun and true gate passing thresholds. | Study coordinator, institutional approver, Browser Vision, Analytics and Ali Sameh |

## Candidate and handoff gates

| Gate | Required handoff or dependency |
| --- | --- |
| Engineering and hosted CI | Run pinned web, backend, PostgreSQL and R checks, fresh and populated migrations, worker reclaim/restart and the hosted RAFIQ CI gate on the final merge revision. |
| Reference device | Reserve Windows 11 x64 with four logical cores, 8 GB RAM and its integrated 720p/30 fps camera. Record the current and previous patched Chrome majors and test CPU-only. |
| Held-out performance | Drowsiness precision/recall at least 90%/90%, distraction 85%/85%, and phone use, eating and drinking each 85%/80%. At most two false combined warnings per monitored hour, p95 qualification-to-visible delay at most 750 ms, and usable coverage at least 90%. |
| Reaching | Obtain a human-reviewed MON-07 disposition. Keep reaching and repeated yawning disabled until the applicable approval. Route the disposition to REL-04. |
| Staging and release | Rehearse J1 on isolated HTTPS once issue #11 supplies it. Record the Day 6 disposition, denial/recheck and refusal. Link the separately owned seven-day journey, capacity, restore and lifecycle evidence. [Isolated staging issue](https://github.com/alisameh05/RAFIQ/issues/11) |
| Downstream handoff | Obtain acknowledgment from DAT-01 and Emergency for warning/session records, DAT-04/ANA-04 for committed sources, ANA-06 for scoring, and REL-04 for reaching. |

## Decisions held by owners

- Records and Identity need to approve the production wrapping-key custody model, driver/device binding, rotation, revocation and authorized recovery.
- Records, Vision and Identity need to settle an interruption before the first durable observation and the recovery path for changed authority after ambiguous admission.
- Records and Analytics need to approve encrypted parent references, completeness rules, a manifest that supports the intended offline workload, and the least-privilege projection R can read. The existing 200-ID manifest limit needs a qualified replacement or capacity decision.
- Media and Product need to approve recording status and withdrawal behavior with DAT-01/03.
- Vision, Emergency, Product and the institutional approver need to approve supervisor delegation, the passive motion procedure and revocation evidence.
- Study owners need to approve the scoring rules for unavailable predictions and uncertain intervals, freeze the study protocol and approve the exact held-out candidate. Ali Sameh approves the final release candidate.
