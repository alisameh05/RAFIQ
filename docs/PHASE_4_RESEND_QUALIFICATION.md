# Resend emergency email implementation evidence

[#92](https://github.com/alisameh05/RAFIQ/issues/92) exercises J3 from the admitted supervised simulator through the Resend request and back to D04 and D08. CI runs the HTTP adapter against a synthetic recipient with reserved addresses, synthetic names and test coordinates. The Resend-shaped callbacks use the Svix verifier with an isolated test key. [Resend send contract](https://resend.com/docs/api-reference/emails/send-email) · [Resend webhook verification](https://resend.com/docs/webhooks/verify-webhooks-requests)

## Verification

The implementation PR records the tested revision, runtime and review disposition. Review the fixture output alongside these expected results.

| Expected result | Fixture and evidence |
| --- | --- |
| A qualifying email attempt makes one provider call with the fixed observation message in HTML and plain text. | [Resend HTTP fixture](../server/tests/test_resend_alert.py) and [authenticated dispatch tests](../server/tests/test_resend_dispatch.py) |
| A valid sample just under 24 hours old can be included. Missing consent, missing or future samples, revoked consent, and a sample at the exact 24-hour boundary result in the unavailable sentence. Incident review contains only delivery state and timestamps. | [Consent, expiry and owner isolation tests](../server/tests/test_resend_dispatch.py) |
| The synthetic recipient renders a long name in a 320 px browser viewport at standard size and 200% CSS zoom. The alert leads, followed by a keyboard-accessible map link. The link navigates directly from a fresh browser context to the synthetic map endpoint. | [Authenticated J3 and recipient rendering](../web/tests/mon-01.spec.ts). CI uploads the synthetic recipient and D08 screenshots. |
| D08 shows Accepted, Unconfirmed at expiry, Delivered after a valid late receipt, and Failed after a bounce or suppression. An authenticated duplicate or an older acceptance leaves the current outcome intact. A tampered receipt and a conflicting message identity cannot set delivery state. Small provider clock differences preserve the provider timestamp. | [Receipt and ambiguity tests](../server/tests/test_resend_dispatch.py) and [J3 fallback and incident review](../web/tests/mon-01.spec.ts) |

## Email and product owner handoff

| Decision | Simulator value | Live owner action |
| --- | --- | --- |
| Sender display identity and subject | `RAFIQ <alerts@example.net>` and `RAFIQ drowsiness alert` | Emergency Channels and Product confirm the verified sending domain, display identity and subject. |
| Observation timestamp and time zone | ISO 8601 to seconds in UTC with an explicit offset | Product confirms wording, formatting and time zone with the channel owner. |
| Map presentation | **Open location in maps**, with a direct Google Maps search URL. Plain text puts the URL on its own line. | Emergency Channels and Product confirm map rendering, direct access and provider link tracking disabled for the sending domain. Check actual email clients, their text enlargement, and assistive technology. [Maps URL documentation](https://developers.google.com/maps/documentation/urls/get-started) |

**Live email gate · Pending.** Emergency Channels owns [#94](https://github.com/alisameh05/RAFIQ/issues/94). Use the [live email qualification record](PHASE_4_LIVE_EMAIL_QUALIFICATION.md) for the run steps, disposition and REL-04 handoff. Record the exact candidate, verified domain and sender, cost, consented inbox reference, received payload, corresponding signed provider evidence, date and reviewer. Include the supervised procedure and dispatch race review. Ali Sameh approves live activation separately.

The disposable fixture pairs the API with migration 0019. The migration keeps the legacy callback signature and receipts and adds the Resend message identity and callback. Qualify deployment ordering and rollback with representative retained evidence before wider use.
