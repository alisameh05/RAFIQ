# Emergency attempt qualification

[#90](https://github.com/alisameh05/RAFIQ/issues/90) exercises one J3 countdown from the admitted supervised simulator tab to a synthetic recipient. D04 displays the attempt outcome and D08 reads the outcome for the owner of the incident. Email and WhatsApp activation remain subject to independent qualification.

## Simulator decision and owner review

The simulator uses a 2-second single-use challenge, bounded by the 120-second sequence deadline. A final confirmation includes a qualifying and usable observation at most 1 second old. The browser obtains that observation from the current cue stream after the challenge response and requires it to be within the existing 250 ms continuous-sample gap. Use the server's recorded countdown start to enforce the full 15-second window. The browser keeps its tab identity in the document. The server also binds the attempt to the authenticated Clerk session that admitted the monitoring session.

The identity, session, and channel locks serialize the final checks with cancellation, session end, account changes, contact edits, channel qualification and recipient consent. Immediately after committing the durable claim, the same request checks eligibility, observation age, remaining time and its connection again before invoking the synthetic adapter. An invalidation that commits before this final check prevents the call. After that check, the request holds the locks through the bounded synthetic call. An interrupted or ambiguous claim has no recovery path to a provider call. A lost response is reconciled by reading the sequence. Ordinary synchronization, reconnect, worker claims and restore never confer dispatch authority. Restore revokes admissions and outstanding challenges before private reads resume, including when the snapshot predates a claim.

The requester approved these values for synthetic verification on 5 December 2026. The Emergency Channels and Browser Vision owners still need to review the challenge lifetime, the observable freshness and disconnect limits, and the final race boundary before live qualification. HTTPS can carry a fresh attestation and observe some request disconnects. The tab's physical state can change between observations, and the server can first learn of a network failure after the attempted call. Record both owner decisions and their evidence in the live qualification handoff. [Protocol](TRD.md#6-external-protocols) · [Supervised procedure](PHASE_4_SUPERVISED_PROCEDURE.md)

## Verification

Use two distinct synthetic drivers, deterministic browser cues, a local PostgreSQL fixture and an in-process allowlisted recipient. Stage all triggering cues in a simulator. The adapter accepts only the explicitly configured synthetic destination. It receives the fixed message with the observation time in UTC and the location-unavailable line. Driver evidence contains channel, contact order, status and timestamps. Credentials, destinations and precise coordinates stay out of evidence.

| Expected result | Verifying check |
| --- | --- |
| Dwell and cancellation precede the one authorized call. Dropping the HTTP reply after acceptance produces a status read and a visible Accepted outcome in D04 and D08. Another driver is denied. | [Authenticated J3 browser journey](../web/tests/mon-01.spec.ts) |
| Stale tab, expiry, edits, opt-out, restriction, end, cancellation, recovery, pause and camera loss produce zero calls. Competing confirmations produce one call. | [PostgreSQL dispatch cases](../server/tests/test_emergency_dispatch.py) |
| Disconnect after claim leaves a durable Pending outcome. Lost provider reply remains Unconfirmed at expiry. Sync replay, worker claims and recovery from a pre-claim snapshot produce zero re-sends. | [PostgreSQL interruption and recovery cases](../server/tests/test_emergency_dispatch.py) |

The implementation PR records the candidate revision, runtime, fixture references, observed results, and independent review. Emergency Channels owns the dispatch fixture and Browser Vision owns the observation checks. Provider receipts and qualification evidence are tracked in the separate channel issues.
