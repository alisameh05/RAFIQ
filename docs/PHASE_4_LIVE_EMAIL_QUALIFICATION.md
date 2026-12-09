# Live email delivery qualification

**9 December 2026 (Cairo)** · [Issue #94](https://github.com/alisameh05/RAFIQ/issues/94) under [#87](https://github.com/alisameh05/RAFIQ/issues/87) · EME-04 · X01/D08 · FR-10/AC-10 · J3 · REL-04 handoff. [Alert policy](PRD.md#85-emergency-alerts-by-email) · [Dispatch protocol](TRD.md#6-external-protocols) · [X01 reference](design/screens/X01-REFERENCES.md) · [Implementation evidence](PHASE_4_RESEND_QUALIFICATION.md) · [Supervised procedure](PHASE_4_SUPERVISED_PROCEDURE.md) · [Dispatch race review](PHASE_4_DISPATCH_QUALIFICATION.md)

This record qualifies the exact release candidate with a synthetic incident and one consented test inbox. Resend acceptance, a signed delivery receipt and the recipient's inbox copy are three separate observations. Only a matching signed receipt sets **Delivered** in D08.

## Disposition for REL-04

| Gate | Disposition | Missing prerequisite | Accountable owner |
| --- | --- | --- | --- |
| Sender, domain, subject, time rendering and zero-project-cost terms | **Pending** | No controlled domain or DNS zone, Resend account, verified sender or captured free-tier send cap exists in the [qualification register](PHASE_0_QUALIFICATION_REGISTER.md) (DOM-01, IDN-04). | Emergency Channels with Platform and Release |
| Inbox receipt, D08 signed evidence, both location variants, direct map access and accessible rendering | **Pending** | Requires the verified sender, a deployed HTTPS callback origin with the signing secret (CB-02) and a consented test inbox. None is recorded. | Emergency Channels |
| Supervised procedure and dispatch decisions | **Pending** | Emergency Channels and Browser Vision approvals of the [procedure](PHASE_4_SUPERVISED_PROCEDURE.md), the 2-second challenge lifetime, the observation freshness and disconnect limits, and the final race boundary. | Emergency Channels and Browser Vision |
| Independent approval of live email activation | **Pending** | No live result exists to approve, and no reviewer independent of the operator is assigned (STF-01). | Ali Sameh (approves). Release (names the reviewer). |

**Live email stays held.** Contacts can still be saved and previewed. The REL-04 record for the email channel is **Pending**, not Passed. Synthetic fixtures, Resend test events and CI screenshots are engineering evidence and do not satisfy any row above. The candidate record below stays blank until a live run happens.

## Candidate and evidence available

| Item | Value |
| --- | --- |
| Reviewed source baseline | `master` at `e14c44be8357c924933f250e6c32106dd20fdc75` (email-only emergency, PR #144). Pin the exact revision again at the live run. |
| Local fixture and CI evidence | [Resend HTTP and receipt fixture](../server/tests/test_resend_alert.py), [dispatch and consent tests](../server/tests/test_resend_dispatch.py), [J3 browser journey](../web/tests/mon-01.spec.ts), and the [CI run for the baseline](https://github.com/alisameh05/RAFIQ/actions/runs/48280573663), which had not reported a conclusion when this record was written. |
| Deployed environment, API image digest and web deployment | None recorded. GitHub shows no deployments. |
| Schema | Migrations 0019 and 0025 carry the Resend identity and callback and the email-only contract. Qualify ordering and rollback with representative retained evidence. |

## Prepare the run

1. **Sender and cost.** Emergency Channels records the Resend plan and account owner, the verified sending domain with its SPF and DKIM status, the approved `from` identity, the subject and the monthly send cap. Release confirms the cap keeps project cost at zero, that no card is on file and that the domain is an approved RAFIQ-controlled or institution-provided one. Registering a paid domain needs Release approval first. Resend Free terms are published plan terms, so record the actual account. [Resend domains](https://resend.com/docs/dashboard/domains/introduction)
2. **Callback.** Platform provides the HTTPS API origin. Emergency Channels registers the `/webhooks/resend` endpoint for delivery, bounce, complaint and suppression events, stores the signing secret with its custodian in the approved environment, and keeps it out of Git and evidence. [Resend webhooks](https://resend.com/docs/webhooks/verify-webhooks-requests)
3. **Link tracking.** Confirm click and open tracking are disabled for the sending domain so the map link is the direct URL.
4. **Recipient.** The inbox owner gives written consent to receive the synthetic alert, and Release records an opaque recipient reference. The address stays in the restricted store. Use a mailbox the owner can open with the supported client and a screen reader. Add a second approved inbox only if the second-contact fallback is also exercised.
5. **Candidate.** Platform records the SHA, CI run, deployment ID, browser and API origins, API image digest, schema revision, runtime and browser versions, and a rollback reference. Confirm the deployed API uses the intended Resend credential and no other destination.
6. **Procedure.** Both owners confirm the [supervised procedure](PHASE_4_SUPERVISED_PROCEDURE.md) and the dispatch decisions. Stage every triggering cue while stationary or in a simulator. No vehicle is involved in this run.

## Run and record

Run on supported Windows 11 and Chrome with a synthetic driver and a synthetic name. Record each row as **Passed**, **Failed** or **Pending** with expected result, observed result and a privacy-safe evidence link.

| Check | Expected observation |
| --- | --- |
| Sender, subject, time | The inbox shows the approved display identity and subject. The body leads with the fixed alert, the same driver name in both positions and the observation time with an explicit offset (the baseline uses UTC to seconds). Product confirms the wording and time zone. |
| Acceptance | One qualifying attempt makes one Resend call and D04 and D08 show **Accepted**. Accepted never reads as delivered. |
| Inbox receipt | The alert arrives in the approved inbox. Record the arrival time and whether it landed in the inbox or spam. |
| Signed delivery evidence | A signed delivery event for the same message and attempt arrives. D08 changes to **Delivered** with the provider timestamp. Compare the receipt's message ID and attempt tag with the Resend dashboard record. If no signed event arrives before the 120-second deadline, D08 shows **Unconfirmed**. Record any later receipt separately. |
| Location variant: permitted | With precise sharing granted and a usable test location, the email shows **Open location in maps** and the plain-text part puts the URL on its own line. |
| Location variant: unavailable | With sharing withheld, expired or missing, the email contains exactly **Location unavailable.** and no coordinates or map link. |
| Direct map access | In a fresh browser profile with no RAFIQ or Clerk session, the link opens the map directly. The link goes through no tracking redirect. |
| Accessible rendering | The HTML and plain-text parts show the same text in the same reading order. Check 320 px width and 200% zoom, long-name wrapping, keyboard reach and visible focus on the link, screen-reader order and link purpose, link and text contrast in light and dark rendering, and at least two real clients. Record client and assistive technology versions. |
| Failure path | Use Resend's bounce and suppression test addresses, never a real contact. D08 shows **Failed**, the second contact is attempted only after that terminal failure, and no second send occurs for an ambiguous result. |
| Privacy | Evidence contains no inbox address, signing secret, raw provider payload, credential or precise coordinates. |

## Candidate record

Fill one record per environment and configuration. Keep restricted detail in the approved operations store. Link only a sanitized summary here.

| Field | Value |
| --- | --- |
| Candidate revision and CI run | Pending |
| Environment, deployment ID and API image digest | Pending |
| Resend plan, verified domain, approved sender, subject and send cap | Pending |
| Approved recipient reference and consent record | Pending |
| Run date and timezone offset | Pending |
| Operator and accountable owner | Pending · Emergency Channels |
| Independent reviewer and review date | Pending · named by Release |
| Expected and observed results per check | Pending |
| Supervised procedure and dispatch race decisions with approval references | Pending · Emergency Channels and Browser Vision |
| Privacy-safe evidence link | Pending |
| Ali Sameh's live activation approval, with date | Pending |

## REL-04 handoff

Carry the **Disposition** table into [REL-04](IMPLEMENTATION_GUIDE.md#7-day-17-approval-and-day-18-release-record) as the email gate. Activation requires every row **Passed**, an independent reviewer and Ali Sameh's separate approval for the exact candidate. A Pending or Failed row remains an explicit shortfall wherever live email is required, and live email stays held. Any new revision, sender, domain or contract change invalidates earlier live evidence for that scope. The next re-evaluation follows the Resend sender and callback checks in [E-14](PHASE_0_QUALIFICATION_REGISTER.md).
