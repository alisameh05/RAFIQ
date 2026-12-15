# RAFIQ API specification

**Status.** Implementation contract proposed for review. Product requirements, operating limits, and release gates are inherited from the PRD and TRD. Route names, schemas, and the provisional choices in §18 are introduced here. This repository contains planning documents. Runtime, scale, and provider qualification depend on the evidence in TRD §8.

## 1. Overview and Scope

RAFIQ supports private controlled driving sessions, incident review, analysis, reports, and a limited internal administration surface. The [PRD](PRD.md) governs product behavior. The [TRD](TRD.md) governs technical guarantees and release targets. [ARCHITECTURE](ARCHITECTURE.md) governs module ownership and deployment boundaries. [EXPERIENCE](EXPERIENCE.md) governs screen flows and state presentation. [DESIGN](DESIGN.md) supplies visual references, with RAFIQ-specific warning, chart, and focus design tracked in EXPERIENCE.

Consumers include the Next.js driver and admin applications, a compatible authorized MCP client, the Python worker and R process, identity services, and qualified alert and optional chat providers. Supervisors use delegated controls in the already configured session on the driver’s device. Contacts receive messages directly through eligible channels.

## 2. API Architecture Decision

**ADR API-01.** Adopt HTTPS REST/JSON for product operations, HTTP binary transfer for authenticated private files, bounded polling for durable job status, Streamable HTTP for MCP, and provider webhooks for delivery and identity events. Use in-process interfaces within FastAPI, transactional PostgreSQL job claims across the worker boundary, and versioned JSON across the Python-to-R process boundary. The browser owns live camera processing, warnings, the monitoring clock, and immediate safety-related controls.

This design follows the module and deployment model in ARCHITECTURE §§3 and 8, preserves offline operation under PRD FR-08 and TRD §2, and supports the pending, ready, and unavailable views in EXPERIENCE. Browser clients fetch bounded projections for known views. SQL-backed jobs carry immutable inputs and status across restarts without operating a second messaging service. FastAPI retains control of file authorization at the expense of gateway bandwidth. Polls add some latency and request volume, which must fit measured load and zero-cost quotas.

| Alternative | Assessment for RAFIQ and revisit condition |
| --- | --- |
| GraphQL | Flexible ad hoc queries add resolver authorization and query-cost controls for views with known fields. Revisit if measured read composition costs persist across multiple independently evolving consumers. |
| gRPC | A typed binary protocol fits independent high-volume services. In-process calls and the versioned R process boundary cover the current deployment. Revisit after a measured reason to split services. |
| tRPC | Shared TypeScript types are useful within a TypeScript deployment. The API here is Python and also serves protocol-neutral consumers. Generate HTTP client types from OpenAPI. |
| WebSockets | Bidirectional push brings reconnect, authorization refresh, and connection capacity work. Warning and session controls are on-device and hosted jobs tolerate periodic status reads. Revisit with a measured need for bidirectional hosted interaction. |
| Standalone SSE | One-way push could improve progress latency at higher scale. Polling has a simpler authorization and recovery path. Revisit if measured poll load or delay exceeds a qualified operating budget. MCP may use request-scoped SSE under its own protocol. |
| WebRTC | A peer media channel has no required consumer. Capture is local and replay uses consented, retained objects. Revisit only with an approved live media requirement. |
| Webhooks | Appropriate for asynchronous provider events after signature verification, durable recording, and deduplication. Apply provider retry and acknowledgment rules. |
| External queue or event broker | PostgreSQL supports durable claims and atomic job insertion with source writes. Revisit if contention, backlog, or isolation goals cannot be met by measured tuning within the deployment constraints. |

## 3. Communication Architecture

```mermaid
flowchart LR
    Driver["Driver browser · local monitoring"] -->|HTTPS JSON and authenticated bytes| Api["FastAPI · driver and media"]
    Admin["Admin browser"] -->|HTTPS JSON and session-bound MFA| Ops["FastAPI · admin"]
    Agent["Authorized agent"] -->|MCP Streamable HTTP| Mcp["FastAPI · MCP"]
    Clerk["Clerk"] -->|Verified identity and signed events| Api
    Clerk -->|OAuth token verification| Mcp
    Alerts["Resend"] -->|Signed callbacks| Hook["FastAPI · integrations"]
    Api -->|Qualified send| Alerts
    Api -->|Consented request| Chat["Qualified chat provider"]
    Api -->|Authorized private gateway| Object["Private object storage"]
    Api & Ops & Mcp & Hook -->|Scoped queries and durable commits| Db[("Supabase PostgreSQL")]
    Db <-->|Leased jobs and validated results| Worker["Python worker"]
    Worker <-->|Versioned JSON| R["Rscript"]
```

An HTTPS request returns a committed result or a durable status reference. Private data is fetched from FastAPI. Authorization and object resolution happen before private bytes leave the gateway. The browser keeps the configured offline session, status, and encrypted queue locally. Browser pause, cancellation, and recovery take effect immediately. Fresh online emergency confirmation is a separate, time-sensitive boundary.

## 4. API Design Principles

- Use `/api/v1` for product REST, with `/api/v1/admin` for administration, `/webhooks/...` for provider-attributed callbacks, and `/mcp` for the independent MCP protocol. Stable operation IDs are used in this document’s traceability tables. Use JSON `camelCase`. Success responses are typed resources, projections, or items-and-cursor pages. Binary and redirect responses use their documented media type.
- Use UUIDs for client-created device, session, sync-event, and clip IDs and for other RAFIQ UUID resources. Provider identifiers and MCP job IDs are opaque to clients. Absolute timestamps are RFC 3339 UTC in responses. Elapsed timestamps are integer milliseconds relative to the session clock. Calendar date bounds use the supplied IANA zone. Units, denominator, and precision travel with R results. Preserve unrounded values for eligibility checks.
- Reject unrecognized product input fields and enforce bounded lists, valid identifiers, parent relationships, and release-specific catalog values. Provider envelope fields follow provider schemas. Obtain the caller and owner from verified authority. Use body payloads for secrets, exact email lookup, and rich private filters. Avoid sensitive values in URLs and logs.
- Require `Idempotency-Key` for job starts, export requests, and support messages. Bind it to effective caller, operation, and the canonical request. An identical authorized retry yields the original logical outcome, and changed input under the same key gives `409`. The scope remains bounded by the resource’s lifetime and the supported retry horizon. Persist device, session, clip, and sync replay identities in their own contracts. Recheck authority on replays.
- Return an opaque `X-Request-Id` on hosted responses. Honor `Retry-After` for throttling, unavailable dependencies where a retry hint is available, and asynchronous polling. See §§10–13 for response and lifecycle rules.

## 5. Authentication and Authorization

| Caller | Authority | Release boundary |
| --- | --- | --- |
| Public visitor | Clerk signup, verification, sign-in and recovery | Only qualified providers are advertised. Private RAFIQ operations require verified authority. |
| Driver | Verified Clerk browser session presented as a bearer token to REST and the private gateway | Resolve subject to the driver, check current eligibility, action, owners and parents, consent, source, and lifecycle. Set transaction-local PostgreSQL RLS context under the restricted runtime role. |
| Supervisor | Explicit session-local delegation on the same device | Pause, acknowledge regular warnings, and cancel pending alerts. The stationary driver alone starts, resumes, ends, authorizes or revokes delegation, and uses private review and settings. Delegation ends at revocation or session end. |
| Compatible MCP client | Clerk OAuth CIMD, S256 PKCE, explicit per-scope consent and current access token | Validate issuer, audience/resource, status, expiry, client, driver, and current grant. Use distinct `driving:read` and `reports:author` scopes for the two product grants. Bind report work to its initiating driver, client, and authoring grant. |
| Admin | Verified Clerk identity, active separate admin principal, and FastAPI TOTP verification bound to the Clerk session | Apply current Owner or Staff grants on each request. Support plus suspension permission is required for suspension and reinstatement. Require fresh verification for sensitive changes. |
| Provider or worker | Verified callback signature or restricted workload identity | Verify the provider/account and match the expected event or destination. Workers receive only authorized job inputs and publish under a current lease. |

The browser clears decrypted views and active keys across tabs on sign-out, account change, or known suspension. An already configured offline session retains local warnings within its supported limit. Reinstatement requires fresh sign-in and fresh MCP consent, with normal queue eligibility checks. TOTP enrollment and recovery outputs are private, single-use where applicable, and excluded from logs. Keep driver, staff, and OAuth authority distinct even if the same verified person uses multiple surfaces.

## 6. API Contract Catalog

| Module | Operations and local or internal responsibilities |
| --- | --- |
| M01 Accounts and Access | Account status and onboarding, profile and preferences, account deletion, Clerk identity events, and narrow authorized support bridge to M09. |
| M02 On-device Monitoring | Local readiness, asset verification, camera preview and inference, warn, pause, manually resume, acknowledge, and delegated controls. Emit versioned observation records to M03. No hosted live-control interface. |
| M03 Session Records and Sync | Register and unwrap device keys, start, sync, finalize, list, inspect timeline and incident detail, delete. Own durable records and receipts. |
| M04 Clips and Media | Read and update consent, register clip metadata, upload, list and inspect private clips, stream ranges, delete. Capture and unused buffer remain local. |
| M05 Emergency Mode | Read and edit ordered contacts, show fixed preview and channel status, prepare and confirm an eligible attempt, read recorded sequence, receive signed delivery events. Local qualification and cancellation feed the live dispatch guard. |
| M06 Analytics and Evaluation | Dashboard landing and ready session result, overview, What-If sources and runs, Studio datasets and runs, eligible aggregate exports, approved benchmark. R computes results internally. |
| M07 MCP and Reports | Protected resource metadata, scoped MCP read and report tools, browser connection discovery and revocation, driver report status, review, export and retrieval. |
| M08 Optional Chat | Provider status, initiate and complete link, consent, send or close temporary chat, disconnect. |
| M09 Administration | Admin entry, invitations, TOTP, recovery, grants, health, readiness, adoption, support lookup and actions, and Owner audit. |
| M10 Platform Operations | Internal job claim and completion, telemetry, purge and restore coordination. Interface to M09 through bounded authorized projections. |

## 7. Detailed Endpoint / Operation Specifications

<details>
<summary>HTTP operation index</summary>

| Module | Method and path | Operation ID |
| --- | --- | --- |
| M01 | `GET /api/v1/account` | `getAccount` |
| M01 | `GET /api/v1/account/controlled-use` | `getControlledUse` |
| M01 | `PUT /api/v1/account/controlled-use` | `acceptControlledUse` |
| M01 | `GET /api/v1/account/workspace` | `getDriverWorkspace` |
| M01 | `GET /api/v1/account/links/{link_id}` | `resolveWorkspaceLink` |
| M01 | `POST /api/v1/account/readiness` | `prepareReadinessHandoff` |
| M01 | `PATCH /api/v1/account` | `updateAccount` |
| M01 | `GET /api/v1/account/preferences` | `getPreferences` |
| M01 | `PUT /api/v1/account/preferences` | `putPreferences` |
| M01 | `DELETE /api/v1/account` | `deleteAccount` |
| M01 | `POST /webhooks/clerk` | `receiveClerkEvent` |
| M03 | `PUT /api/v1/devices/{deviceId}/key` | `registerDeviceKey` |
| M03 | `POST /api/v1/devices/{deviceId}/key/unwrap` | `unwrapDeviceKey` |
| M03 | `PUT /api/v1/sessions/{sessionId}` | `startSession` |
| M03 | `POST /api/v1/sessions/{sessionId}/sync` | `syncSession` |
| M03 | `PUT /api/v1/sessions/{sessionId}/finalization` | `finalizeSession` |
| M03 | `GET /api/v1/sessions` | `listSessions` |
| M03 | `GET /api/v1/sessions/{sessionId}` | `getSession` |
| M03 | `GET /api/v1/sessions/{sessionId}/timeline` | `getTimeline` |
| M03 | `GET /api/v1/sessions/{sessionId}/incidents/{incidentId}` | `getIncident` |
| M03 | `DELETE /api/v1/sessions/{sessionId}` | `deleteSession` |
| M03 | `GET /api/v1/sessions/{sessionId}/export` | `exportSessionDataset` |
| M04 | `GET /api/v1/recording-consent` | `getRecordingConsent` |
| M04 | `PUT /api/v1/recording-consent` | `putRecordingConsent` |
| M04 | `PUT /api/v1/clips/{clipId}` | `registerClip` |
| M04 | `PUT /api/v1/clips/{clipId}/content` | `uploadClip` |
| M04 | `GET /api/v1/clips` | `listClips` |
| M04 | `GET /api/v1/clips/{clipId}` | `getClip` |
| M04 | `GET /api/v1/clips/{clipId}/content` | `playClip` |
| M04 | `DELETE /api/v1/clips/{clipId}` | `deleteClip` |
| M05 | `GET /api/v1/emergency/settings` | `getEmergencySettings` |
| M05 | `PUT /api/v1/emergency/contacts/{contactId}` | `putEmergencyContact` |
| M05 | `DELETE /api/v1/emergency/contacts/{contactId}` | `deleteEmergencyContact` |
| M05 | `PUT /api/v1/emergency/contact-order` | `putEmergencyContactOrder` |
| M05 | `PUT /api/v1/emergency/location-consent` | `putLocationConsent` |
| M05 | `POST /api/v1/sessions/{sessionId}/emergency/confirmation` | `prepareEmergencyAttempt` |
| M05 | `POST /api/v1/sessions/{sessionId}/emergency/attempts` | `confirmEmergencyAttempt` |
| M05 | `PUT /api/v1/sessions/{sessionId}/emergency/sequences/{sequenceId}/invalidation` | `invalidateEmergencySequence` |
| M05 | `PUT /api/v1/sessions/{sessionId}/emergency/sequences/{sequenceId}` | `beginEmergencySequence` |
| M05 | `GET /api/v1/sessions/{sessionId}/emergency/sequences/{sequenceId}` | `getEmergencySequence` |
| M05 | `GET /api/v1/sessions/{sessionId}/emergency/sequences` | `listRecordedEmergencySequences` |
| M05 | `GET /api/v1/sessions/{sessionId}/emergency/attempts?incidentId=…` | `listEmergencyAttempts` |
| M05 | `POST /webhooks/resend` | `receiveResendEvent` |
| M06 | `GET /api/v1/dashboard` | `getDashboard` |
| M06 | `GET /api/v1/sessions/{sessionId}/analytics` | `getSessionAnalytics` |
| M06 | `POST /api/v1/analysis/personal-overview` | `resolvePersonalOverview` |
| M06 | `GET /api/v1/analysis/what-if/sources` | `listReplaySources` |
| M06 | `GET /api/v1/analysis/what-if/sources/{sessionId}` | `getReplaySource` |
| M06 | `POST /api/v1/analysis/what-if/sources/{sessionId}/thresholds/validation` | `validateReplayThresholds` |
| M06 | `POST /api/v1/analysis/what-if/runs` | `startSimulation` |
| M06 | `GET /api/v1/analysis/what-if/runs` | `listSimulations` |
| M06 | `GET /api/v1/analysis/what-if/runs/{jobId}` | `getSimulation` |
| M06 | `GET /api/v1/analysis/studio/datasets` | `listStudyDatasets` |
| M06 | `POST /api/v1/analysis/studio/runs` | `startStudy` |
| M06 | `GET /api/v1/analysis/studio/runs` | `listStudies` |
| M06 | `GET /api/v1/analysis/studio/runs/{jobId}` | `getStudy` |
| M06 | `GET /api/v1/analysis/studio/runs/{jobId}/export` | `downloadStudyAggregate` |
| M06 | `GET /api/v1/analysis/benchmark` | `getBenchmark` |
| M07 | `GET /.well-known/oauth-protected-resource/mcp` | `getMcpResourceMetadata` |
| M07 | `POST /mcp` | `handleMcp` |
| M07 | `GET /api/v1/connections/mcp` | `getMcpConnections` |
| M07 | `DELETE /api/v1/connections/mcp/grants/{grantId}` | `revokeMcpGrant` |
| M07 | `GET /api/v1/reports` | `listReports` |
| M07 | `GET /api/v1/report-jobs/{jobId}` | `getReportStatus` |
| M07 | `GET /api/v1/reports/{reportId}` | `getReport` |
| M07 | `POST /api/v1/reports/{reportId}/exports` | `createReportExport` |
| M07 | `GET /api/v1/reports/{reportId}/exports/{exportId}` | `getReportExport` |
| M07 | `GET /api/v1/reports/{reportId}/exports/{exportId}/downloads/{downloadId}` | `downloadReportExport` |
| M08 | `GET /api/v1/connections/chat` | `getChatConnections` |
| M08 | `POST /api/v1/connections/chat/{provider}/link` | `startChatLink` |
| M08 | `POST /api/v1/connections/chat/{provider}/link/completion` | `completeChatLink` |
| M08 | `PUT /api/v1/connections/chat/{provider}/consent` | `putChatConsent` |
| M08 | `POST /api/v1/connections/chat/{provider}/messages` | `sendChatMessage` |
| M08 | `DELETE /api/v1/connections/chat/{provider}/conversations/{conversationId}` | `closeChat` |
| M08 | `DELETE /api/v1/connections/chat/{provider}` | `disconnectChat` |
| M09 | `GET /api/v1/admin/entry` | `getAdminEntry` |
| M09 | `POST /api/v1/admin/invitations` | `createAdminInvite` |
| M09 | `POST /api/v1/admin/invitations/redemption` | `redeemAdminInvite` |
| M09 | `POST /api/v1/admin/mfa/enrollment` | `startAdminEnrollment` |
| M09 | `POST /api/v1/admin/mfa/enrollment/verification` | `verifyAdminEnrollment` |
| M09 | `POST /api/v1/admin/mfa/verification` | `verifyAdminTotp` |
| M09 | `POST /api/v1/admin/mfa/recovery` | `recoverAdminMfa` |
| M09 | `GET /api/v1/admin/staff` | `listStaff` |
| M09 | `PUT /api/v1/admin/staff/{adminId}/access` | `putStaffAccess` |
| M09 | `POST /api/v1/admin/staff/{adminId}/mfa/reset` | `resetStaffMfa` |
| M09 | `GET /api/v1/admin/health` | `getServiceHealth` |
| M09 | `GET /api/v1/admin/release-readiness` | `getReleaseReadiness` |
| M09 | `POST /api/v1/admin/adoption` | `resolveAdoption` |
| M09 | `POST /api/v1/admin/support/accounts/lookup` | `lookupSupportedAccount` |
| M09 | `POST /api/v1/admin/support/accounts/{accountId}/messages` | `sendSupportMessage` |
| M09 | `PUT /api/v1/admin/support/accounts/{accountId}/status` | `changeAccountLifecycle` |
| M09 | `GET /api/v1/admin/audit` | `listAdminAudit` |
| M09 | `GET /api/v1/admin/audit/options` | `getAdminAuditOptions` |

</details>


The OpenAPI block below is the HTTP wire contract. Its operation descriptions, reusable parameters, response examples, and schemas apply together with §§8–14. Each operation with no request-body declaration accepts no product body. Each operation with no parameter declaration has no operation-specific parameters. The global security requirement is a verified driver bearer session unless overridden. The MCP transport uses the linked MCP binding and tool contracts in §9.

### Binary transfer example

A request with `Authorization: Bearer <driver-session>` and `Range: bytes=0-1023` to `GET /api/v1/clips/8e3a6200-4d85-4abd-a790-000000000007/content` returns `206 Partial Content`, `Content-Type: video/webm`, `Accept-Ranges: bytes`, `Content-Range: bytes 0-1023/128000`, and `Content-Length: 1024` followed by the selected bytes. A full upload uses `PUT` on the same content path with the registered 128000-byte video-only WebM and `Content-Type: video/webm`. Downloaded reports use the PDF or DOCX media type and `Content-Disposition: attachment`.

<details>
<summary>OpenAPI 3.1 contract</summary>

```yaml
openapi: "3.1.2"
info:
  title: "RAFIQ API"
  version: "1.0.0-proposed"
  description: "Product REST, private bytes, provider callbacks and the MCP HTTP binding. Operation authority is detailed by x-authority and section 5."
servers: [{"url":"https://api.rafiq.example","description":"Illustrative host. Deploy each surface only to its approved origin."}]
security: [{"driverSession":[]}]
tags: [{"name":"M01","description":"Accounts and Access"},{"name":"M02","description":"On-device Monitoring"},{"name":"M03","description":"Session Records and Sync"},{"name":"M04","description":"Clips and Media"},{"name":"M05","description":"Emergency Mode"},{"name":"M06","description":"Analytics and Evaluation"},{"name":"M07","description":"MCP and Reports"},{"name":"M08","description":"Optional Chat"},{"name":"M09","description":"Administration"},{"name":"M10","description":"Platform Operations"}]
paths:
  "/api/v1/account":
    get:
      operationId: "getAccount"
      tags: ["M01"]
      description: "Return the current eligibility gate after checking the Clerk session and its verified primary email. First resolution creates a stable driver account for the Clerk subject. Unverified sessions receive a verification-required problem without account fields. Restricted accounts receive the standard restricted problem with the published support contact."
      x-authority: "Clerk session · account status only"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Account"}
              example: {"accountId":"8e3a6200-4d85-4abd-a790-000000000001","status":"active","displayName":"Nour Ahmed","registeredEmail":"nour@example.net","verified":true,"acceptedVersion":"controlled-use-1","requiredVersion":"controlled-use-1","supportContact":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    patch:
      operationId: "updateAccount"
      tags: ["M01"]
      description: "Update the current eligible driver's display name after checking the verified Clerk session and current controlled-use acceptance. Trim surrounding whitespace and reject a blank name or fields outside displayName."
      x-authority: "Verified eligible driver · current owner and action"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/AccountPatch"}
            example: {"displayName":"Nour Ahmed"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Account"}
              example: {"accountId":"8e3a6200-4d85-4abd-a790-000000000001","status":"active","displayName":"Nour Ahmed","registeredEmail":"nour@example.net","verified":true,"acceptedVersion":"controlled-use-1","requiredVersion":"controlled-use-1","supportContact":null}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    delete:
      operationId: "deleteAccount"
      tags: ["M01"]
      description: "Confirm account deletion in the driver experience, revoke access immediately, and commit lifecycle and purge intent. Clear local private state after acknowledgment. Administrative support cannot call this operation for another account."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AccountDeletion"}
              example: {"state":"accessRevoked"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/account/deletion":
    get:
      operationId: "getAccountDeletion"
      tags: ["M01"]
      description: "Reconcile an uncertain account deletion using the current verified subject. Return only active or accessRevoked. An owner with a committed deletion receipt can read this status while the same Clerk session remains verifiable. No account or driving data is returned."
      x-authority: "Verified Clerk subject · its own deletion receipt"
      responses:
        "200":
          description: "Current account deletion status."
          headers:
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"type":"object","required":["state"],"properties":{"state":{"type":"string","enum":["active","accessRevoked"]}}}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/account/controlled-use":
    get:
      operationId: "getControlledUse"
      tags: ["M01"]
      description: "Read the current plain-text publication for review before explicit acceptance."
      x-authority: "Verified eligible driver · onboarding access"
      responses:
        "200":
          description: "Current controlled-use publication."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ControlledUseConditions"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "503": {"$ref":"#/components/responses/Http503"}
    put:
      operationId: "acceptControlledUse"
      tags: ["M01"]
      description: "Record acceptance for the currently published controlled-use version. Retry the same version safely. Return a conflict if the version changed."
      x-authority: "Verified eligible driver · onboarding access"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/Acceptance"}
            example: {"version":"controlled-use-1","accepted":true}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Account"}
              example: {"accountId":"8e3a6200-4d85-4abd-a790-000000000001","status":"active","displayName":"Nour Ahmed","registeredEmail":"nour@example.net","verified":true,"acceptedVersion":"controlled-use-1","requiredVersion":"controlled-use-1","supportContact":null}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/account/workspace":
    get:
      operationId: "getDriverWorkspace"
      tags: ["M01"]
      description: "Resolve the private Dashboard for the current driver."
      x-authority: "Verified eligible driver · current controlled-use acceptance"
      responses:
        "200":
          description: "Authorized Dashboard context."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/DriverEntryContext"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/account/links/{link_id}":
    get:
      operationId: "resolveWorkspaceLink"
      tags: ["M01"]
      description: "Resolve an unexpired, undeleted workspace link owned by the current eligible driver. Return the same unavailable problem for a malformed, unknown, expired, deleted or other-owner link."
      x-authority: "Verified eligible driver · current controlled-use acceptance · current link owner"
      parameters:
        - name: "link_id"
          in: "path"
          required: true
          schema: {"type":"string","format":"uuid"}
      responses:
        "200":
          description: "Authorized Dashboard context."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/WorkspaceLinkContext"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/account/readiness":
    post:
      operationId: "prepareReadinessHandoff"
      tags: ["M01"]
      description: "Resolve authorized stationary readiness context without starting monitoring."
      x-authority: "Verified eligible driver · current controlled-use acceptance"
      responses:
        "200":
          description: "Authorized stationary readiness context."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/DriverEntryContext"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/account/preferences":
    get:
      operationId: "getPreferences"
      tags: ["M01"]
      description: "Return general monitoring preferences. The browser tests whether a preferred built-in camera is available locally. The initial values are automatic camera selection (null), warning audio off and Default visibility."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Preferences"}
              example: {"cameraDeviceId":null,"warningAudio":false,"warningVisibility":"enhanced"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    put:
      operationId: "putPreferences"
      tags: ["M01"]
      description: "Replace general preferences for subsequent sessions. The browser checks device availability and the API validates the opaque camera ID and warning presentation values. Concurrent writes use the last committed replacement. The release supplies live thresholds and policy."
      x-authority: "Verified eligible driver · current owner and action"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/Preferences"}
            example: {"cameraDeviceId":null,"warningAudio":false,"warningVisibility":"enhanced"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Preferences"}
              example: {"cameraDeviceId":null,"warningAudio":false,"warningVisibility":"enhanced"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/webhooks/clerk":
    post:
      operationId: "receiveClerkEvent"
      tags: ["M01"]
      description: "Verify Svix headers against the raw body and configured Clerk instance. Deduplicate verified deliveries and reconcile lifecycle against the Clerk Backend API. Preserve deletion and current restriction against stale updates. After a restriction is lifted, require a Clerk session created after reinstatement. Ignore authenticated unrelated events."
      x-authority: "Verified clerk callback"
      security: [{"clerkSignature":[]}]
      parameters: [{"$ref":"#/components/parameters/SvixId"},{"$ref":"#/components/parameters/SvixTimestamp"},{"$ref":"#/components/parameters/SvixSignature"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ProviderIdentityEnvelope"}
            example: {"object":"event","instance_id":"ins_example","type":"user.updated","timestamp":1795800000000,"data":{"id":"user_example_y5z8","updated_at":1795800000000}}
      responses:
        "200":
          description: "Authenticated callback was applied durably, already recorded, or safe to ignore. Empty body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/devices/{deviceId}/key":
    put:
      operationId: "registerDeviceKey"
      tags: ["M03"]
      description: "Bind a browser-generated random 256-bit key to the verified driver/device and return its authenticated encrypted wrap. Identical key registration is replay-safe. Reject rebinding to a different key or owner. The browser persists only the wrapped form."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathDevice"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/DeviceKeyInput"}
            example: {"dataKey":"c2FtcGxlLWtleS1mb3ItZG9jcy1vbmx5LTAwMDAwMDA=","keyVersion":"wrap-1"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/DeviceKey"}
              example: {"deviceId":"8e3a6200-4d85-4abd-a790-000000000002","keyVersion":"wrap-1","wrappedKey":"wrap_example_Gf23v33"}
        "201":
          description: "Resource created."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/DeviceKey"}
              example: {"deviceId":"8e3a6200-4d85-4abd-a790-000000000002","keyVersion":"wrap-1","wrappedKey":"wrap_example_Gf23v33"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/devices/{deviceId}/key/unwrap":
    post:
      operationId: "unwrapDeviceKey"
      tags: ["M03"]
      description: "After same-driver eligible online reauthentication, validate the registered device and the exact wrap/version bound to it. Return the usable key to memory over TLS. Apply a no-store response and redact key input, output, and errors."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathDevice"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/KeyUnwrapRequest"}
            example: {"keyVersion":"wrap-1","wrappedKey":"wrap_example_Gf23v33"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/UnwrappedKey"}
              example: {"deviceId":"8e3a6200-4d85-4abd-a790-000000000002","keyVersion":"wrap-1","dataKey":"c2FtcGxlLWtleS1mb3ItZG9jcy1vbmx5LTAwMDAwMDA="}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/sessions/{sessionId}":
    put:
      operationId: "startSession"
      tags: ["M03"]
      description: "Admit the client-generated session UUID after current controlled-use acceptance, active account, device binding, stationary readiness, recording decision and revision, and approved asset/policy checks. Supervised mode requires independent eligibility. Replay identical admission without re-creating an ended session."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/StartSession"}
            example:
              deviceId: "8e3a6200-4d85-4abd-a790-000000000002"
              startedAt: "2026-11-10T09:00:00Z"
              versions:
                catalog: "baseline-1"
                model: "fixture-1"
                policy: "stationary-1"
              readiness:
                cameraReady: true
                assetsReady: true
                stationary: true
                recordingDecision: "granted"
                operatingMode: "stationary"
                supervisorDelegated: false
              consentRevision: "consent-2"
              monitoringTabId: "8e3a6200-4d85-4abd-a790-000000000018"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Session"}
              example:
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                startedAt: "2026-11-10T09:00:00Z"
                endedAt: null
                state: "active"
                analyticsState: "pending"
                lastDurableObservationMs: null
                versions:
                  catalog: "baseline-1"
                  model: "fixture-1"
                  policy: "stationary-1"
        "201":
          description: "Resource created."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Session"}
              example:
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                startedAt: "2026-11-10T09:00:00Z"
                endedAt: null
                state: "active"
                analyticsState: "pending"
                lastDurableObservationMs: null
                versions:
                  catalog: "baseline-1"
                  model: "fixture-1"
                  policy: "stationary-1"
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
    get:
      operationId: "getSession"
      tags: ["M03"]
      description: "Return current owned session details and sync/analytics state for refresh. Expires with session metadata."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Session"}
              example:
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                startedAt: "2026-11-10T09:00:00Z"
                endedAt: "2026-11-10T09:20:00Z"
                state: "ended"
                analyticsState: "ready"
                lastDurableObservationMs: 1200000
                versions:
                  catalog: "baseline-1"
                  model: "fixture-1"
                  policy: "stationary-1"
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
    delete:
      operationId: "deleteSession"
      tags: ["M03"]
      description: "Commit immediate denial for the session and its dependent resources, preserve deletion precedence on replay, and enqueue purge. An already acknowledged owner-scoped deletion remains idempotent while its deletion receipt exists."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/sessions/{sessionId}/sync":
    post:
      operationId: "syncSession"
      tags: ["M03"]
      description: "Check the session/device/version envelope, then validate, durably commit, and acknowledge each item in request order. An invalid envelope yields no item outcomes. An accepted envelope reports item-level retry, invalid, conflict, or permanent ineligibility without rolling back other committed items. Verify parent identifiers, relative and capture times, versions, and lifecycle."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/SyncBatch"}
            example:
              schemaVersion: 1
              deviceId: "8e3a6200-4d85-4abd-a790-000000000002"
              versions:
                catalog: "baseline-1"
                model: "fixture-1"
                policy: "stationary-1"
              items: [{"itemId":"8e3a6200-4d85-4abd-a790-000000000019","capturedAt":"2026-11-10T09:05:15Z","kind":"observationInterval","payload":{"startMs":295000,"endMs":315000,"state":"usable","reason":null,"observableBehaviors":["drowsiness"]}}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SyncResult"}
              example:
                receipts: [{"itemId":"8e3a6200-4d85-4abd-a790-000000000019","outcome":"committed"}]
                session:
                  sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                  startedAt: "2026-11-10T09:00:00Z"
                  endedAt: null
                  state: "active"
                  analyticsState: "pending"
                  lastDurableObservationMs: 315000
                  versions:
                    catalog: "baseline-1"
                    model: "fixture-1"
                    policy: "stationary-1"
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "413": {"$ref":"#/components/responses/Http413"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions/{sessionId}/finalization":
    put:
      operationId: "finalizeSession"
      tags: ["M03"]
      description: "Submit after flushing eligible required records and identify those items in the finalization manifest. The server verifies owned committed receipts for the supplied IDs and resolves observation and event references before marking the session ended. Live and synthetic observation intervals tile [0, elapsedMs] contiguously on a single monotonic session clock; normal finalization sets endedAt = startedAt + elapsedMs, while interruption recovery uses the last durable interval end. Replay identical finalization safely."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/Finalization"}
            example: {"kind":"normal","endedAt":"2026-11-10T09:20:00Z","elapsedMs":1200000,"requiredItemIds":["8e3a6200-4d85-4abd-a790-000000000019"]}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Session"}
              example:
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                startedAt: "2026-11-10T09:00:00Z"
                endedAt: "2026-11-10T09:20:00Z"
                state: "ended"
                analyticsState: "ready"
                lastDurableObservationMs: 1200000
                versions:
                  catalog: "baseline-1"
                  model: "fixture-1"
                  policy: "stationary-1"
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions":
    get:
      operationId: "listSessions"
      tags: ["M03"]
      description: "List eligible owned sessions and processing states newest-first by (startedAt, sessionId), with a deterministic tie break. Return an empty page if there are no matches. D06 currently exposes no date or state filters."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/SessionLimit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SessionPage"}
              example:
                items: [{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","startedAt":"2026-11-10T09:00:00Z","endedAt":"2026-11-10T09:20:00Z","state":"ended","analyticsState":"ready","lastDurableObservationMs":1200000,"versions":{"catalog":"baseline-1","model":"fixture-1","policy":"stationary-1"}}]
                nextCursor: null
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/sessions/{sessionId}/timeline":
    get:
      operationId: "getTimeline"
      tags: ["M03"]
      description: "Proposed future operation; not implemented or called by Issue #77. That issue reads matching encrypted browser-local records and does not send decrypted evidence to the API. If approved later, read the requested half-open elapsed interval and intersecting authorized incident, warning, observation and emergency markers while preserving original event bounds and groupings."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/StartMs"},{"$ref":"#/components/parameters/BeforeMs"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Timeline"}
              example:
                window:
                  startMs: 295000
                  endMs: 315000
                intervals: [{"startMs":295000,"endMs":315000,"state":"usable","reason":null,"observableBehaviors":["drowsiness"]}]
                detections: [{"detectionId":"8e3a6200-4d85-4abd-a790-000000000005","behavior":"drowsiness","startMs":300000,"endMs":304000,"confidence":0.91,"measurements":[]}]
                incidents: [{"incidentId":"8e3a6200-4d85-4abd-a790-000000000004","startMs":300000,"endMs":304000,"detectionIds":["8e3a6200-4d85-4abd-a790-000000000005"]}]
                warnings: [{"warningId":"8e3a6200-4d85-4abd-a790-000000000006","incidentId":"8e3a6200-4d85-4abd-a790-000000000004","detectionIds":["8e3a6200-4d85-4abd-a790-000000000005"],"severity":"initial","elapsedMs":302000,"acknowledgedAtMs":304000}]
                emergencies: []
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/sessions/{sessionId}/incidents/{incidentId}":
    get:
      operationId: "getIncident"
      tags: ["M03"]
      description: "Proposed future operation; not implemented or called by Issue #77. That issue decrypts matching browser-local records and does not expose plaintext incident evidence to the server. If approved later, return original owned incident evidence and an authorized clip reference or missing-media state."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/PathIncident"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/IncidentDetail"}
              example:
                incident:
                  incidentId: "8e3a6200-4d85-4abd-a790-000000000004"
                  startMs: 300000
                  endMs: 304000
                  detectionIds: ["8e3a6200-4d85-4abd-a790-000000000005"]
                detections: [{"detectionId":"8e3a6200-4d85-4abd-a790-000000000005","behavior":"drowsiness","startMs":300000,"endMs":304000,"confidence":0.91,"measurements":[]}]
                warnings: [{"warningId":"8e3a6200-4d85-4abd-a790-000000000006","incidentId":"8e3a6200-4d85-4abd-a790-000000000004","detectionIds":["8e3a6200-4d85-4abd-a790-000000000005"],"severity":"initial","elapsedMs":302000,"acknowledgedAtMs":304000}]
                clipId: "8e3a6200-4d85-4abd-a790-000000000007"
                clipState: "available"
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/recording-consent":
    get:
      operationId: "getRecordingConsent"
      tags: ["M04"]
      description: "Return the driver’s effective recording decision, saved clip preferences, and the eligible category catalog for the current release. Declining completes the readiness decision."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/RecordingConsent"}
              example: {"revision":"consent-1","settings":{"enabled":true,"behaviors":["drowsiness"],"preSeconds":3,"postSeconds":3},"catalog":{"version":"phase-1-fixture-1","behaviors":{"drowsiness":"Drowsiness"}}}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "500": {"$ref":"#/components/responses/Http500"}
    put:
      operationId: "putRecordingConsent"
      tags: ["M04"]
      description: "Replace settings only when expectedRevision matches the current owned revision. An identical retry against the immediately preceding revision returns the current acknowledgment while that change is still current. A superseded write returns 409 recording_consent_changed. Saving enabled false advances the withdrawal fence even when already off. Pending publication must check that fence in its commit transaction."
      x-withdrawal-reconciliation: "Stop locally before PUT. On a revision conflict, read current consent and retry enabled false with the fresh revision and its saved preferences. Keep the local stop pending until the account acknowledges it."
      x-authority: "Verified eligible driver · current owner and action"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/RecordingChange"}
            example: {"expectedRevision":"consent-1","settings":{"enabled":true,"behaviors":["drowsiness"],"preSeconds":3,"postSeconds":3}}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/RecordingConsent"}
              example: {"revision":"consent-2","settings":{"enabled":true,"behaviors":["drowsiness"],"preSeconds":3,"postSeconds":3},"catalog":{"version":"phase-1-fixture-1","behaviors":{"drowsiness":"Drowsiness"}}}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/clips/{clipId}":
    put:
      operationId: "registerClip"
      tags: ["M04"]
      description: "Reserve metadata for a consented matching incident using the stable clip UUID. Validate incident ownership, current capture consent, age, quota, and duration/size. Identical retry returns its current state, including a terminal expired result; a new capture older than 24 hours is rejected."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathClip"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ClipRegister"}
            example: {"incidentId":"8e3a6200-4d85-4abd-a790-000000000004","consentRevision":"consent-2","capturedAt":"2026-11-10T09:04:58Z","durationMs":10000,"byteLength":128000,"truncated":false}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Clip"}
              example:
                clipId: "8e3a6200-4d85-4abd-a790-000000000007"
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                incidentId: "8e3a6200-4d85-4abd-a790-000000000004"
                capturedAt: "2026-11-10T09:04:58Z"
                expiresAt: "2026-11-17T09:04:58Z"
                durationMs: 10000
                byteLength: 128000
                truncated: false
                state: "available"
                unavailableReason: null
        "201":
          description: "Resource created."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Clip"}
              example:
                clipId: "8e3a6200-4d85-4abd-a790-000000000007"
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                incidentId: "8e3a6200-4d85-4abd-a790-000000000004"
                capturedAt: "2026-11-10T09:04:58Z"
                expiresAt: "2026-11-17T09:04:58Z"
                durationMs: 10000
                byteLength: 128000
                truncated: false
                state: "pending"
                unavailableReason: null
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "410": {"$ref":"#/components/responses/Http410"}
        "413": {"$ref":"#/components/responses/Http413"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    get:
      operationId: "getClip"
      tags: ["M04"]
      description: "Return pending, ready, or permitted unavailable metadata with expiry. Hide expired/deleted resources and remove authorized playback links when eligibility ends. An expired clip returns its terminal state on registration retry and is rejected here."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathClip"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Clip"}
              example:
                clipId: "8e3a6200-4d85-4abd-a790-000000000007"
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                incidentId: "8e3a6200-4d85-4abd-a790-000000000004"
                capturedAt: "2026-11-10T09:04:58Z"
                expiresAt: "2026-11-17T09:04:58Z"
                durationMs: 10000
                byteLength: 128000
                truncated: false
                state: "available"
                unavailableReason: null
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "410": {"$ref":"#/components/responses/Http410"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
    delete:
      operationId: "deleteClip"
      tags: ["M04"]
      description: "Commit immediate gateway denial and revoke clip references while preserving independent incident metadata. Purge old and orphaned bytes under the lifecycle rule. Repeated authorized deletion is safe while its receipt exists."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathClip"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/clips/{clipId}/playback":
    get:
      operationId: "getClipPlayback"
      tags: ["M04"]
      description: "Read authorized clip and source context without resolving media bytes."
      x-authority: "Verified eligible driver · current owner and source"
      parameters: [{"$ref":"#/components/parameters/PathClip"}]
      responses:
        "200":
          description: "Authorized clip evidence."
          headers:
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ClipEvidence"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions/{sessionId}/incidents/{incidentId}/clip":
    get:
      operationId: "getIncidentClip"
      tags: ["M04"]
      description: "Read clip evidence bound to the driver's authorized session and durable incident."
      x-authority: "Verified eligible driver · current owner and source"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/PathIncident"}]
      responses:
        "200":
          description: "Authorized clip evidence."
          headers:
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ClipEvidence"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/clips/{clipId}/content":
    put:
      operationId: "uploadClip"
      tags: ["M04"]
      description: "Transfer full video-only WebM bytes. Enforce registered length, the immutable 30-second and 20 MB caps, verify the container, and recheck source, consent, lifecycle and quota before publication. Keep partial bytes private. Retry full bytes with the same ID; conflicting bytes are rejected."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathClip"},{"$ref":"#/components/parameters/ContentLength"}]
      requestBody:
        required: true
        content:
          "video/webm":
            schema: {}
            x-binary-note: "Raw bytes. See the binary transfer example in section 7."
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Clip"}
              example:
                clipId: "8e3a6200-4d85-4abd-a790-000000000007"
                sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                incidentId: "8e3a6200-4d85-4abd-a790-000000000004"
                capturedAt: "2026-11-10T09:04:58Z"
                expiresAt: "2026-11-17T09:04:58Z"
                durationMs: 10000
                byteLength: 128000
                truncated: false
                state: "available"
                unavailableReason: null
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "410": {"$ref":"#/components/responses/Http410"}
        "413": {"$ref":"#/components/responses/Http413"}
        "415": {"$ref":"#/components/responses/Http415"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    get:
      operationId: "playClip"
      tags: ["M04"]
      description: "Authenticate browser fetch before resolving bytes and enforce lifecycle on every range. Return full WebM or a satisfiable single bytes range. Pending or unavailable media returns a safe state error."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathClip"},{"$ref":"#/components/parameters/Range"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Accept-Ranges: {"$ref":"#/components/headers/AcceptRanges"}
            Content-Length: {"$ref":"#/components/headers/ContentLength"}
          content:
            "video/webm":
              schema: {}
        "206":
          description: "Satisfiable single byte range."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Accept-Ranges: {"$ref":"#/components/headers/AcceptRanges"}
            Content-Length:
              description: "Length of the selected byte range."
              schema: {"type":"integer","minimum":1}
              example: 1024
            Content-Range: {"$ref":"#/components/headers/ContentRange"}
          content:
            "video/webm":
              schema: {}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "416": {"$ref":"#/components/responses/Http416"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/clips":
    get:
      operationId: "listClips"
      tags: ["M04"]
      description: "List owner-visible clip metadata with newest-capture ordering. Search combines optional owned session, capture bounds and one behavior filter. A missing result is an empty page."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"},{"$ref":"#/components/parameters/FromUtc"},{"$ref":"#/components/parameters/BeforeUtc"},{"$ref":"#/components/parameters/Behavior"},{"$ref":"#/components/parameters/SessionId"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ClipPage"}
              example:
                items: [{"clipId":"8e3a6200-4d85-4abd-a790-000000000007","sessionId":"8e3a6200-4d85-4abd-a790-000000000003","incidentId":"8e3a6200-4d85-4abd-a790-000000000004","capturedAt":"2026-11-10T09:04:58Z","expiresAt":"2026-11-17T09:04:58Z","durationMs":10000,"byteLength":128000,"truncated":false,"state":"available","unavailableReason":null,"behaviors":["drowsiness","phoneUse"],"sessionStartedAt":"2026-11-10T09:00:00Z","incidentStartedAt":"2026-11-10T09:05:01Z","incidentEndedAt":"2026-11-10T09:05:04Z"}]
                nextCursor: null
                hasClipHistory: true
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/emergency/settings":
    get:
      operationId: "getEmergencySettings"
      tags: ["M05"]
      description: "Return ordered registered contacts, current email eligibility, location sharing and the fixed message preview. Qualification is server-owned."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/EmergencySettings"}
              example:
                contacts: [{"contactId":"8e3a6200-4d85-4abd-a790-000000000008","name":"Leila Ahmed","email":"leila@example.net","destinationVersion":"dest-1","channels":[{"channel":"email","status":"eligible"}]}]
                messageTemplate: "RAFIQ observed sustained signs of drowsiness for [driver name] at [time]. Please call [driver name] to check on them."
                availableChannels: [{"channel":"email","status":"eligible"}]
                sharePreciseLocation: false
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/emergency/contacts/{contactId}":
    put:
      operationId: "putEmergencyContact"
      tags: ["M05"]
      description: "Create or replace one of at most two owned contacts with a valid email destination. Deduplicate identical writes. Rotate destination version on changes and invalidate pending authority for old destinations."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathContact"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ContactInput"}
            example: {"name":"Leila Ahmed","email":"leila@example.net"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Contact"}
              example: {"contactId":"8e3a6200-4d85-4abd-a790-000000000008","name":"Leila Ahmed","email":"leila@example.net","destinationVersion":"dest-1","channels":[{"channel":"email","status":"eligible"}]}
        "201":
          description: "Resource created."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Contact"}
              example: {"contactId":"8e3a6200-4d85-4abd-a790-000000000008","name":"Leila Ahmed","email":"leila@example.net","destinationVersion":"dest-1","channels":[{"channel":"email","status":"eligible"}]}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
    delete:
      operationId: "deleteEmergencyContact"
      tags: ["M05"]
      description: "Remove a contact and revoke unconsumed authorization for its destinations. Its identifier cannot register a contact again. Keep existing attempt evidence under its lifecycle."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathContact"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/emergency/contact-order":
    put:
      operationId: "putEmergencyContactOrder"
      tags: ["M05"]
      description: "Replace order with a permutation of the current owned contact set. Check the set transactionally before commit."
      x-authority: "Verified eligible driver · current owner and action"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/OrderContacts"}
            example: {"contactIds":["8e3a6200-4d85-4abd-a790-000000000008"]}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/EmergencySettings"}
              example:
                contacts: [{"contactId":"8e3a6200-4d85-4abd-a790-000000000008","name":"Leila Ahmed","email":"leila@example.net","destinationVersion":"dest-1","channels":[{"channel":"email","status":"eligible"}]}]
                messageTemplate: "RAFIQ observed sustained signs of drowsiness for [driver name] at [time]. Please call [driver name] to check on them."
                availableChannels: [{"channel":"email","status":"eligible"}]
                sharePreciseLocation: false
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/emergency/location-consent":
    put:
      operationId: "putLocationConsent"
      tags: ["M05"]
      description: "Record separate sharing consent. Recheck immediately before attempting delivery and omit coordinates when permission or usable location is absent. After recovery, the driver must explicitly enable sharing again."
      x-authority: "Verified eligible driver · current owner and action"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/LocationConsent"}
            example: {"sharePreciseLocation":false}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/LocationConsent"}
              example: {"sharePreciseLocation":false}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/sessions/{sessionId}/emergency/confirmation":
    post:
      operationId: "prepareEmergencyAttempt"
      tags: ["M05"]
      description: "Prepare a short-lived single-use challenge for the current active supervised tab and exact target. Verify the sequence, current channel and destination, contact order, and valid countdown and deadline. Preparation alone cannot dispatch."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/EmergencyTarget"}
            example:
              sequenceId: "8e3a6200-4d85-4abd-a790-000000000009"
              contactId: "8e3a6200-4d85-4abd-a790-000000000008"
              destinationVersion: "dest-1"
              channel: "email"
              countdownStartedAt: "2026-11-10T09:10:10Z"
              monitoringTabId: "8e3a6200-4d85-4abd-a790-000000000018"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ConfirmationNonce"}
              example: {"challenge":"confirm_fixture_6d2e","expiresAt":"2026-11-10T09:10:31Z"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions/{sessionId}/emergency/sequences":
    get:
      operationId: "listRecordedEmergencySequences"
      tags: ["M05"]
      description: "Read original countdown start, recorded stop reason and current attempt evidence for an owned eligible fixture session. A null reason may mean an older stop record only has a timestamp. Contact destinations and location are excluded."
      x-authority: "Verified eligible driver · current owner and fixture dispatch admission"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      responses:
        "200":
          description: "Recorded sequences are ordered by countdown start and immutable sequence identity."
          headers:
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema:
                type: "object"
                additionalProperties: false
                required: ["items"]
                properties:
                  items:
                    type: "array"
                    maxItems: 1024
                    items:
                      type: "object"
                      additionalProperties: false
                      required: ["sequenceId","incidentId","startedAt","stoppedAt","stopReason","attempts"]
                      properties:
                        sequenceId: {"type":"string","format":"uuid"}
                        incidentId: {"type":["string","null"],"format":"uuid"}
                        startedAt: {"type":"string","format":"date-time"}
                        stoppedAt: {"type":["string","null"],"format":"date-time"}
                        stopReason: {"enum":["canceled","recovered","paused","observationLost","ended","revoked","disconnected",null]}
                        attempts: {"type":"array","items":{"$ref":"#/components/schemas/EmergencyAttempt"}}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "413": {"$ref":"#/components/responses/Http413"}
  "/api/v1/sessions/{sessionId}/emergency/attempts":
    get:
      operationId: "listEmergencyAttempts"
      tags: ["M05"]
      description: "Read privacy-safe attempt evidence for an owned incident."
      x-authority: "Verified eligible driver · current owner and action"
      parameters:
        - {"$ref":"#/components/parameters/PathSession"}
        - {"name":"incidentId","in":"query","required":true,"schema":{"type":"string","format":"uuid"}}
      responses:
        "200":
          description: "Current attempt evidence for the incident."
          content:
            "application/json":
              schema: {"type":"object","required":["attempts"],"properties":{"attempts":{"type":"array","items":{"$ref":"#/components/schemas/EmergencyAttempt"}}}}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
    post:
      operationId: "confirmEmergencyAttempt"
      tags: ["M05"]
      description: "Validate fresh live evidence and challenge against the current active tab and exact sequence/contact/destination version/channel, before deadline. Check current eligibility, camera, recovery, cancellation and consent, consume challenge and claim attempt atomically, then dispatch in this live request. Never redrive a claimed attempt after interruption."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/EmergencyConfirmation"}
            example:
              challenge: "example-1"
              target:
                sequenceId: "8e3a6200-4d85-4abd-a790-000000000009"
                contactId: "8e3a6200-4d85-4abd-a790-000000000008"
                destinationVersion: "dest-1"
                channel: "email"
                countdownStartedAt: "2026-11-10T09:10:10Z"
                monitoringTabId: "8e3a6200-4d85-4abd-a790-000000000018"
              usableCamera: true
              supervisorAuthorized: true
              qualifyingDrowsiness: true
              uncanceled: true
              observedAt: "2026-11-10T09:10:26Z"
              location: null
      responses:
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/EmergencyAttempt"}
              example: {"attemptId":"8e3a6200-4d85-4abd-a790-000000000010","channel":"email","state":"pending","contactOrder":1,"updatedAt":"2026-11-10T09:10:26Z"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions/{sessionId}/emergency/sequences/{sequenceId}/invalidation":
    put:
      operationId: "invalidateEmergencySequence"
      tags: ["M05"]
      description: "Persist known cancellation, recovery, pause, session end, or delegated access revocation. Invalidate outstanding confirmation and guard unsent attempts. Safe to repeat. This operation cannot create dispatch authority."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/PathSequence"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/EmergencyInvalidation"}
            example: {"reason":"canceled","monitoringTabId":"8e3a6200-4d85-4abd-a790-000000000018"}
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/sessions/{sessionId}/emergency/sequences/{sequenceId}":
    put:
      operationId: "beginEmergencySequence"
      tags: ["M05"]
      description: "Start the cancellation window for a supervised incident in the admitted tab. A repeated ID preserves the original start."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/PathSequence"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema:
              type: "object"
              additionalProperties: false
              required: ["monitoringTabId","incidentId"]
              properties:
                monitoringTabId: {"type":"string","format":"uuid"}
                incidentId: {"type":"string","format":"uuid"}
      responses:
        "200":
          description: "Durable sequence with its recorded start time and deadline."
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/EmergencySequence"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
    get:
      operationId: "getEmergencySequence"
      tags: ["M05"]
      description: "Return owned recorded delivery status and attempts. Exclude destination addresses and coordinates. Provide the status reference for the timeline and active UI."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/PathSequence"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/EmergencySequence"}
              example:
                sequenceId: "8e3a6200-4d85-4abd-a790-000000000009"
                countdownStartedAt: "2026-11-10T09:10:10Z"
                deadline: "2026-11-10T09:12:10Z"
                state: "active"
                attempts: [{"attemptId":"8e3a6200-4d85-4abd-a790-000000000010","channel":"email","state":"pending","contactOrder":1,"updatedAt":"2026-11-10T09:10:26Z"}]
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/webhooks/resend":
    post:
      operationId: "receiveResendEvent"
      tags: ["M05"]
      description: "Verify Svix headers on exact raw bytes. Use the signed rafiq_attempt tag to match the durable email attempt and its Resend email ID. Acknowledge only after applying the event or identifying an authenticated duplicate or irrelevant event."
      x-authority: "Verified resend callback"
      security: [{"resendSignature":[]}]
      parameters: [{"$ref":"#/components/parameters/SvixId"},{"$ref":"#/components/parameters/SvixTimestamp"},{"$ref":"#/components/parameters/SvixSignature"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ResendEnvelope"}
            example: {"type":"email.delivered","created_at":"2026-11-10T09:15:00Z","data":{"email_id":"2aa31ec7-64ca-4e08-8569-65d8aac0be42","tags":{"rafiq_attempt":"e8a9ebcd-60bd-4fc6-987d-aa51ec76b20e"}}}
      responses:
        "200":
          description: "Authenticated callback was applied durably, already recorded, or safe to ignore. Empty body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "400": {"$ref":"#/components/responses/Http400"}
        "409": {"$ref":"#/components/responses/Http409"}
        "413": {"$ref":"#/components/responses/Http413"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/dashboard":
    get:
      operationId: "getDashboard"
      tags: ["M06"]
      description: "Return the latest completed session with usable ready analytics and the newest pending session, if any. Keep a ready older result available while a newer one syncs. An account without sessions yields empty state."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Dashboard"}
              example:
                latestReady:
                  sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                  startedAt: "2026-11-10T09:00:00Z"
                  endedAt: "2026-11-10T09:20:00Z"
                  state: "ended"
                  analyticsState: "ready"
                  lastDurableObservationMs: 1200000
                  versions:
                    catalog: "baseline-1"
                    model: "fixture-1"
                    policy: "stationary-1"
                newestPending: null
                state: "ready"
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions/{sessionId}/export":
    get:
      operationId: "exportSessionDataset"
      tags: ["M03"]
      description: "Download the owner's retained, ended session dataset as CSV. Each request rechecks ownership, account restriction, deletion and retention before reading. Rows come from 0035_dataset_rows in (atMs, recordedAt, itemId) order. A session without dataset rows, or a database before 0035_dataset_rows, exports its committed detections with blank EAR and Head_Pose and Alert ON when a warning names the detection."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"}]
      responses:
        "200":
          description: "UTF-8 CSV with LF line endings and the header Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert. Behavior is Normal, Drowsy, Distracted, Using Phone, Eating or Drinking. EAR and Confidence use up to six decimals. Head_Pose is Forward, Down/Side, Left, Right or blank. Alert is ON or OFF."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"description":"private, no-store","schema":{"type":"string"}}
            Content-Disposition: {"description":"attachment; filename=\"rafiq-session-{sessionId}.csv\"","schema":{"type":"string"}}
            X-Content-Type-Options: {"description":"nosniff","schema":{"type":"string"}}
          content:
            "text/csv":
              schema: {"type":"string"}
              example: "Session_ID,Timestamp,Behavior,EAR,Head_Pose,Confidence,Alert\n8e3a6200-4d85-4abd-a790-000000000003,2026-12-10T10:00:00.500Z,Normal,0.312,Forward,0.94,OFF\n"
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/sessions/{sessionId}/analytics":
    get:
      operationId: "getSessionAnalytics"
      tags: ["M06"]
      description: "Return the current authorized R result for the supplied behavior filters. Query parameters do not change timeline zoom. For an eligible calculation in progress return poll status using this same route and filter. The local session-summary v1 read projects usable milliseconds, incident rate and behavior share from the validated R coverage, counts, durations and exposure, including for stored v1 results. When calculated, behaviorAnalysis carries R-validated per-behavior counts, usable-time unions and the exact duration distribution. Earlier stored results may omit this projection or return null. While its replacement calculation is pending or unavailable, previousResult is present only for the same currently eligible inputs."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/Behaviors"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"oneOf":[{"$ref":"#/components/schemas/AnalyticsStatus"},{"$ref":"#/components/schemas/FixtureAnalyticsStatus"}]}
              example:
                state: "ready"
                result:
                  sessionId: "8e3a6200-4d85-4abd-a790-000000000003"
                  versions:
                    catalog: "baseline-1"
                    model: "fixture-1"
                    policy: "stationary-1"
                  provenance:
                    inputRevision: "inputs-3"
                    methodVersion: "methods-1"
                    analysisVersion: "analysis-1"
                    observationUnit: "session"
                    seed: null
                  behaviors: ["drowsiness"]
                  kpis:
                    completedSessions: 1
                    monitoredMs: 1200000
                    incidents:
                      status: "available"
                      value: 1
                      unit: "count"
                      denominator: null
                      sampleSize: 1
                      reason: null
                    incidentsPerHour:
                      status: "available"
                      value: 3
                      unit: "incidents/hour"
                      denominator: 0.3333333333333333
                      sampleSize: 1
                      reason: null
                    behaviorDurationMs:
                      status: "available"
                      value: 4000
                      unit: "ms"
                      denominator: null
                      sampleSize: 1
                      reason: null
                    behaviorTimeShare:
                      status: "available"
                      value: 0.0033333333333333335
                      unit: "ratio"
                      denominator: 1200000
                      sampleSize: 1
                      reason: null
                    coverage:
                      overall:
                        status: "available"
                        value: 0.95
                        unit: "ratio"
                        denominator: 1200000
                        sampleSize: 1
                        reason: null
                      belowTarget: false
                      byBehavior: [{"behavior":"drowsiness","coverage":{"status":"available","value":0.95,"unit":"ratio","denominator":1200000,"sampleSize":1,"reason":null}}]
                    warnings:
                      status: "available"
                      value: 1
                      unit: "count"
                      denominator: null
                      sampleSize: 1
                      reason: null
                    warningsPerHour:
                      status: "available"
                      value: 3
                      unit: "warnings/hour"
                      denominator: 0.3333333333333333
                      sampleSize: 1
                      reason: null
                  breakdown: [{"behavior":"drowsiness","detections":{"status":"available","value":1,"unit":"count","denominator":null,"sampleSize":1,"reason":null},"durationMs":{"status":"available","value":4000,"unit":"ms","denominator":null,"sampleSize":1,"reason":null},"sessionShare":{"status":"available","value":1,"unit":"ratio","denominator":1,"sampleSize":1,"reason":null}}]
                  distribution:
                    kind: "individual"
                    sampleSize: 1
                    samples: [{"behavior":"drowsiness","durationMs":4000}]
                  descriptive: [{"statistic":"mean","behavior":"drowsiness","metric":{"status":"available","value":4000,"unit":"ms","denominator":null,"sampleSize":1,"reason":null}}]
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/JobAccepted"}
              example: {"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"statusPath":"/api/v1/sessions/8e3a6200-4d85-4abd-a790-000000000003/analytics?behavior=drowsiness"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    post:
      operationId: "startSessionAnalytics"
      tags: ["M06"]
      description: "Start or reopen the owner-scoped local synthetic session calculation. A fresh request can backfill behavior analysis on an older ready job. The new snapshot adds behaviorAnalysisVersion: 1 before hashing, so equivalent requests reopen one upgraded job while earlier request keys still resolve their original input revision. The worker requires behaviorAnalysis when the snapshot carries this marker."
      x-authority: "Verified eligible driver, current owner, local fixture"
      parameters: [{"$ref":"#/components/parameters/PathSession"},{"$ref":"#/components/parameters/IdempotencyKey"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"type":"object","additionalProperties":false,"required":["schemaVersion"],"properties":{"schemaVersion":{"const":1}}}
      responses:
        "200":
          description: "The existing job is terminal."
          content: {"application/json":{"schema":{"$ref":"#/components/schemas/FixtureAnalyticsStatus"}}}
        "202":
          description: "The calculation is durably pending."
          headers:
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content: {"application/json":{"schema":{"$ref":"#/components/schemas/FixtureAnalyticsStatus"}}}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "413": {"description":"The request or encrypted fixture snapshot exceeds its limit."}
        "422": {"$ref":"#/components/responses/Http422"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/personal-overview":
    post:
      operationId: "resolvePersonalOverview"
      tags: ["M06"]
      description: "Read or durably resolve D09 filters and comparisons in the local fixture. Poll pending work using the same body and honor Retry-After. Identical eligible source revisions, canonical scopes and method versions reuse one job. Defaults are the last 30 days and all behaviors in the supplied IANA time zone. Empty session IDs use all in-range sessions. Two to four selected ready sessions scope both the overview and the comparison. Both windows apply the same time zone, behavior codes and exact session ID filter. All available history has no bounded prior window."
      x-authority: "Verified eligible driver · current owner and action"
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/OverviewRequest"}
            example: {"scope":{"timeZone":"Africa/Cairo"}}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/FixtureOverviewStatus"}
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/FixtureOverviewStatus"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "413": {"description":"The overview request exceeds 4 KiB."}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/what-if/sources":
    get:
      operationId: "listReplaySources"
      tags: ["M06"]
      description: "List owned retained sessions with qualifying measurements, policy compatibility, and supported adjustable thresholds. Show reference-label availability without exposing the series."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReplaySourcePage"}
              example:
                items: [{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","startedAt":"2026-11-10T09:00:00Z","versions":{"catalog":"fixture-catalog-1","model":"fixture-model-1","policy":"fixture-policy-1"},"seriesVersion":"fixture-what-if-series-v1","sourceRevision":"sha256:1111111111111111111111111111111111111111111111111111111111111111","adjustableBehaviors":["drowsiness"],"hasReferenceLabels":false,"thresholds":[{"behavior":"drowsiness","min":0,"max":1,"step":0.01,"precision":2,"initial":0.80}]}]
                nextCursor: null
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "404": {"$ref":"#/components/responses/Http404"}
        "422": {"$ref":"#/components/responses/Http422"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/what-if/sources/{sessionId}":
    get:
      operationId: "getReplaySource"
      tags: ["M06"]
      description: "Read the safe current source projection directly, including sources outside the first picker page. Unlisted, expired, deleted, unsupported, and foreign sources return the same unavailable response."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/SessionId"}]
      responses:
        "200":
          description: "Current eligible source."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReplaySourceChoice"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/what-if/sources/{sessionId}/thresholds/validation":
    post:
      operationId: "validateReplayThresholds"
      tags: ["M06"]
      description: "Check the current source revision and proposed subset against the eligible behavior codes and per-code restrictions. This check is read-only."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/SessionId"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ReplayThresholdDraft"}
      responses:
        "204":
          description: "The threshold subset is compatible with the current source revision."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "413": {"$ref":"#/components/responses/Http413"}
        "422": {"$ref":"#/components/responses/Http422"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/what-if/runs":
    x-fixture-contract: "See Saved What-If comparison fixture for the implemented loopback wire contract."
    post:
      operationId: "startSimulation"
      tags: ["M06"]
      description: "Schedule a versioned replay using eligible owned source and supported thresholds with compatible timing and measurement samples. Reject duplicate or unsupported behavior codes. Keep settings separate from live policy and admit accuracy metrics only when compatible labels exist."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/IdempotencyKey"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/SimulationCreate"}
            example: {"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","thresholds":[{"behavior":"drowsiness","score":0.82}]}
      responses:
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/JobAccepted"}
              example: {"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"statusPath":"/api/v1/analysis/what-if/runs/job_example_3d91"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    get:
      operationId: "listSimulations"
      tags: ["M06"]
      description: "Page owned saved runs by creation order. Include status and separately identified eligible baseline comparison."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SimulationPage"}
              example: {"items":[{"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"result":null}],"nextCursor":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/analysis/what-if/runs/{jobId}":
    get:
      operationId: "getSimulation"
      tags: ["M06"]
      description: "Read the current job or its eligible saved result. Return no withdrawn source content after lifecycle change."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathJob"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SimulationRun"}
              example: {"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"result":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/studio/datasets":
    get:
      operationId: "listStudyDatasets"
      tags: ["M06"]
      description: "List approved synthetic or approved predefined dataset versions and allowed comparisons. Expose approved descriptors and condition handles only."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyDatasetPage"}
              example: {"items":[{"datasetId":"synthetic-paired","version":"fixture-1","name":"Synthetic paired comparison","design":"paired","conditionIds":["baseline","comparison"],"methods":["pairedPermutation"],"conditions":[{"conditionId":"baseline","label":"Baseline"},{"conditionId":"comparison","label":"Comparison"}],"synthetic":true,"observationUnit":"completeParticipantPair","comparisonOrder":"secondMinusFirst"}],"nextCursor":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/analysis/studio/runs":
    post:
      operationId: "startStudy"
      tags: ["M06"]
      description: "Schedule computation for an approved dataset revision and a supported pair of conditions with the matching method. Persist immutable references for repeatability and apply disclosure checks before publication."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/IdempotencyKey"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/StudyCreate"}
            example: {"datasetId":"synthetic-independent","version":"fixture-1","method":"fishersExact","conditionIds":["standard","quiet"]}
      responses:
        "200":
          description: "An idempotent replay returned the existing terminal run."
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyRun"}
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyRun"}
              example: {"job":{"jobId":"13100000-1111-4444-8000-000000000001","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"result":null,"acceptedInputs":{"datasetId":"synthetic-independent","version":"fixture-1","method":"fishersExact","conditionIds":["standard","quiet"],"datasetName":"Synthetic independent groups","design":"independent","synthetic":true,"conditions":[{"conditionId":"standard","label":"Standard prompts"},{"conditionId":"quiet","label":"Quiet prompts"}],"observationUnit":"participantInOneArm","comparisonOrder":"asSubmitted","methodVersion":"fisher-exact-wilson-v1","analysisVersion":"independent-study-result-v1"},"createdAt":"2026-11-10T09:20:05Z","retryable":false,"statusPath":"/api/v1/analysis/studio/runs/13100000-1111-4444-8000-000000000001"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
    get:
      operationId: "listStudies"
      tags: ["M06"]
      description: "List only the caller’s saved run state and disclosure-checked results, ordered by creation."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyPage"}
              example: {"items":[{"job":{"jobId":"13100000-1111-4444-8000-000000000001","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"result":null,"acceptedInputs":{"datasetId":"synthetic-independent","version":"fixture-1","method":"fishersExact","conditionIds":["standard","quiet"],"datasetName":"Synthetic independent groups","design":"independent","synthetic":true,"conditions":[{"conditionId":"standard","label":"Standard prompts"},{"conditionId":"quiet","label":"Quiet prompts"}],"observationUnit":"participantInOneArm","comparisonOrder":"asSubmitted","methodVersion":"fisher-exact-wilson-v1","analysisVersion":"independent-study-result-v1"},"createdAt":"2026-11-10T09:20:05Z","retryable":false,"statusPath":"/api/v1/analysis/studio/runs/13100000-1111-4444-8000-000000000001"}],"nextCursor":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/analysis/studio/runs/{jobId}":
    get:
      operationId: "getStudy"
      tags: ["M06"]
      description: "Return state and approved aggregates for the caller’s run. Keep prerequisites, availability, and disclosure suppression distinct."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathJob"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyRun"}
              example: {"job":{"jobId":"13100000-1111-4444-8000-000000000001","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"result":null,"acceptedInputs":{"datasetId":"synthetic-independent","version":"fixture-1","method":"fishersExact","conditionIds":["standard","quiet"],"datasetName":"Synthetic independent groups","design":"independent","synthetic":true,"conditions":[{"conditionId":"standard","label":"Standard prompts"},{"conditionId":"quiet","label":"Quiet prompts"}],"observationUnit":"participantInOneArm","comparisonOrder":"asSubmitted","methodVersion":"fisher-exact-wilson-v1","analysisVersion":"independent-study-result-v1"},"createdAt":"2026-11-10T09:20:05Z","retryable":false,"statusPath":"/api/v1/analysis/studio/runs/13100000-1111-4444-8000-000000000001"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/studio/runs/{jobId}/retry":
    post:
      operationId: "retryStudy"
      tags: ["M06"]
      description: "After checking current ownership, authority and dataset revision, retry an eligible interrupted calculation with its original inputs."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathJob"}]
      responses:
        "200":
          description: "Return the already completed run."
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyRun"}
        "202":
          description: "The original run is queued or processing."
          headers:
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StudyRun"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
  "/api/v1/analysis/studio/runs/{jobId}/export":
    get:
      operationId: "downloadStudyAggregate"
      tags: ["M06"]
      description: "Stream the same-run aggregate as UTF-8 JSON (rafiq-studio-aggregate-json-v1), generated on demand from the immutable saved run with no retained artifact. Recheck ownership, current source, approval, readiness and individual and complementary suppression immediately before streaming. Until the format approval is configured, a current owned run returns 409 study_export_unavailable and no attachment. A run that is not ready returns 409 study_export_not_ready. A saved aggregate that fails the disclosure recheck returns 409 study_export_withheld. Every denial is a private problem response with no aggregate bytes."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathJob"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Content-Disposition: {"$ref":"#/components/headers/Disposition"}
          content:
            "application/json":
              schema: {}
              x-format-status: "Proposed format rafiq-studio-aggregate-json-v1. Owning-contributor approval is pending under section 18."
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/analysis/benchmark":
    get:
      operationId: "getBenchmark"
      tags: ["M06"]
      description: "Return the approved aggregate release and versions, or a pending, withheld or missing state. Evaluation input rows and internal publishing remain private."
      x-authority: "Verified eligible driver · current owner and action"
      parameters:
        - name: "releaseId"
          in: "query"
          required: false
          schema: {"type":"string","minLength":1,"maxLength":64}
          description: "Exact versioned release reference. Omit to open the current release."
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/BenchmarkStatus"}
              example: {"state":"pending"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/.well-known/oauth-protected-resource/mcp":
    get:
      operationId: "getMcpResourceMetadata"
      tags: ["M07"]
      description: "Publish the endpoint, issuer discovery and supported scopes without driver data. Return the configured protected resource identity."
      x-authority: "Public OAuth discovery"
      security: []
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/McpResourceMetadata"}
              example: {"resource":"https://api.rafiq.example/mcp","authorization_servers":["https://accounts.rafiq.example"],"scopes_supported":["driving:read","reports:author"],"bearer_methods_supported":["header"]}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/mcp":
    post:
      operationId: "handleMcp"
      tags: ["M07"]
      description: "Apply the Streamable HTTP binding for the qualified revision and the JSON-RPC and tool schemas in section 9. Verify OAuth token state and match the protocol headers to body metadata. Use the protocol’s own errors and auth challenges."
      x-authority: "Clerk OAuth · relevant read or report-authoring grant per tool"
      security: [{"mcpAccess":[]}]
      parameters: [{"$ref":"#/components/parameters/McpProtocolVersion"},{"$ref":"#/components/parameters/McpMethod"},{"$ref":"#/components/parameters/McpName"},{"$ref":"#/components/parameters/McpOrigin"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/McpRequest"}
            example:
              jsonrpc: "2.0"
              id: 7
              method: "tools/call"
              params:
                name: "get_report_status"
                arguments:
                  jobId: "job_example_3d91"
                _meta:
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28"
                  "io.modelcontextprotocol/clientInfo":
                    name: "ReferenceClient"
                    version: "1.0"
                  "io.modelcontextprotocol/clientCapabilities": {}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/McpReply"}
              example: {"jsonrpc":"2.0","id":7,"result":{"resultType":"complete","content":[{"type":"text","text":"{\"jobId\":\"job_example_3d91\",\"state\":\"queued\"}"}],"structuredContent":{"jobId":"job_example_3d91","state":"queued"},"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"rafiq","version":"1.0.0-proposed"}}}}
            "text/event-stream":
              schema: {"type":"string","description":"Request-scoped SSE per MCP binding."}
        "202":
          description: "Accepted notification under the negotiated binding, if supported. Empty body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "400": {"$ref":"#/components/responses/Mcp400"}
        "401": {"$ref":"#/components/responses/Mcp401"}
        "403": {"$ref":"#/components/responses/Mcp403"}
        "404": {"$ref":"#/components/responses/Mcp404"}
        "406": {"$ref":"#/components/responses/Mcp406"}
        "413": {"$ref":"#/components/responses/Mcp413"}
        "429": {"$ref":"#/components/responses/Mcp429"}
        "500": {"$ref":"#/components/responses/Mcp500"}
        "503": {"$ref":"#/components/responses/Mcp503"}
  "/api/v1/connections/mcp":
    get:
      operationId: "getMcpConnections"
      tags: ["M07"]
      description: "Return compatible-client setup endpoint and independently revocable current grants. Exclude tokens and credential material."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/McpConnection"}
              example: {"endpoint":"https://api.rafiq.example/mcp","grants":[],"availableScopes":["driving:read","reports:author"]}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/connections/mcp/grants/{grantId}":
    delete:
      operationId: "revokeMcpGrant"
      tags: ["M07"]
      description: "Revoke one owned grant immediately while preserving any other independently granted scope. Recheck revocation and current source eligibility for pending release."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathGrant"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/reports":
    get:
      operationId: "listReports"
      tags: ["M07"]
      description: "Page owned completed snapshots and safe authoring status. Include withdrawn or expired state only when a currently eligible status record can still be shown. No draft content is returned."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReportPage"}
              example: {"items":[{"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"reportId":null,"kind":"session","createdAt":"2026-11-10T09:20:05Z","expiresAt":null}],"nextCursor":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/report-jobs/{jobId}":
    get:
      operationId: "getReportStatus"
      tags: ["M07"]
      description: "Return owner-visible processing, revision, ready, or blocked status and eligible report reference. The reference is opaque to callers until an eligible snapshot exists."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathJob"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReportSummary"}
              example: {"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"reportId":null,"kind":"session","createdAt":"2026-11-10T09:20:05Z","expiresAt":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/reports/{reportId}":
    get:
      operationId: "getReport"
      tags: ["M07"]
      description: "Return the validated frozen snapshot with checked figures, methods, source references, limitations and applicable benchmark. Recheck all required inputs and ownership."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathReport"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReportSnapshot"}
              example:
                reportId: "8e3a6200-4d85-4abd-a790-000000000012"
                kind: "session"
                createdAt: "2026-11-10T09:20:05Z"
                expiresAt: "2026-12-10T09:20:05Z"
                title: "Controlled session review"
                findings: [{"claim":"The reviewed session recorded one incident.","evidenceIds":["ev_incidents"],"figures":[{"label":"Recorded incidents","metric":{"status":"available","value":1,"unit":"count","denominator":null,"sampleSize":1,"reason":null},"provenance":{"inputRevision":"inputs-3","methodVersion":"methods-1","analysisVersion":"analysis-1","observationUnit":"session","seed":null}}]}]
                limitations: ["The result describes this controlled session."]
                sources: [{"label":"Controlled session","sessionId":"8e3a6200-4d85-4abd-a790-000000000003","inputRevision":"inputs-3","methodVersion":"methods-1"}]
                benchmark: null
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/reports/{reportId}/exports":
    post:
      operationId: "createReportExport"
      tags: ["M07"]
      description: "Request PDF or DOCX for the eligible reviewed snapshot. Reuse matching eligible bytes or queue rendering. Return a status path and 202 while queued. A new eligible request can obtain another five-minute download after expiry."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathReport"},{"$ref":"#/components/parameters/IdempotencyKey"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ExportCreate"}
            example: {"format":"pdf"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReportExport"}
              example:
                exportId: "8e3a6200-4d85-4abd-a790-000000000013"
                format: "pdf"
                job:
                  jobId: "job_example_3d91"
                  state: "ready"
                  reasonCode: null
                  updatedAt: "2026-11-10T09:20:05Z"
                download:
                  path: "/api/v1/reports/8e3a6200-4d85-4abd-a790-000000000012/exports/8e3a6200-4d85-4abd-a790-000000000013/downloads/dl_example_4f9b"
                  expiresAt: "2026-11-10T09:25:05Z"
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Retry-After: {"$ref":"#/components/headers/RetryAfter"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/JobAccepted"}
              example: {"job":{"jobId":"job_example_3d91","state":"queued","reasonCode":null,"updatedAt":"2026-11-10T09:20:05Z"},"statusPath":"/api/v1/reports/8e3a6200-4d85-4abd-a790-000000000012/exports/8e3a6200-4d85-4abd-a790-000000000013"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/reports/{reportId}/exports/{exportId}":
    get:
      operationId: "getReportExport"
      tags: ["M07"]
      description: "Read rendering state for the owned export. Return the time-limited download path only while the owner-bound authorization is live. Polling does not extend an existing download grant."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathReport"},{"$ref":"#/components/parameters/PathExport"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReportExport"}
              example:
                exportId: "8e3a6200-4d85-4abd-a790-000000000013"
                format: "pdf"
                job:
                  jobId: "job_example_3d91"
                  state: "ready"
                  reasonCode: null
                  updatedAt: "2026-11-10T09:20:05Z"
                download:
                  path: "/api/v1/reports/8e3a6200-4d85-4abd-a790-000000000012/exports/8e3a6200-4d85-4abd-a790-000000000013/downloads/dl_example_4f9b"
                  expiresAt: "2026-11-10T09:25:05Z"
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/reports/{reportId}/exports/{exportId}/downloads/{downloadId}":
    get:
      operationId: "downloadReportExport"
      tags: ["M07"]
      description: "Verify the download grant, current authenticated owner and auth lifecycle, expiry and source eligibility on each request. Stream PDF or Word with attachment disposition. Support an authorized satisfiable single range under the same rules."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathReport"},{"$ref":"#/components/parameters/PathExport"},{"$ref":"#/components/parameters/PathDownload"},{"$ref":"#/components/parameters/Range"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Accept-Ranges: {"$ref":"#/components/headers/AcceptRanges"}
            Content-Length: {"$ref":"#/components/headers/ContentLength"}
            Content-Disposition: {"$ref":"#/components/headers/Disposition"}
          content:
            "application/pdf":
              schema: {}
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
              schema: {}
        "206":
          description: "Satisfiable single byte range."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
            Accept-Ranges: {"$ref":"#/components/headers/AcceptRanges"}
            Content-Length:
              description: "Length of the selected byte range."
              schema: {"type":"integer","minimum":1}
              example: 1024
            Content-Range: {"$ref":"#/components/headers/ContentRange"}
            Content-Disposition: {"$ref":"#/components/headers/Disposition"}
          content:
            "application/pdf":
              schema: {}
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
              schema: {}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "416": {"$ref":"#/components/responses/Http416"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/connections/chat":
    get:
      operationId: "getChatConnections"
      tags: ["M08"]
      description: "List independent provider qualification, account connection and sharing consent. Include current disclosure text and version for qualified providers."
      x-authority: "Verified eligible driver · current owner and action"
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ChatConnections"}
              example:
                providers: [{"provider":"chatgpt","qualification":"notQualified","connection":"unavailable","consent":"required","disclosureVersion":null,"disclosure":null}]
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/connections/chat/{provider}/link":
    post:
      operationId: "startChatLink"
      tags: ["M08"]
      description: "Return the provider’s official authorization redirect when qualified. Bind ephemeral state to the current owner, provider and session. Show unavailable for each unqualified provider independently."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathProvider"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/LinkStart"}
              example: {"authorizationUrl":"https://provider.example/authorize?state=state_example","expiresAt":"2026-11-10T09:25:00Z"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/connections/chat/{provider}/link/completion":
    post:
      operationId: "completeChatLink"
      tags: ["M08"]
      description: "Complete the qualified adapter’s linking flow from the authenticated browser. Validate provider response and single-use state before storing authorized connection credentials. This wire profile is provisional for adapters that return an authorization code."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathProvider"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ChatLinkCompletion"}
            example: {"state":"state_example","code":"code_fixture_67"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ChatConnection"}
              example: {"provider":"chatgpt","qualification":"qualified","connection":"connected","consent":"required","disclosureVersion":"chat-disclosure-1","disclosure":"Your messages and relevant approved driving summaries are sent to the connected provider."}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/connections/chat/{provider}/consent":
    put:
      operationId: "putChatConsent"
      tags: ["M08"]
      description: "Record acceptance of the current disclosure or revoke sharing. Revocation clears conversation state and invalidates in-flight results. A changed disclosure requires consent to its current version before sharing."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathProvider"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ChatConsent"}
            example: {"decision":"grant","disclosureVersion":"chat-disclosure-1"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ChatConnection"}
              example: {"provider":"chatgpt","qualification":"qualified","connection":"connected","consent":"granted","disclosureVersion":"chat-disclosure-1","disclosure":"Your messages and relevant approved driving summaries are sent to the connected provider."}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/connections/chat/{provider}/messages":
    post:
      operationId: "sendChatMessage"
      tags: ["M08"]
      description: "Check current connection and first-use consent before assembling eligible owner context. Forward driver messages and PRD section 8.8 driving fields only. Return actionable provider failures and suppress results invalidated in flight."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathProvider"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/ChatSend"}
            example: {"conversationId":"8e3a6200-4d85-4abd-a790-000000000017","message":"How many incidents were recorded in this session?","sessionIds":["8e3a6200-4d85-4abd-a790-000000000003"]}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ChatReply"}
              example: {"conversationId":"8e3a6200-4d85-4abd-a790-000000000017","reply":"The selected session contains one recorded incident.","scope":["8e3a6200-4d85-4abd-a790-000000000003"],"generatedAt":"2026-11-10T09:20:05Z"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "502": {"$ref":"#/components/responses/Http502"}
        "503": {"$ref":"#/components/responses/Http503"}
        "504": {"$ref":"#/components/responses/Http504"}
  "/api/v1/connections/chat/{provider}/conversations/{conversationId}":
    delete:
      operationId: "closeChat"
      tags: ["M08"]
      description: "Discard the owned temporary conversation and suppress in-flight responses for it. Closing the UI clears its copy immediately even during an outage."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathProvider"},{"$ref":"#/components/parameters/PathConversation"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/connections/chat/{provider}":
    delete:
      operationId: "disconnectChat"
      tags: ["M08"]
      description: "End active chats, revoke local sharing, remove provider credential material, and carry out the official disconnect flow where applicable."
      x-authority: "Verified eligible driver · current owner and action"
      parameters: [{"$ref":"#/components/parameters/PathProvider"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/admin/entry":
    get:
      operationId: "getAdminEntry"
      tags: ["M09"]
      description: "Resolve verification and permitted next step for an active principal or eligible invitee. Gate private staff functionality on a current session-bound MFA verification."
      x-authority: "Verified Clerk identity · admin entry only"
      security: [{"adminEntrySession":[]}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AdminEntry"}
              example: {"state":"active","adminId":"8e3a6200-4d85-4abd-a790-000000000014","role":"staff","permissions":["accountSupport"]}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/session":
    get:
      operationId: "getAdminSessionContext"
      tags: ["M09"]
      description: "Return active principal role, effective permissions, and fresh-MFA status for an active MFA-verified session."
      x-authority: "Active admin session"
      security: [{"adminSession":[]}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AdminSessionContext"}
              example: {"adminId":"8e3a6200-4d85-4abd-a790-000000000014","role":"staff","permissions":["accountSupport"],"freshMfa":true}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/invitations/check":
    post:
      operationId: "checkAdminInvite"
      tags: ["M09"]
      description: "Check bounded eligibility of a pending staff invitation for the signed-in verified primary email without disclosing invited email or permission details."
      x-authority: "Verified Clerk identity"
      security: [{"adminEntrySession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/AdminInviteRedeem"}
            example: {"invitationToken":"invite_fixture_b8"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AdminInviteCheck"}
              example: {"status":"eligible"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/invitations":
    post:
      operationId: "createAdminInvite"
      tags: ["M09"]
      description: "Create an expiring single-use invitation bound to the intended verified email identity. Invitations grant only the specified Staff permissions after identity binding and enrollment."
      x-authority: "Owner + fresh MFA"
      security: [{"adminSession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/AdminInviteInput"}
            example: {"registeredEmail":"omar@example.net","permissions":["accountSupport"]}
      responses:
        "201":
          description: "Resource created."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AdminInvite"}
              example: {"inviteId":"8e3a6200-4d85-4abd-a790-000000000015","expiresAt":"2026-11-11T09:00:00Z","invitationPath":"/admin/invite/invite_fixture_b8"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/invitations/redemption":
    post:
      operationId: "redeemAdminInvite"
      tags: ["M09"]
      description: "Bind invitation to the current verified Clerk identity and consume it once. Move to enrollment. Reject expired, mismatched or consumed tokens."
      x-authority: "Verified identity bound to invitation"
      security: [{"adminEntrySession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/AdminInviteRedeem"}
            example: {"invitationToken":"invite_fixture_b8"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AdminEntry"}
              example: {"state":"active","adminId":"8e3a6200-4d85-4abd-a790-000000000014","role":"staff","permissions":["accountSupport"]}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/mfa/enrollment":
    post:
      operationId: "startAdminEnrollment"
      tags: ["M09"]
      description: "Issue an expiring authenticator enrollment only for provisioned or recovered eligible identity. Return a setup URI over a private response and clear any replaced pending enrollment."
      x-authority: "Verified Clerk identity · MFA enrollment eligible"
      security: [{"adminEntrySession":[]}]
      responses:
        "201":
          description: "Resource created."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Enrollment"}
              example: {"enrollmentId":"8e3a6200-4d85-4abd-a790-000000000016","setupUri":"otpauth://totp/RAFIQ:omar@example.net?secret=JBSWY3DPEHPK3PXP&issuer=RAFIQ","expiresAt":"2026-11-10T09:05:00Z"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/mfa/enrollment/verification":
    post:
      operationId: "verifyAdminEnrollment"
      tags: ["M09"]
      description: "Verify the active enrollment and unused TOTP, bind verification to the current session, and issue recovery codes once. Encrypt authenticator secret and hash recovery codes."
      x-authority: "Verified Clerk identity · bound pending enrollment"
      security: [{"adminEntrySession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/EnrollmentVerify"}
            example: {"enrollmentId":"8e3a6200-4d85-4abd-a790-000000000016","code":"384721"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/RecoveryCodes"}
              example: {"codes":["recovery_fixture_f16","recovery_fixture_f17"]}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/mfa/verification":
    post:
      operationId: "verifyAdminTotp"
      tags: ["M09"]
      description: "Verify an unused current TOTP under rate limits. Bind verified and fresh-sensitive-action state to the Clerk session. Use again for step-up with a fresh code."
      x-authority: "Verified Clerk identity · active enrolled admin"
      security: [{"adminEntrySession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/SecondFactor"}
            example: {"code":"384721"}
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/mfa/recovery":
    post:
      operationId: "recoverAdminMfa"
      tags: ["M09"]
      description: "Consume one valid recovery code under the verified identity, terminate affected verification state and grants for existing admin sessions, and open secure re-enrollment. Audit recovery without the code."
      x-authority: "Verified Clerk identity · bound unspent recovery code"
      security: [{"adminEntrySession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/RecoveryRedeem"}
            example: {"code":"recovery_fixture_f16"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AdminEntry"}
              example: {"state":"active","adminId":"8e3a6200-4d85-4abd-a790-000000000014","role":"staff","permissions":["accountSupport"]}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/staff":
    get:
      operationId: "listStaff"
      tags: ["M09"]
      description: "List administrative principals and their scoped permissions. This lookup does not expose driver workspace data."
      x-authority: "Owner"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StaffPage"}
              example: {"items":[{"adminId":"8e3a6200-4d85-4abd-a790-000000000014","role":"staff","state":"active","permissions":["accountSupport","suspension"]}],"nextCursor":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/staff/{adminId}/access":
    put:
      operationId: "putStaffAccess"
      tags: ["M09"]
      description: "Change grants, active status, or role. Only an enrolled eligible principal can become Owner. Serialize last-Owner protection and changes, invalidate revoked access immediately and audit the operation."
      x-authority: "Owner + fresh MFA"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/PathAdmin"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/StaffChange"}
            example: {"role":"staff","permissions":["accountSupport","suspension"],"enabled":true}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/StaffPrincipal"}
              example: {"adminId":"8e3a6200-4d85-4abd-a790-000000000014","role":"staff","state":"active","permissions":["accountSupport","suspension"]}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/staff/{adminId}/mfa/reset":
    post:
      operationId: "resetStaffMfa"
      tags: ["M09"]
      description: "Allow an eligible Owner to reset another admin’s enrollment after fresh verification. Invalidate existing admin session authority, audit the reset, and require re-enrollment."
      x-authority: "Owner + fresh MFA · other admin"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/PathAdmin"}]
      responses:
        "204":
          description: "Successful response with no body."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/health":
    get:
      operationId: "getServiceHealth"
      tags: ["M09"]
      description: "Return bounded operational projections, current freshness, readings and per-channel counts at the query cutoff. Differentiate incomplete and unqualified signals from confirmed outage. Default to last 24 hours."
      x-authority: "viewMetrics or Owner"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/HealthWindow"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Health"}
              example: {"cutoff":"2026-11-10T09:15:00Z","signals":[],"delivery":[]}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/admin/release-readiness":
    get:
      operationId: "getReleaseReadiness"
      tags: ["M09"]
      description: "Return read-only release evidence references and separately tracked gate states. Access to linked evidence remains subject to its own authority."
      x-authority: "viewMetrics or Owner"
      security: [{"adminSession":[]}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/ReleaseReadiness"}
              example: {"gates":[]}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/admin/adoption":
    post:
      operationId: "resolveAdoption"
      tags: ["M09"]
      description: "Read a disclosure-checked range using approved publication units and current eligibility. Withhold inferable small groups across revisions, ranges, totals and funnel steps. Never synthesize exact distinct totals from anonymous buckets."
      x-authority: "viewMetrics or Owner"
      security: [{"adminSession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/AdoptionRequest"}
            example: {"timeZone":"Africa/Cairo","range":{"kind":"last7Days"}}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/Adoption"}
              example:
                timeZone: "Africa/Cairo"
                from: null
                through: null
                publicationRevision: null
                coverageThrough: null
                cohortComplete: false
                cards:
                  signups:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                  verified:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                  firstSession:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                  activeDrivers:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                  completedSessions:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                funnel:
                  verificationConversion:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                  firstSessionConversion:
                    status: "available"
                    value: 1
                    unit: "count"
                    denominator: null
                    sampleSize: 1
                    reason: null
                trend: []
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/admin/support/accounts/lookup":
    post:
      operationId: "lookupSupportedAccount"
      tags: ["M09"]
      description: "Normalize and match a single exact registered email or account ID. Audit lookup before returning only the allowed account fields. Do not record unmatched submitted emails."
      x-authority: "accountSupport or Owner"
      security: [{"adminSession":[]}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/SupportLookup"}
            example: {"registeredEmail":"nour@example.net"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SupportAccount"}
              example: {"accountId":"8e3a6200-4d85-4abd-a790-000000000001","registeredEmail":"nour@example.net","verificationStatus":"verified","accountStatus":"active","signedUpAt":"2026-11-09T13:10:00Z"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/support/accounts/{accountId}/messages":
    post:
      operationId: "sendSupportMessage"
      tags: ["M09"]
      description: "Send an allowed verification or recovery request through the identity lifecycle to the registered email. Record durable intent and outcome, apply per-actor and per-target limits, and deduplicate before sending. In local-live, send through the allowlisted Resend adapter and fail closed without it."
      x-authority: "accountSupport or Owner"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/PathAccount"},{"$ref":"#/components/parameters/IdempotencyKey"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/SupportMessage"}
            example: {"kind":"recovery"}
      responses:
        "202":
          description: "Durably accepted for processing."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SupportMessageStatus"}
              example: {"state":"accepted"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
        "502": {"$ref":"#/components/responses/Http502"}
        "503": {"$ref":"#/components/responses/Http503"}
  "/api/v1/admin/support/accounts/{accountId}/status":
    put:
      operationId: "changeAccountLifecycle"
      tags: ["M09"]
      description: "Apply the approved reason and fresh re-verification. Commit suspension or reinstatement with audit, revoke existing authority on suspension, and require fresh identity after reinstatement. Identical retries preserve the committed outcome."
      x-authority: "accountSupport and suspension, or Owner · fresh MFA"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/PathAccount"}]
      requestBody:
        required: true
        content:
          "application/json":
            schema: {"$ref":"#/components/schemas/SupportLifecycle"}
            example: {"action":"suspend","reasonCode":"controlledUseEligibility"}
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/SupportAccount"}
              example: {"accountId":"8e3a6200-4d85-4abd-a790-000000000001","registeredEmail":"nour@example.net","verificationStatus":"verified","accountStatus":"restricted","signedUpAt":"2026-11-09T13:10:00Z"}
        "400": {"$ref":"#/components/responses/Http400"}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "404": {"$ref":"#/components/responses/Http404"}
        "409": {"$ref":"#/components/responses/Http409"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/audit":
    get:
      operationId: "listAdminAudit"
      tags: ["M09"]
      description: "Page the 90-day append-only history by actor, action, outcome and UTC date bounds. Enforce linked identifier deletion rules and return safe opaque target references only."
      x-authority: "Owner"
      security: [{"adminSession":[]}]
      parameters: [{"$ref":"#/components/parameters/Cursor"},{"$ref":"#/components/parameters/Limit"},{"$ref":"#/components/parameters/FromUtc"},{"$ref":"#/components/parameters/BeforeUtc"},{"$ref":"#/components/parameters/AuditActor"},{"$ref":"#/components/parameters/AuditAction"},{"$ref":"#/components/parameters/AuditOutcome"}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AuditPage"}
              example: {"items":[],"nextCursor":null}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "422": {"$ref":"#/components/responses/Http422"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
  "/api/v1/admin/audit/options":
    get:
      operationId: "getAdminAuditOptions"
      tags: ["M09"]
      description: "Return authorized opaque audit actor projections (including historical/revoked actors) and the recognized audit action catalog for A09 filtering."
      x-authority: "Owner"
      security: [{"adminSession":[]}]
      responses:
        "200":
          description: "Successful response."
          headers:
            X-Request-Id: {"$ref":"#/components/headers/RequestId"}
            Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
          content:
            "application/json":
              schema: {"$ref":"#/components/schemas/AuditOptions"}
              example: {"actors":[{"actorId":"8e3a6200-4d85-4abd-a790-000000000014","role":"owner","state":"active"}],"actions":[{"action":"admin_support_lookup","label":"Look up driver account"}]}
        "401": {"$ref":"#/components/responses/Http401"}
        "403": {"$ref":"#/components/responses/Http403"}
        "429": {"$ref":"#/components/responses/Http429"}
        "500": {"$ref":"#/components/responses/Http500"}
components:
  securitySchemes:
    driverSession:
      type: "http"
      scheme: "bearer"
      bearerFormat: "Clerk session"
      description: "Verified eligible driver unless an onboarding operation explicitly narrows access."
    adminEntrySession:
      type: "http"
      scheme: "bearer"
      bearerFormat: "Clerk session"
      description: "Verified identity and the entry or recovery prerequisites in x-authority."
    adminSession:
      type: "http"
      scheme: "bearer"
      bearerFormat: "Clerk session"
      description: "Active admin principal and session-bound MFA, current step-up where required."
    mcpAccess:
      type: "http"
      scheme: "bearer"
      bearerFormat: "Clerk OAuth access token"
      description: "Discover OAuth issuer from resource metadata. Each tool requires its own current grant and scope."
    clerkSignature:
      type: "apiKey"
      in: "header"
      name: "svix-signature"
      description: "Validate against configured Clerk secret and corresponding Svix ID and timestamp."
    resendSignature:
      type: "apiKey"
      in: "header"
      name: "svix-signature"
      description: "Validate against configured Resend secret and corresponding Svix ID and timestamp."
  parameters:
    Cursor:
      name: "cursor"
      in: "query"
      description: "Opaque forward cursor for the same authorized scope, filters, and ordering."
      schema: {"type":"string","minLength":1,"maxLength":512}
      example: "cursor_example_Tf51"
    Limit:
      name: "limit"
      in: "query"
      description: "Maximum number of records."
      schema: {"type":"integer","minimum":1,"maximum":100,"default":25}
      example: 25
    SessionLimit:
      name: "limit"
      in: "query"
      description: "Maximum number of session records; defaults to the D06 page size."
      schema: {"type":"integer","minimum":1,"maximum":50,"default":25}
      example: 25
    FromUtc:
      name: "from"
      in: "query"
      description: "Inclusive UTC instant."
      schema: {"type":"string","format":"date-time"}
      example: "2026-11-10T09:00:00Z"
    BeforeUtc:
      name: "before"
      in: "query"
      description: "Exclusive UTC instant."
      schema: {"type":"string","format":"date-time"}
      example: "2026-11-10T09:20:00Z"
    SessionState:
      name: "state"
      in: "query"
      description: "Filter by session lifecycle."
      schema: {"type":"string","enum":["active","syncing","ended"]}
      example: "ended"
    StartMs:
      name: "startMs"
      in: "query"
      required: true
      description: "Inclusive elapsed millisecond bound."
      schema: {"type":"integer","minimum":0}
      example: 295000
    BeforeMs:
      name: "beforeMs"
      in: "query"
      required: true
      description: "Exclusive elapsed millisecond bound greater than startMs and within the allowed timeline window."
      schema: {"type":"integer","minimum":1}
      example: 315000
    SessionId:
      name: "sessionId"
      in: "query"
      description: "Filter by an owned session."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000003"
    Behavior:
      name: "behavior"
      in: "query"
      description: "Match clips with this constituent behavior."
      schema: {"$ref":"#/components/schemas/Behavior"}
      example: "drowsiness"
    Behaviors:
      name: "behavior"
      in: "query"
      description: "Repeat the parameter to select any listed behavior. Omit for all."
      schema: {"type":"array","maxItems":30,"uniqueItems":true,"items":{"$ref":"#/components/schemas/Behavior"}}
      example: ["drowsiness"]
      style: "form"
      explode: true
    HealthWindow:
      name: "window"
      in: "query"
      description: "Interval ending at the server query cutoff."
      schema: {"type":"string","enum":["1h","24h","7d","30d"],"default":"24h"}
      example: "24h"
    AuditActor:
      name: "actorId"
      in: "query"
      description: "Filter by opaque admin principal ID."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000014"
    AuditAction:
      name: "action"
      in: "query"
      description: "Filter by recognized audit action."
      schema: {"type":"string","minLength":1,"maxLength":80}
      example: "suspend"
    AuditOutcome:
      name: "outcome"
      in: "query"
      description: "Filter by outcome."
      schema: {"type":"string","enum":["succeeded","failed","denied"]}
      example: "succeeded"
    IdempotencyKey:
      name: "Idempotency-Key"
      in: "header"
      required: true
      description: "Caller-generated replay identity for this logical operation."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000026"
    ContentLength:
      name: "Content-Length"
      in: "header"
      description: "Body length in bytes when advertised by the HTTP transport. If absent, count streamed bytes to the registered size. Browser code lets the transport set this header."
      schema: {"type":"integer","minimum":1,"maximum":20000000}
      example: 128000
    Range:
      name: "Range"
      in: "header"
      description: "Optional single byte range."
      schema: {"type":"string","pattern":"^bytes=([0-9]+-[0-9]*|-[0-9]+)$"}
      example: "bytes=0-1023"
    SvixId:
      name: "svix-id"
      in: "header"
      required: true
      description: "Provider event identifier matching the signed envelope."
      schema: {"type":"string","minLength":1,"maxLength":192}
      example: "msg_fixture_1"
    SvixTimestamp:
      name: "svix-timestamp"
      in: "header"
      required: true
      description: "Provider signature timestamp."
      schema: {"type":"string","pattern":"^[0-9]+$"}
      example: "1794302100"
    SvixSignature:
      name: "svix-signature"
      in: "header"
      required: true
      description: "Signature over raw body and associated Svix headers. Syntax-only fixture."
      schema: {"type":"string","minLength":1,"maxLength":1024}
      example: "v1,Zml4dHVyZS1zaWduYXR1cmU="
    McpProtocolVersion:
      name: "MCP-Protocol-Version"
      in: "header"
      required: true
      description: "Proposed qualified revision. Must match body metadata on requests."
      schema: {"const":"2026-07-28"}
      example: "2026-07-28"
    McpMethod:
      name: "Mcp-Method"
      in: "header"
      required: true
      description: "Must match the JSON-RPC request method."
      schema: {"type":"string","minLength":1,"maxLength":128}
      example: "tools/call"
    McpName:
      name: "Mcp-Name"
      in: "header"
      description: "Required for tools/call and must match params.name."
      schema: {"type":"string","minLength":1,"maxLength":128}
      example: "get_report_status"
    McpOrigin:
      name: "Origin"
      in: "header"
      description: "Validate against the permitted origin policy whenever present."
      schema: {"type":"string","format":"uri"}
      example: "https://client.example.net"
    PathDevice:
      name: "deviceId"
      in: "path"
      required: true
      description: "Opaque device identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000002"
    PathSession:
      name: "sessionId"
      in: "path"
      required: true
      description: "Opaque session identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000003"
    PathIncident:
      name: "incidentId"
      in: "path"
      required: true
      description: "Opaque incident identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000004"
    PathClip:
      name: "clipId"
      in: "path"
      required: true
      description: "Opaque clip identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000007"
    PathContact:
      name: "contactId"
      in: "path"
      required: true
      description: "Opaque contact identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000008"
    PathSequence:
      name: "sequenceId"
      in: "path"
      required: true
      description: "Opaque sequence identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000009"
    PathGrant:
      name: "grantId"
      in: "path"
      required: true
      description: "Opaque grant identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000011"
    PathReport:
      name: "reportId"
      in: "path"
      required: true
      description: "Opaque report identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000012"
    PathExport:
      name: "exportId"
      in: "path"
      required: true
      description: "Opaque export identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000013"
    PathDownload:
      name: "downloadId"
      in: "path"
      required: true
      description: "Opaque download identifier within the caller’s authorized scope."
      schema: {"type":"string","minLength":1,"maxLength":128}
      example: "dl_example_4f9b"
    PathProvider:
      name: "provider"
      in: "path"
      required: true
      description: "Provider key."
      schema: {"$ref":"#/components/schemas/ChatProvider"}
      example: "chatgpt"
    PathConversation:
      name: "conversationId"
      in: "path"
      required: true
      description: "Opaque conversation identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000017"
    PathJob:
      name: "jobId"
      in: "path"
      required: true
      description: "Opaque job identifier within the caller’s authorized scope."
      schema: {"type":"string","minLength":1,"maxLength":128}
      example: "job_example_3d91"
    PathAdmin:
      name: "adminId"
      in: "path"
      required: true
      description: "Opaque admin identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000014"
    PathAccount:
      name: "accountId"
      in: "path"
      required: true
      description: "Opaque account identifier within the caller’s authorized scope."
      schema: {"type":"string","format":"uuid"}
      example: "8e3a6200-4d85-4abd-a790-000000000001"
  headers:
    RequestId:
      description: "Opaque correlation identifier."
      schema: {"type":"string","minLength":1,"maxLength":128}
      example: "req_example_7ba2"
    CachePrivate:
      description: "Keep protected responses out of caches."
      schema: {"const":"private, no-store"}
      example: "private, no-store"
    RetryAfter:
      description: "Delay before retrying or polling when supplied."
      schema: {"type":"integer","minimum":0}
      example: 3
    ContentLength:
      description: "Body length in bytes."
      schema: {"type":"integer","minimum":0}
      example: 128000
    AcceptRanges:
      description: "Supported unit for a single range."
      schema: {"const":"bytes"}
      example: "bytes"
    ContentRange:
      description: "Range included and total body length for a 206 response."
      schema: {"type":"string","pattern":"^bytes [0-9]+-[0-9]+/[0-9]+$"}
      example: "bytes 0-1023/128000"
    UnsatisfiedRange:
      description: "Authorized complete entity length when the range is invalid or unsatisfiable."
      schema: {"type":"string","pattern":"^bytes \\*/[0-9]+$"}
      example: "bytes */128000"
    Disposition:
      description: "Attachment using a sanitized format-appropriate filename."
      schema: {"type":"string","pattern":"^attachment;"}
      example: "attachment; filename=\"rafiq-report.pdf\""
    Authenticate:
      description: "Bearer challenge for authentication and OAuth scope errors."
      schema: {"type":"string","minLength":1,"maxLength":512}
      example: "Bearer realm=\"rafiq\""
    McpAuthenticate:
      description: "OAuth protected-resource discovery and scope challenge when required."
      schema: {"type":"string","minLength":1,"maxLength":512}
      example: "Bearer resource_metadata=\"https://api.rafiq.example/.well-known/oauth-protected-resource/mcp\""
  responses:
    Http400:
      description: "Malformed request"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:malformed_request","title":"Malformed request","status":400,"code":"malformed_request","requestId":"req_example_7ba2"}
    Http401:
      description: "Authentication required"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        WWW-Authenticate: {"$ref":"#/components/headers/Authenticate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:authentication_required","title":"Authentication required","status":401,"code":"authentication_required","requestId":"req_example_7ba2"}
    Http403:
      description: "Action forbidden"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          examples:
            forbidden:
              value: {"type":"urn:rafiq:problem:forbidden","title":"Action forbidden","status":403,"code":"forbidden","requestId":"req_example_7ba2"}
            restricted:
              value: {"type":"urn:rafiq:problem:account_restricted","title":"Account access restricted","status":403,"code":"account_restricted","requestId":"req_example_7ba2","supportContact":"support@rafiq.example"}
    Http404:
      description: "Resource unavailable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:resource_unavailable","title":"Resource unavailable","status":404,"code":"resource_unavailable","requestId":"req_example_7ba2"}
    Http405:
      description: "Method not allowed"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:method_not_allowed","title":"Method not allowed","status":405,"code":"method_not_allowed","requestId":"req_example_7ba2"}
    Http406:
      description: "Representation unavailable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:representation_unavailable","title":"Representation unavailable","status":406,"code":"representation_unavailable","requestId":"req_example_7ba2"}
    Http409:
      description: "Request conflicts with current state"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:state_conflict","title":"Request conflicts with current state","status":409,"code":"state_conflict","requestId":"req_example_7ba2"}
    Http410:
      description: "Resource or capture window has expired"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:capture_expired","title":"The eligible capture window has expired","status":410,"code":"capture_expired","requestId":"req_example_7ba2"}
    Http413:
      description: "Payload exceeds the supported limit"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:payload_too_large","title":"Payload exceeds the supported limit","status":413,"code":"payload_too_large","requestId":"req_example_7ba2"}
    Http415:
      description: "Unsupported media type"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:unsupported_media_type","title":"Unsupported media type","status":415,"code":"unsupported_media_type","requestId":"req_example_7ba2"}
    Http416:
      description: "Range not satisfiable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        Content-Range: {"$ref":"#/components/headers/UnsatisfiedRange"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:range_not_satisfiable","title":"Range not satisfiable","status":416,"code":"range_not_satisfiable","requestId":"req_example_7ba2"}
    Http422:
      description: "Request validation failed"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:validation_failed","title":"Request validation failed","status":422,"code":"validation_failed","requestId":"req_example_7ba2","errors":[{"pointer":"/startedAt","code":"invalid_datetime"}]}
    Http429:
      description: "Request rate exceeded"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        Retry-After: {"$ref":"#/components/headers/RetryAfter"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:rate_limited","title":"Request rate exceeded","status":429,"code":"rate_limited","requestId":"req_example_7ba2"}
    Http500:
      description: "Unexpected server failure"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:internal_error","title":"Unexpected server failure","status":500,"code":"internal_error","requestId":"req_example_7ba2"}
    Http502:
      description: "Provider request failed"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:dependency_error","title":"Provider request failed","status":502,"code":"dependency_error","requestId":"req_example_7ba2"}
    Http503:
      description: "Temporarily unavailable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        Retry-After: {"$ref":"#/components/headers/RetryAfter"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:temporarily_unavailable","title":"Temporarily unavailable","status":503,"code":"temporarily_unavailable","requestId":"req_example_7ba2"}
    Http504:
      description: "Provider request timed out"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/problem+json":
          schema: {"$ref":"#/components/schemas/Problem"}
          example: {"type":"urn:rafiq:problem:dependency_timeout","title":"Provider request timed out","status":504,"code":"dependency_timeout","requestId":"req_example_7ba2"}
    Mcp400:
      description: "Malformed request"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/json":
          schema: {"$ref":"#/components/schemas/McpReply"}
          example: {"jsonrpc":"2.0","id":7,"error":{"code":-32020,"message":"The routing headers do not match the request."}}
    Mcp404:
      description: "Resource unavailable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
      content:
        "application/json":
          schema: {"$ref":"#/components/schemas/McpReply"}
          example: {"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"Method not found."}}
    Mcp401:
      description: "Authentication required"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        WWW-Authenticate: {"$ref":"#/components/headers/McpAuthenticate"}
    Mcp403:
      description: "Action forbidden"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        WWW-Authenticate: {"$ref":"#/components/headers/McpAuthenticate"}
    Mcp406:
      description: "Representation unavailable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
    Mcp413:
      description: "Payload exceeds the supported limit"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
    Mcp429:
      description: "Request rate exceeded"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        Retry-After: {"$ref":"#/components/headers/RetryAfter"}
    Mcp500:
      description: "Unexpected server failure"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
    Mcp503:
      description: "Temporarily unavailable"
      headers:
        X-Request-Id: {"$ref":"#/components/headers/RequestId"}
        Cache-Control: {"$ref":"#/components/headers/CachePrivate"}
        Retry-After: {"$ref":"#/components/headers/RetryAfter"}
  schemas:
    Problem:
      type: "object"
      additionalProperties: false
      required: ["type","title","status","code","requestId"]
      properties:
        type:
          type: "string"
          format: "uri"
        title:
          type: "string"
          minLength: 1
          maxLength: 128
        status:
          type: "integer"
          minimum: 400
          maximum: 599
        code:
          type: "string"
          minLength: 1
          maxLength: 80
        requestId:
          type: "string"
          minLength: 1
          maxLength: 128
        detail:
          type: "string"
          minLength: 1
          maxLength: 450
        errors:
          type: "array"
          items: {"$ref":"#/components/schemas/FieldError"}
          maxItems: 50
        supportContact:
          type: "string"
          format: "email"
    FieldError:
      type: "object"
      additionalProperties: false
      required: ["pointer","code"]
      properties: {"pointer":{"type":"string","pattern":"^/"},"code":{"type":"string","minLength":1,"maxLength":64}}
    ActorState:
      type: "string"
      enum: ["verificationRequired","onboardingRequired","active","restricted","releasePending"]
    ControlledUseConditions:
      type: "object"
      additionalProperties: false
      required: ["version", "stationary", "supervised", "camera", "recording"]
      properties:
        version: {"type":"string","minLength":1,"maxLength":64}
        stationary: {"type":"string","minLength":1,"maxLength":1000}
        supervised: {"type":"string","minLength":1,"maxLength":1000}
        camera: {"type":"string","minLength":1,"maxLength":1000}
        recording: {"type":"string","minLength":1,"maxLength":1000}
    DriverEntryContext:
      type: "object"
      additionalProperties: false
      required: ["destination", "accountId", "acceptedVersion"]
      properties:
        destination: {"type":"string","enum":["dashboard","readiness"]}
        accountId: {"type":"string","format":"uuid"}
        acceptedVersion: {"type":"string","minLength":1,"maxLength":64}
    Account:
      type: "object"
      additionalProperties: false
      required: ["accountId","status","displayName","registeredEmail","verified","acceptedVersion","requiredVersion","supportContact"]
      properties:
        accountId:
          type: "string"
          format: "uuid"
        status: {"$ref":"#/components/schemas/ActorState"}
        displayName:
          anyOf: [{"type":"string","minLength":1,"maxLength":100},{"type":"null"}]
        registeredEmail:
          type: "string"
          format: "email"
        verified:
          type: "boolean"
        acceptedVersion:
          anyOf: [{"type":"string","minLength":1,"maxLength":64},{"type":"null"}]
        requiredVersion:
          type: "string"
          minLength: 1
          maxLength: 64
        supportContact:
          anyOf: [{"type":"string","format":"email"},{"type":"null"}]
    Acceptance:
      type: "object"
      additionalProperties: false
      required: ["version","accepted"]
      properties: {"version":{"type":"string","minLength":1,"maxLength":64},"accepted":{"const":true}}
    Preferences:
      type: "object"
      additionalProperties: false
      required: ["cameraDeviceId","warningAudio","warningVisibility"]
      properties: {"cameraDeviceId":{"anyOf":[{"type":"string","minLength":1,"maxLength":128},{"type":"null"}]},"warningAudio":{"type":"boolean"},"warningVisibility":{"type":"string","enum":["default","enhanced"]}}
    AccountPatch:
      type: "object"
      additionalProperties: false
      required: ["displayName"]
      properties: {"displayName":{"type":"string","minLength":1,"maxLength":100}}
    AccountDeletion:
      type: "object"
      additionalProperties: false
      required: ["state"]
      properties: {"state":{"const":"accessRevoked"}}
    DeviceKeyInput:
      type: "object"
      additionalProperties: false
      required: ["dataKey","keyVersion"]
      properties: {"dataKey":{"type":"string","contentEncoding":"base64","minLength":44,"maxLength":44},"keyVersion":{"type":"string","minLength":1,"maxLength":64}}
    DeviceKey:
      type: "object"
      additionalProperties: false
      required: ["deviceId","keyVersion","wrappedKey"]
      properties: {"deviceId":{"type":"string","format":"uuid"},"keyVersion":{"type":"string","minLength":1,"maxLength":64},"wrappedKey":{"type":"string","minLength":1,"maxLength":2048}}
    UnwrappedKey:
      type: "object"
      additionalProperties: false
      required: ["deviceId","keyVersion","dataKey"]
      properties: {"deviceId":{"type":"string","format":"uuid"},"keyVersion":{"type":"string","minLength":1,"maxLength":64},"dataKey":{"type":"string","contentEncoding":"base64","minLength":44,"maxLength":44}}
    Behavior:
      type: "string"
      pattern: "^[a-z][a-zA-Z0-9]{0,39}$"
      description: "Enabled code in the referenced behavior catalog. Baseline: drowsiness, distraction, phoneUse, eating, drinking."
    Severity:
      type: "string"
      pattern: "^[a-z][a-zA-Z0-9]{0,39}$"
      description: "Approved severity code for the referenced policy version."
    Versions:
      type: "object"
      additionalProperties: false
      required: ["catalog","model","policy"]
      properties: {"catalog":{"type":"string","minLength":1,"maxLength":64},"model":{"type":"string","minLength":1,"maxLength":64},"policy":{"type":"string","minLength":1,"maxLength":64}}
    Readiness:
      type: "object"
      additionalProperties: false
      required: ["cameraReady","assetsReady","stationary","recordingDecision","operatingMode","supervisorDelegated"]
      properties:
        cameraReady:
          const: true
        assetsReady:
          const: true
        stationary:
          const: true
        recordingDecision:
          type: "string"
          enum: ["granted","declined"]
        operatingMode:
          type: "string"
          enum: ["stationary","supervised"]
        supervisorDelegated:
          type: "boolean"
    StartSession:
      type: "object"
      additionalProperties: false
      required: ["deviceId","startedAt","versions","readiness","consentRevision","monitoringTabId"]
      properties:
        deviceId:
          type: "string"
          format: "uuid"
        startedAt:
          type: "string"
          format: "date-time"
        versions: {"$ref":"#/components/schemas/Versions"}
        readiness: {"$ref":"#/components/schemas/Readiness"}
        consentRevision:
          type: "string"
          minLength: 1
          maxLength: 64
        monitoringTabId:
          type: "string"
          format: "uuid"
    Session:
      type: "object"
      additionalProperties: false
      required: ["sessionId","startedAt","endedAt","state","analyticsState","lastDurableObservationMs","versions"]
      properties:
        sessionId:
          type: "string"
          format: "uuid"
        startedAt:
          type: "string"
          format: "date-time"
        endedAt:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
        state:
          type: "string"
          enum: ["active","syncing","ended"]
        analyticsState:
          type: "string"
          enum: ["pending","ready","unavailable"]
        lastDurableObservationMs:
          anyOf: [{"type":"integer","minimum":0},{"type":"null"}]
        versions: {"$ref":"#/components/schemas/Versions"}
    SessionPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/Session"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    Finalization:
      oneOf:
        - type: "object"
          additionalProperties: false
          required: ["kind","endedAt","elapsedMs","requiredItemIds"]
          properties:
            kind: {"const":"normal"}
            endedAt: {"type":"string","format":"date-time"}
            elapsedMs: {"type":"integer","minimum":0}
            requiredItemIds: {"$ref":"#/components/schemas/FinalizationManifest"}
        - type: "object"
          additionalProperties: false
          required: ["kind","requiredItemIds"]
          properties:
            kind: {"const":"interrupted"}
            requiredItemIds: {"$ref":"#/components/schemas/FinalizationManifest"}
    FinalizationManifest:
      type: "array"
      uniqueItems: true
      items: {"type":"string","format":"uuid"}
      description: "Stable IDs for the eligible required session records known to the client. The local fixture accepts up to 10,000 IDs so a 30-minute queue fits. An interrupted session uses the last durable observation for its effective duration."
    Bounds:
      type: "object"
      additionalProperties: false
      required: ["startMs","endMs"]
      properties: {"startMs":{"type":"integer","minimum":0},"endMs":{"type":"integer","minimum":0}}
    ObservationInterval:
      type: "object"
      additionalProperties: false
      required: ["startMs","endMs","state","reason","observableBehaviors"]
      properties:
        startMs:
          type: "integer"
          minimum: 0
        endMs:
          type: "integer"
          minimum: 0
        state:
          type: "string"
          enum: ["usable","observationLoss","deliberatePause"]
        reason:
          anyOf: [{"type":"string","enum":["cameraLost","poorLight","obstructed","lowConfidence","otherUnusable"]},{"type":"null"}]
        observableBehaviors:
          type: "array"
          items: {"$ref":"#/components/schemas/Behavior"}
          maxItems: 30
    Measurement:
      type: "object"
      additionalProperties: false
      required: ["code","unit","value"]
      properties: {"code":{"type":"string","minLength":1,"maxLength":64,"description":"Stable cue or measurement code in the qualified series or policy catalog."},"unit":{"type":"string","minLength":1,"maxLength":50},"value":{"type":"number"}}
    MeasurementSample:
      type: "object"
      additionalProperties: false
      required: ["elapsedMs","observableBehaviors","values"]
      properties: {"elapsedMs":{"type":"integer","minimum":0},"observableBehaviors":{"type":"array","items":{"$ref":"#/components/schemas/Behavior"},"maxItems":30},"values":{"type":"array","items":{"$ref":"#/components/schemas/Measurement"},"maxItems":50}}
    MeasurementSeries:
      type: "object"
      additionalProperties: false
      required: ["seriesVersion","samples"]
      properties: {"seriesVersion":{"type":"string","minLength":1,"maxLength":64},"samples":{"type":"array","items":{"$ref":"#/components/schemas/MeasurementSample"},"minItems":1}}
    Detection:
      type: "object"
      additionalProperties: false
      required: ["detectionId","behavior","startMs","endMs","confidence","measurements"]
      properties:
        detectionId:
          type: "string"
          format: "uuid"
        behavior: {"$ref":"#/components/schemas/Behavior"}
        startMs:
          type: "integer"
          minimum: 0
        endMs:
          type: "integer"
          minimum: 0
        confidence:
          type: "number"
          minimum: 0
          maximum: 1
        measurements:
          type: "array"
          items: {"$ref":"#/components/schemas/Measurement"}
          maxItems: 50
    Incident:
      type: "object"
      additionalProperties: false
      required: ["incidentId","startMs","endMs","detectionIds"]
      properties: {"incidentId":{"type":"string","format":"uuid"},"startMs":{"type":"integer","minimum":0},"endMs":{"type":"integer","minimum":0},"detectionIds":{"type":"array","items":{"type":"string","format":"uuid"},"minItems":1}}
    Warning:
      type: "object"
      additionalProperties: false
      required: ["warningId","incidentId","detectionIds","severity","elapsedMs","acknowledgedAtMs"]
      properties:
        warningId:
          type: "string"
          format: "uuid"
        incidentId:
          type: "string"
          format: "uuid"
        detectionIds:
          type: "array"
          items:
            type: "string"
            format: "uuid"
          minItems: 1
        severity: {"$ref":"#/components/schemas/Severity"}
        elapsedMs:
          type: "integer"
          minimum: 0
        acknowledgedAtMs:
          anyOf: [{"type":"integer","minimum":0},{"type":"null"}]
    WarningAcknowledgment:
      type: "object"
      additionalProperties: false
      required: ["warningId","acknowledgedAtMs"]
      properties: {"warningId":{"type":"string","format":"uuid"},"acknowledgedAtMs":{"type":"integer","minimum":0}}
    SyncBatch:
      type: "object"
      additionalProperties: false
      required: ["schemaVersion","deviceId","versions","items"]
      properties:
        schemaVersion:
          const: 1
        deviceId:
          type: "string"
          format: "uuid"
        versions: {"$ref":"#/components/schemas/Versions"}
        ending:
          type: "boolean"
          description: "The driver stopped monitoring and is uploading the final required records. An accepted owner- and device-bound batch can move the session to syncing. Finalization still requires durable receipts. Omit this flag during live monitoring."
        items:
          type: "array"
          items: {"$ref":"#/components/schemas/SyncItem"}
          minItems: 1
          description: "Valid item variants. Apply semantic validation independently for identifiable items after the envelope passes."
    SyncReceipt:
      oneOf: [{"type":"object","additionalProperties":false,"required":["itemId","outcome"],"properties":{"itemId":{"type":"string","format":"uuid"},"outcome":{"type":"string","enum":["committed","duplicate"]}}},{"type":"object","additionalProperties":false,"required":["itemId","outcome","reasonCode"],"properties":{"itemId":{"type":"string","format":"uuid"},"outcome":{"type":"string","enum":["retryable","permanentlyIneligible","conflict","invalid"]},"reasonCode":{"type":"string","minLength":1,"maxLength":64}}}]
    SyncResult:
      type: "object"
      additionalProperties: false
      required: ["receipts","session"]
      properties: {"receipts":{"type":"array","items":{"$ref":"#/components/schemas/SyncReceipt"},"minItems":1},"session":{"$ref":"#/components/schemas/Session"}}
    Timeline:
      type: "object"
      additionalProperties: false
      required: ["window","intervals","detections","incidents","warnings","emergencies"]
      properties:
        window: {"$ref":"#/components/schemas/Bounds"}
        intervals:
          type: "array"
          items: {"$ref":"#/components/schemas/ObservationInterval"}
        detections:
          type: "array"
          items: {"$ref":"#/components/schemas/Detection"}
        incidents:
          type: "array"
          items: {"$ref":"#/components/schemas/Incident"}
        warnings:
          type: "array"
          items: {"$ref":"#/components/schemas/Warning"}
        emergencies:
          type: "array"
          items: {"$ref":"#/components/schemas/EmergencyMarker"}
    IncidentDetail:
      type: "object"
      additionalProperties: false
      required: ["incident","detections","warnings","clipId","clipState"]
      properties:
        incident: {"$ref":"#/components/schemas/Incident"}
        detections:
          type: "array"
          items: {"$ref":"#/components/schemas/Detection"}
        warnings:
          type: "array"
          items: {"$ref":"#/components/schemas/Warning"}
        clipId:
          anyOf: [{"type":"string","format":"uuid"},{"type":"null"}]
        clipState:
          type: "string"
          enum: ["available","pending","unavailable"]
    RecordingSettings:
      type: "object"
      additionalProperties: false
      required: ["enabled","behaviors"]
      properties:
        enabled:
          type: "boolean"
        behaviors:
          type: "array"
          items: {"$ref":"#/components/schemas/Behavior"}
          maxItems: 30
          uniqueItems: true
        preSeconds:
          type: "integer"
          minimum: 0
          maximum: 5
          default: 3
        postSeconds:
          type: "integer"
          minimum: 0
          maximum: 5
          default: 3
    RecordingCatalog:
      type: "object"
      additionalProperties: false
      required: ["version","behaviors"]
      properties:
        version: {"type":"string","minLength":1,"maxLength":64}
        behaviors:
          type: "object"
          description: "Eligible behavior codes and display labels for this published catalog version."
          propertyNames: {"$ref":"#/components/schemas/Behavior"}
          additionalProperties: {"type":"string","minLength":1}
          maxProperties: 30
    RecordingConsent:
      type: "object"
      additionalProperties: false
      required: ["revision","settings","catalog"]
      properties: {"revision":{"type":"string","minLength":1,"maxLength":64},"settings":{"$ref":"#/components/schemas/RecordingSettings"},"catalog":{"$ref":"#/components/schemas/RecordingCatalog"}}
    RecordingChange:
      type: "object"
      additionalProperties: false
      required: ["expectedRevision","settings"]
      properties: {"expectedRevision":{"type":"string","minLength":1,"maxLength":64},"settings":{"$ref":"#/components/schemas/RecordingSettings"}}
    ClipRegister:
      type: "object"
      additionalProperties: false
      required: ["incidentId","consentRevision","capturedAt","durationMs","byteLength","truncated"]
      properties:
        incidentId:
          type: "string"
          format: "uuid"
        consentRevision:
          type: "string"
          minLength: 1
          maxLength: 64
        capturedAt:
          type: "string"
          format: "date-time"
        durationMs:
          type: "integer"
          minimum: 1
          maximum: 30000
        byteLength:
          type: "integer"
          minimum: 1
          maximum: 20000000
        truncated:
          type: "boolean"
    Clip:
      type: "object"
      additionalProperties: false
      required: ["clipId","sessionId","incidentId","capturedAt","expiresAt","durationMs","byteLength","truncated","state","unavailableReason"]
      properties:
        clipId:
          type: "string"
          format: "uuid"
        sessionId:
          type: "string"
          format: "uuid"
        incidentId:
          type: "string"
          format: "uuid"
        capturedAt:
          type: "string"
          format: "date-time"
        expiresAt:
          type: "string"
          format: "date-time"
        durationMs:
          type: "integer"
          minimum: 1
          maximum: 30000
        byteLength:
          type: "integer"
          minimum: 1
          maximum: 20000000
        truncated:
          type: "boolean"
        state:
          type: "string"
          enum: ["pending","available","unavailable"]
        unavailableReason:
          anyOf: [{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]},{"type":"null"}]
        behaviors:
          type: "array"
          maxItems: 30
          items: {"$ref":"#/components/schemas/Behavior"}
        sessionStartedAt:
          type: "string"
          format: "date-time"
        incidentStartedAt:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
        incidentEndedAt:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
    ClipEvidence:
      allOf:
        - {"$ref":"#/components/schemas/Clip"}
        - {"required":["behaviors","sessionStartedAt","incidentStartedAt","incidentEndedAt"]}
    ClipPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor","hasClipHistory"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/ClipEvidence"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]},"hasClipHistory":{"type":"boolean"}}
    ContactInput:
      type: "object"
      additionalProperties: false
      required: ["name","email"]
      properties: {"name":{"type":"string","minLength":1,"maxLength":100},"email":{"type":"string","format":"email","minLength":3,"maxLength":254}}
    Contact:
      type: "object"
      additionalProperties: false
      required: ["contactId","name","email","destinationVersion","channels"]
      properties:
        contactId:
          type: "string"
          format: "uuid"
        name:
          type: "string"
          minLength: 1
          maxLength: 100
        email:
          type: "string"
          format: "email"
        destinationVersion:
          type: "string"
          minLength: 1
          maxLength: 64
        channels:
          type: "array"
          items: {"$ref":"#/components/schemas/ChannelEligibility"}
          maxItems: 1
    Channel:
      type: "string"
      enum: ["email"]
    ChannelEligibility:
      type: "object"
      additionalProperties: false
      required: ["channel","status"]
      properties: {"channel":{"$ref":"#/components/schemas/Channel"},"status":{"type":"string","enum":["eligible","notQualified","unavailable"]}}
    OrderContacts:
      type: "object"
      additionalProperties: false
      required: ["contactIds"]
      properties: {"contactIds":{"type":"array","items":{"type":"string","format":"uuid"},"maxItems":2}}
    EmergencySettings:
      type: "object"
      additionalProperties: false
      required: ["contacts","messageTemplate","availableChannels","sharePreciseLocation"]
      properties:
        contacts:
          type: "array"
          items: {"$ref":"#/components/schemas/Contact"}
          maxItems: 2
        messageTemplate:
          type: "string"
          minLength: 1
          maxLength: 350
        availableChannels:
          type: "array"
          items: {"$ref":"#/components/schemas/ChannelEligibility"}
          maxItems: 2
        sharePreciseLocation:
          type: "boolean"
    LocationConsent:
      type: "object"
      additionalProperties: false
      required: ["sharePreciseLocation"]
      properties: {"sharePreciseLocation":{"type":"boolean"}}
    Coordinates:
      type: "object"
      additionalProperties: false
      required: ["capturedAt","latitude","longitude"]
      properties: {"capturedAt":{"type":"string","format":"date-time"},"latitude":{"type":"number","minimum":-90,"maximum":90},"longitude":{"type":"number","minimum":-180,"maximum":180}}
    EmergencyTarget:
      type: "object"
      additionalProperties: false
      required: ["sequenceId","contactId","destinationVersion","channel","countdownStartedAt","monitoringTabId"]
      properties:
        sequenceId:
          type: "string"
          format: "uuid"
        contactId:
          type: "string"
          format: "uuid"
        destinationVersion:
          type: "string"
          minLength: 1
          maxLength: 64
        channel: {"$ref":"#/components/schemas/Channel"}
        countdownStartedAt:
          type: "string"
          format: "date-time"
        monitoringTabId:
          type: "string"
          format: "uuid"
    ConfirmationNonce:
      type: "object"
      additionalProperties: false
      required: ["challenge","expiresAt"]
      properties: {"challenge":{"type":"string","minLength":1,"maxLength":128},"expiresAt":{"type":"string","format":"date-time"},"locationPermitted":{"type":"boolean","description":"Current separate sharing decision for the Resend simulator. Checked again at dispatch."}}
    EmergencyConfirmation:
      type: "object"
      additionalProperties: false
      required: ["challenge","target","usableCamera","supervisorAuthorized","qualifyingDrowsiness","uncanceled","observedAt","location"]
      properties:
        challenge:
          type: "string"
          minLength: 1
          maxLength: 128
        target: {"$ref":"#/components/schemas/EmergencyTarget"}
        usableCamera:
          const: true
        supervisorAuthorized:
          const: true
        qualifyingDrowsiness:
          const: true
        uncanceled:
          const: true
        observedAt:
          type: "string"
          format: "date-time"
        location:
          anyOf: [{"$ref":"#/components/schemas/Coordinates"},{"type":"null"}]
          description: "Supply only with current separate consent and a usable location. Otherwise use null."
    DeliveryState:
      type: "string"
      enum: ["pending","accepted","delivered","failed","unconfirmed"]
    EmergencyAttempt:
      type: "object"
      additionalProperties: false
      required: ["attemptId","channel","state","contactOrder","updatedAt"]
      properties:
        attemptId:
          type: "string"
          format: "uuid"
        channel: {"$ref":"#/components/schemas/Channel"}
        state: {"$ref":"#/components/schemas/DeliveryState"}
        contactOrder:
          type: "integer"
          minimum: 1
          maximum: 2
        updatedAt:
          type: "string"
          format: "date-time"
        updates:
          type: "array"
          items:
            type: "object"
            additionalProperties: false
            required: ["state","updatedAt"]
            properties:
              state: {"type":"string","enum":["accepted","delivered","failed"]}
              updatedAt: {"type":"string","format":"date-time"}
    EmergencySequence:
      type: "object"
      additionalProperties: false
      required: ["sequenceId","countdownStartedAt","deadline","state","attempts"]
      properties:
        emailLocationEnabled:
          type: "boolean"
          description: "Optional simulator capability on sequence creation. The browser still requires current location sharing and an existing geolocation grant."
        sequenceId:
          type: "string"
          format: "uuid"
        countdownStartedAt:
          type: "string"
          format: "date-time"
        deadline:
          type: "string"
          format: "date-time"
        checkedAt:
          type: "string"
          format: "date-time"
        nextTarget:
          anyOf:
            - type: "object"
              additionalProperties: false
              required: ["contactId","destinationVersion","contactOrder","channel"]
              properties:
                contactId: {"type":"string","format":"uuid"}
                destinationVersion: {"type":"string","format":"uuid"}
                contactOrder: {"type":"integer","enum":[1,2]}
                channel: {"$ref":"#/components/schemas/Channel"}
            - type: "null"
        state:
          type: "string"
          enum: ["active","canceled","closed"]
        attempts:
          type: "array"
          items: {"$ref":"#/components/schemas/EmergencyAttempt"}
          maxItems: 4
    EmergencyMarker:
      type: "object"
      additionalProperties: false
      required: ["sequenceId","elapsedMs","state"]
      properties: {"sequenceId":{"type":"string","format":"uuid"},"elapsedMs":{"type":"integer","minimum":0},"state":{"type":"string","enum":["active","canceled","closed"]}}
    WorkspaceLinkContext:
      type: "object"
      additionalProperties: false
      required: ["destination","accountId","acceptedVersion","expiresInMs"]
      properties:
        destination: {"const":"dashboard"}
        accountId: {"type":"string","format":"uuid"}
        acceptedVersion: {"type":"string","minLength":1,"maxLength":64}
        expiresInMs: {"type":"integer","minimum":0,"description":"Remaining link eligibility at the server check. Conceal the active link at this deadline, accounting for request time."}
    ProviderIdentityEnvelope:
      type: "object"
      required: ["object","instance_id","type","data"]
      properties:
        object: {"const":"event"}
        instance_id: {"type":"string","minLength":1}
        type: {"type":"string","minLength":1,"maxLength":160}
        timestamp: {"type":"integer","minimum":1}
        data: {"type":"object","properties":{"id":{"type":"string"},"updated_at":{"type":"integer","minimum":1},"banned":{"type":"boolean"},"locked":{"type":"boolean"}}}
    ResendEnvelope:
      type: "object"
      required: ["type","created_at","data"]
      properties: {"type":{"type":"string","minLength":1,"maxLength":160},"created_at":{"type":"string","format":"date-time"},"data":{"type":"object","properties":{"email_id":{"type":"string","format":"uuid"},"tags":{"type":"object","properties":{"rafiq_attempt":{"type":"string","format":"uuid"}},"additionalProperties":{"type":"string"}}}}}
    SyncItem:
      oneOf: [{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"observationInterval"},"payload":{"$ref":"#/components/schemas/ObservationInterval"}}},{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"measurements"},"payload":{"$ref":"#/components/schemas/MeasurementSeries"}}},{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"detection"},"payload":{"$ref":"#/components/schemas/Detection"}}},{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"incident"},"payload":{"$ref":"#/components/schemas/Incident"}}},{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"warning"},"payload":{"$ref":"#/components/schemas/Warning"}}},{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"warningAcknowledgment"},"payload":{"$ref":"#/components/schemas/WarningAcknowledgment"}}},{"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"emergencyMarker"},"payload":{"$ref":"#/components/schemas/EmergencyLocalMarker"}}}]
    EmergencyLocalMarker:
      type: "object"
      additionalProperties: false
      required: ["sequenceId","elapsedMs","state"]
      properties: {"sequenceId":{"type":"string","format":"uuid"},"elapsedMs":{"type":"integer","minimum":0},"state":{"type":"string","enum":["countdown","canceled","recovered","cameraPaused","sessionEnded"]}}
    KeyUnwrapRequest:
      type: "object"
      additionalProperties: false
      required: ["keyVersion","wrappedKey"]
      properties: {"keyVersion":{"type":"string","minLength":1,"maxLength":64},"wrappedKey":{"type":"string","minLength":1,"maxLength":2048}}
    EmergencyInvalidation:
      type: "object"
      additionalProperties: false
      required: ["reason","monitoringTabId"]
      properties: {"reason":{"type":"string","enum":["canceled","recovered","paused","observationLost","ended","revoked","disconnected"]},"monitoringTabId":{"type":"string","format":"uuid"}}
    Dashboard:
      type: "object"
      additionalProperties: false
      required: ["latestReady","newestPending","state"]
      properties: {"latestReady":{"anyOf":[{"$ref":"#/components/schemas/Session"},{"type":"null"}]},"newestPending":{"anyOf":[{"$ref":"#/components/schemas/Session"},{"type":"null"}]},"state":{"type":"string","enum":["ready","empty","pending","unavailable"]}}
    DateFilter:
      oneOf: [{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last7Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last30Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"allHistory"}}},{"type":"object","additionalProperties":false,"required":["kind","from","through"],"properties":{"kind":{"const":"custom"},"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"}}}]
    AnalysisScope:
      type: "object"
      additionalProperties: false
      required: ["range","timeZone","behaviors"]
      properties:
        range: {"$ref":"#/components/schemas/DateFilter"}
        timeZone:
          type: "string"
          minLength: 1
          maxLength: 80
        behaviors:
          type: "array"
          items: {"$ref":"#/components/schemas/Behavior"}
          maxItems: 30
        sessionIds:
          type: "array"
          items:
            type: "string"
            format: "uuid"
          maxItems: 4
          minItems: 2
    Job:
      type: "object"
      additionalProperties: false
      required: ["jobId","state","reasonCode","updatedAt"]
      properties:
        jobId:
          type: "string"
          minLength: 1
          maxLength: 128
        state:
          type: "string"
          enum: ["queued","processing","ready","revisionRequired","blocked","failed","withdrawn","expired"]
        reasonCode:
          anyOf: [{"type":"string","minLength":1,"maxLength":64},{"type":"null"}]
        updatedAt:
          type: "string"
          format: "date-time"
    JobAccepted:
      type: "object"
      additionalProperties: false
      required: ["job","statusPath"]
      properties: {"job":{"$ref":"#/components/schemas/Job"},"statusPath":{"type":"string","pattern":"^/"}}
    Provenance:
      type: "object"
      additionalProperties: false
      required: ["inputRevision","methodVersion","analysisVersion","observationUnit","seed"]
      properties:
        inputRevision:
          type: "string"
          minLength: 1
          maxLength: 64
        methodVersion:
          type: "string"
          minLength: 1
          maxLength: 64
        analysisVersion:
          type: "string"
          minLength: 1
          maxLength: 64
        observationUnit:
          type: "string"
          minLength: 1
          maxLength: 80
        seed:
          anyOf: [{"type":"integer","minimum":0},{"type":"null"}]
    UnavailableMetric:
      type: "object"
      additionalProperties: false
      required: ["status","value","unit","denominator","sampleSize","reason"]
      properties:
        status:
          type: "string"
          enum: ["unavailable","suppressed","incomplete"]
        value: {"type":"null"}
        unit:
          type: "string"
          minLength: 1
          maxLength: 50
        denominator:
          type: "null"
        sampleSize:
          type: "null"
        reason:
          type: "string"
          enum: ["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]
    AvailableMetric:
      type: "object"
      additionalProperties: false
      required: ["status","value","unit","denominator","sampleSize","reason"]
      properties:
        status:
          const: "available"
        value: {"type":"number"}
        unit:
          type: "string"
          minLength: 1
          maxLength: 50
        denominator:
          anyOf: [{"type":"number","minimum":0},{"type":"null"}]
        sampleSize:
          type: "integer"
          minimum: 0
        reason:
          type: "null"
    Metric:
      oneOf: [{"$ref":"#/components/schemas/AvailableMetric"},{"$ref":"#/components/schemas/UnavailableMetric"}]
    Coverage:
      type: "object"
      additionalProperties: false
      required: ["overall","belowTarget","byBehavior"]
      properties: {"overall":{"$ref":"#/components/schemas/Metric"},"belowTarget":{"anyOf":[{"type":"boolean"},{"type":"null"}]},"byBehavior":{"type":"array","items":{"$ref":"#/components/schemas/BehaviorCoverage"}}}
    BehaviorCoverage:
      type: "object"
      additionalProperties: false
      required: ["behavior","coverage"]
      properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"coverage":{"$ref":"#/components/schemas/Metric"}}
    Kpis:
      type: "object"
      additionalProperties: false
      required: ["completedSessions","monitoredMs","incidents","incidentsPerHour","behaviorDurationMs","behaviorTimeShare","coverage","warnings","warningsPerHour"]
      properties:
        completedSessions:
          type: "integer"
          minimum: 0
        monitoredMs:
          type: "integer"
          minimum: 0
        incidents: {"$ref":"#/components/schemas/Metric"}
        incidentsPerHour: {"$ref":"#/components/schemas/Metric"}
        behaviorDurationMs: {"$ref":"#/components/schemas/Metric"}
        behaviorTimeShare: {"$ref":"#/components/schemas/Metric"}
        coverage: {"$ref":"#/components/schemas/Coverage"}
        warnings: {"$ref":"#/components/schemas/Metric"}
        warningsPerHour: {"$ref":"#/components/schemas/Metric"}
    Breakdown:
      type: "object"
      additionalProperties: false
      required: ["behavior","detections","durationMs","sessionShare"]
      properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"detections":{"$ref":"#/components/schemas/Metric"},"durationMs":{"$ref":"#/components/schemas/Metric"},"sessionShare":{"$ref":"#/components/schemas/Metric"}}
    Overlap:
      type: "object"
      additionalProperties: false
      required: ["left","right","incidentCount","jointlyObservableSessions"]
      properties: {"left":{"$ref":"#/components/schemas/Behavior"},"right":{"$ref":"#/components/schemas/Behavior"},"incidentCount":{"$ref":"#/components/schemas/Metric"},"jointlyObservableSessions":{"type":"integer","minimum":0}}
    DurationSample:
      type: "object"
      additionalProperties: false
      required: ["behavior","durationMs"]
      properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"durationMs":{"type":"integer","minimum":0}}
    DurationBin:
      type: "object"
      additionalProperties: false
      required: ["behavior","fromMs","beforeMs","count"]
      properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"fromMs":{"type":"integer","minimum":0},"beforeMs":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]},"count":{"type":"integer","minimum":0}}
    Distribution:
      oneOf: [{"type":"object","additionalProperties":false,"required":["kind","sampleSize","samples"],"properties":{"kind":{"const":"individual"},"sampleSize":{"type":"integer","minimum":0,"maximum":30},"samples":{"type":"array","items":{"$ref":"#/components/schemas/DurationSample"},"maxItems":30}}},{"type":"object","additionalProperties":false,"required":["kind","sampleSize","bins"],"properties":{"kind":{"const":"binned"},"sampleSize":{"type":"integer","minimum":31},"bins":{"type":"array","items":{"$ref":"#/components/schemas/DurationBin"}}}}]
    TrendPoint:
      type: "object"
      additionalProperties: false
      required: ["from","through","incidentsPerHour","warningsPerHour","behaviorTimeShare","monitoredMs","coverage"]
      properties:
        from:
          type: "string"
          format: "date"
        through:
          type: "string"
          format: "date"
        incidentsPerHour: {"$ref":"#/components/schemas/Metric"}
        warningsPerHour: {"$ref":"#/components/schemas/Metric"}
        behaviorTimeShare: {"$ref":"#/components/schemas/Metric"}
        monitoredMs:
          type: "integer"
          minimum: 0
        coverage: {"$ref":"#/components/schemas/Metric"}
    ExposureBand:
      type: "object"
      additionalProperties: false
      required: ["fromMs","beforeMs","monitoredMs","contributors","coverage","incidentsPerHour"]
      properties:
        fromMs:
          type: "integer"
          minimum: 0
        beforeMs:
          anyOf: [{"type":"integer","minimum":0},{"type":"null"}]
        monitoredMs:
          type: "integer"
          minimum: 0
        contributors:
          type: "integer"
          minimum: 0
        coverage: {"$ref":"#/components/schemas/Metric"}
        incidentsPerHour: {"$ref":"#/components/schemas/Metric"}
    Finding:
      type: "object"
      additionalProperties: false
      required: ["metric","current","prior","absoluteChange","relativeChange","withheldReason"]
      properties:
        metric:
          type: "string"
          enum: ["incidentsPerHour","warningsPerHour","behaviorTimeShare"]
        current: {"$ref":"#/components/schemas/Metric"}
        prior: {"$ref":"#/components/schemas/Metric"}
        absoluteChange:
          anyOf: [{"type":"number"},{"type":"null"}]
        relativeChange:
          anyOf: [{"type":"number"},{"type":"null"}]
        withheldReason:
          anyOf: [{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]},{"type":"null"}]
    ComparedSession:
      type: "object"
      additionalProperties: false
      required: ["sessionId","versions","kpis","breakdown"]
      properties: {"sessionId":{"type":"string","format":"uuid"},"versions":{"$ref":"#/components/schemas/Versions"},"kpis":{"$ref":"#/components/schemas/Kpis"},"breakdown":{"type":"array","items":{"$ref":"#/components/schemas/Breakdown"}}}
    SessionAnalysis:
      type: "object"
      additionalProperties: false
      required: ["sessionId","versions","provenance","behaviors","kpis","breakdown","distribution","descriptive"]
      properties:
        sessionId:
          type: "string"
          format: "uuid"
        versions: {"$ref":"#/components/schemas/Versions"}
        provenance: {"$ref":"#/components/schemas/Provenance"}
        behaviors:
          type: "array"
          items: {"$ref":"#/components/schemas/Behavior"}
        kpis: {"$ref":"#/components/schemas/Kpis"}
        breakdown:
          type: "array"
          items: {"$ref":"#/components/schemas/Breakdown"}
        distribution: {"$ref":"#/components/schemas/Distribution"}
        descriptive:
          type: "array"
          items:
            type: "object"
            additionalProperties: false
            required: ["statistic","behavior","metric"]
            properties: {"statistic":{"type":"string","enum":["mean","median","min","max","standardDeviation"]},"behavior":{"anyOf":[{"$ref":"#/components/schemas/Behavior"},{"type":"null"}]},"metric":{"$ref":"#/components/schemas/Metric"}}
    Overview:
      type: "object"
      additionalProperties: false
      required: ["scope","periodFrom","periodThrough","provenance","sessionVersions","kpis","pendingCount","unavailableCount","breakdown","overlap","trend","selected","bands","findings","recurringBehaviors"]
      properties:
        scope: {"$ref":"#/components/schemas/AnalysisScope"}
        periodFrom:
          anyOf: [{"type":"string","format":"date"},{"type":"null"}]
        periodThrough:
          anyOf: [{"type":"string","format":"date"},{"type":"null"}]
        provenance: {"$ref":"#/components/schemas/Provenance"}
        sessionVersions:
          type: "array"
          items: {"$ref":"#/components/schemas/Versions"}
        kpis: {"$ref":"#/components/schemas/Kpis"}
        pendingCount:
          type: "integer"
          minimum: 0
        unavailableCount:
          type: "integer"
          minimum: 0
        breakdown:
          type: "array"
          items: {"$ref":"#/components/schemas/Breakdown"}
        overlap:
          type: "array"
          items: {"$ref":"#/components/schemas/Overlap"}
        trend:
          type: "array"
          items: {"$ref":"#/components/schemas/TrendPoint"}
        selected:
          type: "array"
          items: {"$ref":"#/components/schemas/ComparedSession"}
          maxItems: 4
        bands:
          type: "array"
          items: {"$ref":"#/components/schemas/ExposureBand"}
          maxItems: 5
        findings:
          type: "array"
          items: {"$ref":"#/components/schemas/Finding"}
        recurringBehaviors:
          type: "array"
          items:
            type: "object"
            additionalProperties: false
            required: ["behavior","measure","metric"]
            properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"measure":{"type":"string","enum":["count","duration","sessionShare"]},"metric":{"$ref":"#/components/schemas/Metric"}}
    OverviewStatus:
      oneOf: [{"type":"object","additionalProperties":false,"required":["state","result"],"properties":{"state":{"const":"ready"},"result":{"$ref":"#/components/schemas/Overview"}}},{"type":"object","additionalProperties":false,"required":["state","reason","pendingCount","unavailableCount"],"properties":{"state":{"type":"string","enum":["empty","unavailable"]},"reason":{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]},"pendingCount":{"type":"integer","minimum":0},"unavailableCount":{"type":"integer","minimum":0}}}]
    FixtureAnalyticsStatus:
      oneOf: [{"type":"object","additionalProperties":false,"required":["state","reason","result"],"properties":{"state":{"enum":["pending","ready","unavailable"]},"reason":{"type":["string","null"]},"result":{"anyOf":[{"$ref":"#/components/schemas/FixtureAnalyticsResult"},{"type":"null"}]}}},{"type":"object","additionalProperties":false,"required":["state","reason","result","job","statusPath"],"properties":{"state":{"enum":["pending","ready","unavailable"]},"reason":{"type":["string","null"]},"result":{"anyOf":[{"$ref":"#/components/schemas/FixtureAnalyticsResult"},{"type":"null"}]},"job":{"type":"object","additionalProperties":false,"required":["jobId","state","reasonCode","updatedAt"],"properties":{"jobId":{"type":"string","format":"uuid"},"state":{"enum":["queued","processing","ready","failed"]},"reasonCode":{"type":["string","null"]},"updatedAt":{"type":"string","format":"date-time"}}},"statusPath":{"type":"string"},"previousResult":{"$ref":"#/components/schemas/FixtureAnalyticsResult"}}}]
    FixtureAnalyticsResult: {"type":"object","additionalProperties":false,"required":["sessionId","versions","behaviors","metrics","limitations","provenance"],"properties":{"sessionId":{"type":"string","format":"uuid"},"versions":{"type":"object","additionalProperties":false,"required":["catalog","model","policy"],"properties":{"catalog":{"type":"string"},"model":{"type":"string"},"policy":{"type":"string"}}},"behaviors":{"type":"array","items":{"type":"string"}},"metrics":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["code","unit","denominator","value"],"properties":{"code":{"type":"string"},"unit":{"type":"string"},"denominator":{"type":["number","null"],"exclusiveMinimum":0},"value":{"type":"number","minimum":0}}}},"limitations":{"type":"array","items":{"type":"string"}},"behaviorAnalysis":{"anyOf":[{"$ref":"#/components/schemas/FixtureBehaviorAnalysis"},{"type":"null"}]},"provenance":{"type":"object","additionalProperties":false,"required":["inputRevision","methodVersion","analysisVersion","observationUnit","seed","validation"],"properties":{"inputRevision":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"},"methodVersion":{"const":"session-summary-v1"},"analysisVersion":{"const":"session-summary-result-v1"},"observationUnit":{"const":"session"},"seed":{"type":"null"},"validation":{"type":"object","additionalProperties":false,"required":["independentRerun","matchingCounts","maxAbsoluteError","reviewer","reviewedAt","publicationRevision"],"properties":{"independentRerun":{"const":true},"matchingCounts":{"const":true},"maxAbsoluteError":{"type":"number","minimum":0,"maximum":1e-06},"reviewer":{"type":"string"},"reviewedAt":{"type":"string","format":"date-time"},"publicationRevision":{"type":"string","format":"uuid"}}}}}}}
    FixtureBehaviorAnalysis:
      type: "object"
      additionalProperties: false
      required: ["breakdown","distribution"]
      properties:
        confidenceDistributions:
          description: "Present when behaviorAnalysisVersion is 2. One row per category in the order normal, drowsiness, distraction, phoneUse, eating, drinking. Null on results published before confidence distributions existed."
          type: ["array","null"]
          maxItems: 6
          items: {"$ref":"#/components/schemas/FixtureConfidenceDistribution"}
        breakdown:
          type: "array"
          maxItems: 5
          items:
            type: "object"
            additionalProperties: false
            required: ["behavior","count","durationMs"]
            properties:
              behavior: {"$ref":"#/components/schemas/Behavior"}
              count: {"type":["integer","null"],"minimum":0,"maximum":1024}
              durationMs: {"type":["integer","null"],"minimum":0}
        distribution:
          oneOf:
            - type: "object"
              additionalProperties: false
              required: ["kind","sampleSize","samples"]
              properties:
                kind: {"const":"individual"}
                sampleSize: {"type":"integer","minimum":0,"maximum":30}
                samples:
                  type: "array"
                  maxItems: 30
                  items:
                    type: "object"
                    additionalProperties: false
                    required: ["behavior","durationMs"]
                    properties:
                      behavior: {"$ref":"#/components/schemas/Behavior"}
                      durationMs: {"type":"integer","minimum":1}
            - type: "object"
              additionalProperties: false
              required: ["kind","sampleSize","bins"]
              properties:
                kind: {"const":"binned"}
                sampleSize: {"type":"integer","minimum":31,"maximum":1024}
                bins:
                  description: "Per eligible behavior, in [0, 2), [2, 5), [5, 10), [10, 30) and [30, ∞) seconds."
                  type: "array"
                  maxItems: 5
                  items:
                    type: "object"
                    additionalProperties: false
                    required: ["behavior","counts"]
                    properties:
                      behavior: {"$ref":"#/components/schemas/Behavior"}
                      counts: {"type":"array","minItems":5,"maxItems":5,"items":{"type":"integer","minimum":0,"maximum":1024}}
    FixtureConfidenceDistribution:
      description: "R per-category confidence summary. Quantiles use R type 7. Bins are [0, 0.2), [0.2, 0.4), [0.4, 0.6), [0.6, 0.8) and [0.8, 1.0], so bins sum to count. Unavailable means the category was never observable. An available zero has count 0, null statistics and zero bins."
      type: "object"
      additionalProperties: false
      required: ["behavior","status","count","min","q1","median","mean","q3","max","bins"]
      properties:
        behavior: {"enum":["normal","drowsiness","distraction","phoneUse","eating","drinking"]}
        status: {"enum":["available","unavailable"]}
        count: {"type":["integer","null"],"minimum":0}
        min: {"type":["number","null"],"minimum":0,"maximum":1}
        q1: {"type":["number","null"],"minimum":0,"maximum":1}
        median: {"type":["number","null"],"minimum":0,"maximum":1}
        mean: {"type":["number","null"],"minimum":0,"maximum":1}
        q3: {"type":["number","null"],"minimum":0,"maximum":1}
        max: {"type":["number","null"],"minimum":0,"maximum":1}
        bins: {"type":["array","null"],"minItems":5,"maxItems":5,"items":{"type":"integer","minimum":0}}
    FixtureTimeOfDayBucket:
      description: "personal-overview-v3 local clock bucket. Exposure excludes deliberate pauses and is split across bucket and midnight boundaries. Incidents count once in the bucket where they start, only when a selected behavior was observable in the session. incidentRate is null when no usable observation of a selected behavior fell in the bucket."
      type: "object"
      additionalProperties: false
      required: ["fromHour","throughHour","monitoredMs","usableMs","incidents","sessions","observableSessions","coverage","incidentRate"]
      properties:
        fromHour: {"enum":[0,6,12,18]}
        throughHour: {"enum":[6,12,18,24]}
        monitoredMs: {"type":"integer","minimum":0}
        usableMs: {"type":"integer","minimum":0}
        incidents: {"type":"integer","minimum":0}
        sessions: {"type":"integer","minimum":0}
        observableSessions: {"type":"integer","minimum":0}
        coverage: {"type":["number","null"],"minimum":0,"maximum":1}
        incidentRate: {"type":["number","null"],"minimum":0}
    AnalyticsStatus:
      oneOf: [{"type":"object","additionalProperties":false,"required":["state","result"],"properties":{"state":{"const":"ready"},"result":{"$ref":"#/components/schemas/SessionAnalysis"}}},{"type":"object","additionalProperties":false,"required":["state","reason"],"properties":{"state":{"const":"unavailable"},"reason":{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]}}}]
    OverviewRequest:
      type: "object"
      additionalProperties: false
      required: ["scope"]
      properties:
        retryFailed: {"type":"boolean","default":false,"description":"Explicit driver Retry requeues a failed calculation for the same eligible scope."}
        scope:
          type: "object"
          additionalProperties: false
          required: ["timeZone"]
          properties:
            range: {"$ref":"#/components/schemas/DateFilter","description":"Custom ranges are inclusive and can cover up to 3,660 days."}
            timeZone:
              type: "string"
              minLength: 1
              maxLength: 80
            behaviors:
              type: "array"
              items: {"enum":["drowsiness","distraction","phoneUse","eating","drinking"]}
              uniqueItems: true
              maxItems: 5
            sessionIds:
              type: "array"
              items:
                type: "string"
                format: "uuid"
              uniqueItems: true
              maxItems: 4
              not: {"minItems":1,"maxItems":1}
    FixtureOverviewStatus:
      type: "object"
      description: "D09 overview response. All dates are inclusive local calendar dates. Options include owned eligible records across available history so the draft can preview date changes. Options carry sessionId, startedAt, localDate, status, versions and inputRevision, which is null until ready. Invalid selections echo submitted IDs and withhold the requested figures. The fixture worker sends a versioned R request header followed by one bounded JSON record per eligible session, including contributors to the prior period."
      required: ["state","scope","periodFrom","periodThrough","today","grouping","options","counts","invalidSessionIds","sourceIds","sourceRevision"]
      additionalProperties: false
      properties:
        state: {"enum":["pending","ready","empty","unavailable","failed"]}
        scope: {"type":"object","description":"Resolved DateFilter, IANA timeZone, behavior codes and zero or two to four selected session IDs."}
        periodFrom: {"type":["string","null"],"format":"date"}
        periodThrough: {"type":["string","null"],"format":"date"}
        today: {"type":"string","format":"date"}
        grouping: {"enum":["day","week"]}
        counts:
          type: "object"
          required: ["ready","syncing","unavailable"]
          properties:
            ready: {"type":"integer","minimum":0}
            syncing: {"type":"integer","minimum":0}
            unavailable: {"type":"integer","minimum":0}
        options: {"type":"array","items":{"type":"object"}}
        invalidSessionIds: {"type":"array","items":{"type":"string","format":"uuid"}}
        sourceIds: {"type":"array","items":{"type":"string","format":"uuid"},"description":"Eligible contributors to the selected or prior window."}
        sourceRevision: {"type":"string","description":"Identity of the contributor inputs across both windows."}
        jobId: {"type":"string","format":"uuid","description":"Present while pending."}
        result:
          type: "object"
          description: "Present when ready. Each KPI block returns counts, monitored and usable milliseconds, ratio units for coverage and behavior share, and incident and warning rates per monitored hour. Null metrics are unavailable. Trend rows add inclusive from and through dates. Comparison rows contain sessionId and the same KPI and behavior definitions. Behavior rows include eligible and detected session counts, exposure, count, duration and session share."
          required: ["kpis","behaviors","trend","comparison","overlaps","bands","periodComparison","provenance"]
          properties:
            overlaps:
              type: "array"
              items:
                type: "object"
                required: ["left","right","jointSessions","incidents"]
                properties:
                  left: {"$ref":"#/components/schemas/Behavior"}
                  right: {"$ref":"#/components/schemas/Behavior"}
                  jointSessions: {"type":"integer","minimum":0}
                  incidents: {"type":["integer","null"],"minimum":0,"description":"Distinct incidents with positive overlap during joint observability. Null when jointSessions is zero."}
            bands:
              type: "array"
              minItems: 5
              maxItems: 5
              items:
                type: "object"
                required: ["fromMs","throughMs","monitoredMs","usableMs","sessions","observableSessions","incidents","coverage","incidentRate"]
                properties:
                  fromMs: {"type":"integer","minimum":0,"description":"Inclusive cumulative monitored time."}
                  throughMs: {"type":["integer","null"],"minimum":0,"description":"Exclusive upper edge. Null for 60 minutes and later."}
                  monitoredMs: {"type":"integer","minimum":0}
                  usableMs: {"type":"integer","minimum":0}
                  sessions: {"type":"integer","minimum":0,"description":"Sessions with positive exposure in this band."}
                  observableSessions: {"type":"integer","minimum":0,"description":"Sessions with usable observation for any selected behavior in this band."}
                  incidents: {"type":"integer","minimum":0}
                  coverage: {"type":["number","null"],"minimum":0,"maximum":1}
                  incidentRate: {"type":["number","null"],"minimum":0,"description":"Incidents per pooled monitored hour. Null when there is no usable observation for the selected behaviors in the band."}
            periodComparison:
              type: "object"
              description: "The prior period immediately precedes the selected period and contains the same number of calendar days. Exact session IDs stay fixed, so a concrete current selection yields an empty prior period. Only the same single supported catalog/model/policy tuple in both windows is comparable in this fixture. Both windows need an available measure, an eligible session, at least 900000 monitored ms and unrounded coverage of at least 0.9."
              required: ["prior","currentVersions","priorVersions","findings"]
              properties:
                prior:
                  type: ["object","null"]
                  required: ["from","through","kpis"]
                  properties:
                    from: {"type":"string","format":"date"}
                    through: {"type":"string","format":"date"}
                    kpis: {"type":"object","description":"The same KPI shape as the selected window. Eligible prior figures remain available even if the selected window is empty."}
                currentVersions: {"type":"array","items":{"$ref":"#/components/schemas/Versions"}}
                priorVersions: {"type":"array","items":{"$ref":"#/components/schemas/Versions"}}
                findings:
                  type: "array"
                  items:
                    type: "object"
                    required: ["metric","reason","absoluteChange","relativeChange"]
                    properties:
                      metric: {"enum":["incidentRate","warningRate","behaviorShare"]}
                      reason: {"enum":[null,"noPriorWindow","currentNoSessions","priorNoSessions","currentLowExposure","priorLowExposure","currentLowCoverage","priorLowCoverage","unavailableValue","versionsUnverified"]}
                      absoluteChange: {"type":["number","null"],"description":"Selected minus prior in metric units. Behavior share is a ratio. Null when withheld."}
                      relativeChange: {"type":["number","null"],"description":"Absolute change divided by prior. Null when withheld or prior is a measured zero."}
    SimulationThreshold:
      type: "object"
      additionalProperties: false
      required: ["behavior","score"]
      properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"score":{"type":"number","minimum":0,"maximum":1}}
    ReplaySource:
      type: "object"
      additionalProperties: false
      required: ["sessionId","startedAt","versions","seriesVersion","adjustableBehaviors","hasReferenceLabels"]
      properties:
        sessionId:
          type: "string"
          format: "uuid"
        startedAt:
          type: "string"
          format: "date-time"
        versions: {"$ref":"#/components/schemas/Versions"}
        seriesVersion:
          type: "string"
          minLength: 1
          maxLength: 64
        adjustableBehaviors:
          type: "array"
          items: {"$ref":"#/components/schemas/Behavior"}
          maxItems: 30
        hasReferenceLabels:
          type: "boolean"
        sourceRevision: {"$ref":"#/components/schemas/ReplaySourceRevision"}
        thresholds:
          type: "array"
          minItems: 1
          maxItems: 30
          items: {"$ref":"#/components/schemas/ReplayThresholdBounds"}
    ReplaySourceRevision:
      type: "string"
      pattern: "^sha256:[0-9a-f]{64}$"
    ReplayThresholdBounds:
      type: "object"
      additionalProperties: false
      required: ["behavior","min","max","step","precision","initial"]
      properties: {"behavior":{"$ref":"#/components/schemas/Behavior"},"min":{"type":"number","minimum":0,"maximum":1},"max":{"type":"number","minimum":0,"maximum":1},"step":{"type":"number","exclusiveMinimum":0,"maximum":1},"precision":{"type":"integer","minimum":0,"maximum":6},"initial":{"type":"number","minimum":0,"maximum":1}}
    ReplaySourceChoice:
      allOf: [{"$ref":"#/components/schemas/ReplaySource"},{"type":"object","required":["sourceRevision","thresholds"]}]
    ReplayThresholdDraft:
      type: "object"
      additionalProperties: false
      required: ["sourceRevision","thresholds"]
      properties: {"sourceRevision":{"$ref":"#/components/schemas/ReplaySourceRevision"},"thresholds":{"type":"array","items":{"$ref":"#/components/schemas/SimulationThreshold"},"maxItems":30,"minItems":1}}
    ReplaySourcePage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/ReplaySourceChoice"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    SimulationCreate:
      type: "object"
      additionalProperties: false
      required: ["sessionId","thresholds"]
      properties: {"sessionId":{"type":"string","format":"uuid"},"thresholds":{"type":"array","items":{"$ref":"#/components/schemas/SimulationThreshold"},"maxItems":30,"minItems":1}}
    SimulationMetric:
      type: "object"
      additionalProperties: false
      required: ["code","behavior","baseline","simulated"]
      properties:
        code:
          type: "string"
          enum: ["incidentCount","warningCount","incidentRate","precision","recall","falseAlarms","missedDetections","accuracy"]
        behavior:
          anyOf: [{"$ref":"#/components/schemas/Behavior"},{"type":"null"}]
        baseline: {"$ref":"#/components/schemas/Metric"}
        simulated: {"$ref":"#/components/schemas/Metric"}
    SimulationResult:
      type: "object"
      additionalProperties: false
      required: ["provenance","source","thresholds","comparison"]
      properties:
        provenance: {"$ref":"#/components/schemas/Provenance"}
        source: {"$ref":"#/components/schemas/ReplaySource"}
        thresholds:
          type: "array"
          items: {"$ref":"#/components/schemas/SimulationThreshold"}
        comparison:
          type: "array"
          items: {"$ref":"#/components/schemas/SimulationMetric"}
    SimulationRun:
      type: "object"
      additionalProperties: false
      required: ["job","result"]
      properties: {"job":{"$ref":"#/components/schemas/Job"},"result":{"anyOf":[{"$ref":"#/components/schemas/SimulationResult"},{"type":"null"}]}}
    SimulationPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/SimulationRun"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    StudyMethod:
      type: "string"
      enum: ["pairedPermutation","fishersExact"]
    StudyDataset:
      type: "object"
      additionalProperties: false
      required: ["datasetId","version","name","design","conditionIds","methods","conditions","synthetic","observationUnit","comparisonOrder"]
      properties:
        datasetId:
          type: "string"
          minLength: 1
          maxLength: 128
        version:
          type: "string"
          minLength: 1
          maxLength: 64
        name:
          type: "string"
          minLength: 1
          maxLength: 140
        design:
          type: "string"
          enum: ["paired","independent"]
        conditionIds:
          type: "array"
          items:
            type: "string"
            minLength: 1
            maxLength: 128
        methods:
          type: "array"
          items: {"$ref":"#/components/schemas/StudyMethod"}
        conditions:
          type: "array"
          items: {"$ref":"#/components/schemas/StudyCondition"}
        synthetic: {"type":"boolean"}
        observationUnit: {"enum":["completeParticipantPair","participantInOneArm"]}
        comparisonOrder: {"enum":["secondMinusFirst","asSubmitted"]}
    StudyCondition:
      type: "object"
      additionalProperties: false
      required: ["conditionId","label"]
      properties: {"conditionId":{"type":"string","minLength":1,"maxLength":128},"label":{"type":"string","minLength":1,"maxLength":140}}
    StudyDatasetPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/StudyDataset"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    StudyCreate:
      type: "object"
      additionalProperties: false
      required: ["datasetId","version","method","conditionIds"]
      properties:
        datasetId:
          type: "string"
          minLength: 1
          maxLength: 128
        version:
          type: "string"
          minLength: 1
          maxLength: 64
        method: {"$ref":"#/components/schemas/StudyMethod"}
        conditionIds:
          type: "array"
          items:
            type: "string"
            minLength: 1
            maxLength: 128
          maxItems: 2
          minItems: 2
          uniqueItems: true
    StudyGroup:
      type: "object"
      additionalProperties: false
      required: ["conditionId","measure","interval"]
      properties: {"conditionId":{"type":"string","minLength":1,"maxLength":128},"measure":{"$ref":"#/components/schemas/Metric"},"incidentParticipants":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]},"interval":{"anyOf":[{"$ref":"#/components/schemas/Interval"},{"type":"null"}]}}
    Interval:
      type: "object"
      additionalProperties: false
      required: ["lower","upper","level"]
      properties: {"lower":{"type":"number"},"upper":{"type":"number"},"level":{"const":0.95}}
    StudyInference:
      type: "object"
      additionalProperties: false
      required: ["estimate","interval","pValue","alpha","label","bootstrapDraws","bootstrapSeed"]
      properties:
        estimate: {"$ref":"#/components/schemas/Metric"}
        interval:
          anyOf: [{"$ref":"#/components/schemas/Interval"},{"type":"null"}]
        pValue:
          type: "number"
          minimum: 0
          maximum: 1
        alpha:
          const: 0.05
        label:
          const: "exploratory"
        bootstrapDraws:
          anyOf: [{"const":10000},{"type":"null"}]
        bootstrapSeed:
          anyOf: [{"const":20261120},{"type":"null"}]
    StudyFisherInference:
      type: "object"
      additionalProperties: false
      required: ["pValue","alpha","label"]
      properties: {"pValue":{"type":"number","minimum":0,"maximum":1},"alpha":{"const":0.05},"label":{"const":"exploratory"}}
    StudyResult:
      type: "object"
      additionalProperties: false
      required: ["provenance","input","groups","inference","inferenceWithheldReason","limitations","exportAvailable"]
      properties:
        provenance: {"$ref":"#/components/schemas/Provenance"}
        input: {"$ref":"#/components/schemas/StudyCreate"}
        groups:
          type: "array"
          items: {"$ref":"#/components/schemas/StudyGroup"}
          maxItems: 2
        inference:
          anyOf: [{"$ref":"#/components/schemas/StudyInference"},{"$ref":"#/components/schemas/StudyFisherInference"},{"type":"null"}]
        inferenceWithheldReason:
          anyOf: [{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]},{"type":"null"}]
        limitations:
          type: "array"
          items:
            type: "string"
            minLength: 1
            maxLength: 250
        exportAvailable:
          type: "boolean"
    StudyAcceptedInputs:
      type: "object"
      additionalProperties: false
      required: ["datasetId","version","method","conditionIds","datasetName","design","synthetic","conditions","observationUnit","comparisonOrder","methodVersion","analysisVersion"]
      properties:
        datasetId: {"type":"string"}
        version: {"type":"string"}
        method: {"$ref":"#/components/schemas/StudyMethod"}
        conditionIds: {"type":"array","minItems":2,"maxItems":2,"uniqueItems":true,"items":{"type":"string"}}
        datasetName: {"type":"string"}
        design: {"enum":["paired","independent"]}
        synthetic: {"type":"boolean"}
        conditions: {"type":"array","minItems":2,"maxItems":2,"items":{"$ref":"#/components/schemas/StudyCondition"}}
        observationUnit: {"enum":["completeParticipantPair","participantInOneArm"]}
        comparisonOrder: {"enum":["secondMinusFirst","asSubmitted"]}
        methodVersion: {"type":"string"}
        analysisVersion: {"type":"string"}
    StudyRun:
      type: "object"
      additionalProperties: false
      required: ["job","result","acceptedInputs","createdAt","retryable","statusPath"]
      properties:
        job: {"$ref":"#/components/schemas/Job"}
        result: {"anyOf":[{"$ref":"#/components/schemas/StudyResult"},{"type":"null"}]}
        acceptedInputs: {"$ref":"#/components/schemas/StudyAcceptedInputs"}
        createdAt: {"type":"string","format":"date-time"}
        retryable: {"type":"boolean"}
        statusPath: {"type":"string"}
    StudyPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/StudyRun"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    BenchmarkMetric:
      oneOf: [{"type":"object","additionalProperties":false,"required":["status","value","unit"],"properties":{"status":{"const":"available"},"value":{"type":"number","minimum":0},"unit":{"enum":["ratio","ms","perHour"]},"denominator":{"anyOf":[{"type":"number","minimum":0},{"type":"null"}]},"sampleSize":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]},"reason":{"type":"null"}}},{"type":"object","additionalProperties":false,"required":["status","reason"],"properties":{"status":{"enum":["unavailable","withheld"]},"reason":{"type":"string","minLength":1,"maxLength":250},"value":{"type":"null"},"unit":{"anyOf":[{"enum":["ratio","ms","perHour"]},{"type":"null"}]},"denominator":{"type":"null"},"sampleSize":{"type":"null"}}}]
    BenchmarkClass:
      type: "object"
      additionalProperties: false
      required: ["behavior","precision","recall","f1","accuracy","coverage","tp","fp","tn","fn","unusableFrameCount"]
      properties: {"behavior":{"enum":["drowsiness","distraction","phoneUse","eating","drinking"]},"precision":{"$ref":"#/components/schemas/BenchmarkMetric"},"recall":{"$ref":"#/components/schemas/BenchmarkMetric"},"f1":{"$ref":"#/components/schemas/BenchmarkMetric"},"accuracy":{"$ref":"#/components/schemas/BenchmarkMetric"},"coverage":{"$ref":"#/components/schemas/BenchmarkMetric"},"tp":{"anyOf":[{"type":"integer","minimum":0},{"enum":["withheld","missing"]}]},"fp":{"anyOf":[{"type":"integer","minimum":0},{"enum":["withheld","missing"]}]},"tn":{"anyOf":[{"type":"integer","minimum":0},{"enum":["withheld","missing"]}]},"fn":{"anyOf":[{"type":"integer","minimum":0},{"enum":["withheld","missing"]}]},"unusableFrameCount":{"anyOf":[{"type":"integer","minimum":0},{"enum":["withheld","missing"]}]}}
    BenchmarkResult:
      type: "object"
      additionalProperties: false
      required: ["releaseId","datasetVersion","annotationVersion","scoringVersion","method","versions","scope","sample","sampleUnit","classes","overallCoverage","monitoredHours","falseWarningsPerHour","warningDelayP95Ms","limitations","warningDelay"]
      properties: {"releaseId":{"type":"string","minLength":1,"maxLength":64},"datasetVersion":{"type":"string","minLength":1,"maxLength":64},"annotationVersion":{"type":"string","minLength":1,"maxLength":64},"scoringVersion":{"type":"string","minLength":1,"maxLength":64},"method":{"type":"string","minLength":1,"maxLength":64},"versions":{"type":"object","additionalProperties":false,"required":["catalog","model","runtime","policy"],"properties":{"catalog":{"type":"string","minLength":1,"maxLength":64},"model":{"type":"string","minLength":1,"maxLength":64},"runtime":{"type":"string","minLength":1,"maxLength":64},"policy":{"type":"string","minLength":1,"maxLength":64}}},"scope":{"type":"string","minLength":1,"maxLength":250},"sample":{"type":"integer","minimum":0},"sampleUnit":{"enum":["participants","episodes"]},"classes":{"type":"array","minItems":1,"maxItems":5,"items":{"$ref":"#/components/schemas/BenchmarkClass"}},"overallCoverage":{"$ref":"#/components/schemas/BenchmarkMetric"},"monitoredHours":{"type":"number","minimum":0},"falseWarningsPerHour":{"$ref":"#/components/schemas/BenchmarkMetric"},"warningDelayP95Ms":{"$ref":"#/components/schemas/BenchmarkMetric"},"limitations":{"type":"array","minItems":1,"items":{"type":"string","minLength":1,"maxLength":250}},"warningDelay":{"type":"array","maxItems":3,"items":{"type":"object","additionalProperties":false,"required":["statistic","metric"],"properties":{"statistic":{"enum":["p50","p95","maximum"]},"metric":{"$ref":"#/components/schemas/BenchmarkMetric"}}}}}
    BenchmarkStatus:
      oneOf: [{"type":"object","additionalProperties":false,"required":["state","result"],"properties":{"state":{"const":"approved"},"result":{"$ref":"#/components/schemas/BenchmarkResult"}}},{"type":"object","additionalProperties":false,"required":["state"],"properties":{"state":{"enum":["pending","withheld","missing"]}}}]
    Scope:
      type: "string"
      enum: ["driving:read","reports:author"]
    Grant:
      type: "object"
      additionalProperties: false
      required: ["grantId","clientId","clientName","scope","grantedAt"]
      properties: {"grantId":{"type":"string","format":"uuid"},"clientId":{"type":"string","format":"uri"},"clientName":{"type":"string","minLength":1,"maxLength":120},"scope":{"$ref":"#/components/schemas/Scope"},"grantedAt":{"type":"string","format":"date-time"}}
    McpConnection:
      type: "object"
      additionalProperties: false
      required: ["endpoint","grants","availableScopes"]
      properties: {"endpoint":{"type":"string","format":"uri"},"grants":{"type":"array","items":{"$ref":"#/components/schemas/Grant"}},"availableScopes":{"type":"array","items":{"$ref":"#/components/schemas/Scope"},"maxItems":2}}
    McpResourceMetadata:
      type: "object"
      required: ["resource","authorization_servers","scopes_supported"]
      properties:
        resource:
          type: "string"
          format: "uri"
        authorization_servers:
          type: "array"
          items:
            type: "string"
            format: "uri"
          minItems: 1
        scopes_supported:
          type: "array"
          items: {"$ref":"#/components/schemas/Scope"}
          maxItems: 2
        bearer_methods_supported:
          type: "array"
          items:
            const: "header"
    ReportSummary:
      type: "object"
      additionalProperties: false
      required: ["job","reportId","kind","createdAt","expiresAt"]
      properties:
        job: {"$ref":"#/components/schemas/Job","description":"Owner-visible job status. No draft text or tool credentials."}
        reportId:
          anyOf: [{"type":"string","format":"uuid"},{"type":"null"}]
        kind:
          type: "string"
          enum: ["session","personalTrend"]
        createdAt:
          type: "string"
          format: "date-time"
        expiresAt:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
    ReportPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/ReportSummary"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    ReportFinding:
      type: "object"
      additionalProperties: false
      required: ["claim","evidenceIds","figures"]
      properties:
        claim:
          type: "string"
          minLength: 1
          maxLength: 400
        evidenceIds:
          type: "array"
          items:
            type: "string"
            minLength: 1
            maxLength: 128
          maxItems: 20
          minItems: 1
        figures:
          type: "array"
          items: {"$ref":"#/components/schemas/EvidenceFigure"}
    EvidenceFigure:
      type: "object"
      additionalProperties: false
      required: ["label","metric","provenance"]
      properties: {"label":{"type":"string","minLength":1,"maxLength":120},"metric":{"$ref":"#/components/schemas/Metric"},"provenance":{"$ref":"#/components/schemas/Provenance"}}
    ReportSnapshot:
      type: "object"
      additionalProperties: false
      required: ["reportId","kind","createdAt","expiresAt","title","findings","limitations","sources","benchmark"]
      properties:
        reportId:
          type: "string"
          format: "uuid"
        kind:
          type: "string"
          enum: ["session","personalTrend"]
        createdAt:
          type: "string"
          format: "date-time"
        expiresAt:
          type: "string"
          format: "date-time"
        title:
          type: "string"
          minLength: 1
          maxLength: 160
        findings:
          type: "array"
          items: {"$ref":"#/components/schemas/ReportFinding"}
        limitations:
          type: "array"
          items:
            type: "string"
            minLength: 1
            maxLength: 250
        sources:
          type: "array"
          items: {"$ref":"#/components/schemas/ReportSource"}
        benchmark:
          anyOf: [{"$ref":"#/components/schemas/BenchmarkResult"},{"type":"null"}]
          description: "Approved aggregate required for general reports when applicable."
    ReportSource:
      type: "object"
      additionalProperties: false
      required: ["label","sessionId","inputRevision","methodVersion"]
      properties:
        label:
          type: "string"
          minLength: 1
          maxLength: 160
        sessionId:
          anyOf: [{"type":"string","format":"uuid"},{"type":"null"}]
        inputRevision:
          type: "string"
          minLength: 1
          maxLength: 64
        methodVersion:
          type: "string"
          minLength: 1
          maxLength: 64
    Format:
      type: "string"
      enum: ["pdf","docx"]
    ExportCreate:
      type: "object"
      additionalProperties: false
      required: ["format"]
      properties: {"format":{"$ref":"#/components/schemas/Format"}}
    DownloadGrant:
      type: "object"
      additionalProperties: false
      required: ["path","expiresAt"]
      properties: {"path":{"type":"string","pattern":"^/"},"expiresAt":{"type":"string","format":"date-time"}}
    ReportExport:
      type: "object"
      additionalProperties: false
      required: ["exportId","format","job","download"]
      properties:
        exportId:
          type: "string"
          format: "uuid"
        format: {"$ref":"#/components/schemas/Format"}
        job: {"$ref":"#/components/schemas/Job"}
        download:
          anyOf: [{"$ref":"#/components/schemas/DownloadGrant"},{"type":"null"}]
          description: "Current five-minute owner and session-bound download authorization, if live."
    ChatProvider:
      type: "string"
      enum: ["chatgpt"]
    ChatConnection:
      type: "object"
      additionalProperties: false
      required: ["provider","qualification","connection","consent","disclosureVersion","disclosure"]
      properties:
        provider: {"$ref":"#/components/schemas/ChatProvider"}
        qualification:
          type: "string"
          enum: ["qualified","notQualified"]
        connection:
          type: "string"
          enum: ["connected","disconnected","expired","unavailable"]
        consent:
          type: "string"
          enum: ["required","granted","revoked"]
        disclosureVersion:
          anyOf: [{"type":"string","minLength":1,"maxLength":64},{"type":"null"}]
        disclosure:
          anyOf: [{"type":"string","minLength":1,"maxLength":1000},{"type":"null"}]
    ChatConnections:
      type: "object"
      additionalProperties: false
      required: ["providers"]
      properties: {"providers":{"type":"array","items":{"$ref":"#/components/schemas/ChatConnection"},"maxItems":1}}
    LinkStart:
      type: "object"
      additionalProperties: false
      required: ["authorizationUrl","expiresAt"]
      properties: {"authorizationUrl":{"type":"string","format":"uri"},"expiresAt":{"type":"string","format":"date-time"}}
    ChatConsent:
      type: "object"
      additionalProperties: false
      required: ["decision","disclosureVersion"]
      properties: {"decision":{"type":"string","enum":["grant","revoke"]},"disclosureVersion":{"type":"string","minLength":1,"maxLength":64}}
    ChatSend:
      type: "object"
      additionalProperties: false
      required: ["conversationId","message"]
      properties: {"conversationId":{"type":"string","format":"uuid"},"message":{"type":"string","minLength":1,"maxLength":8000},"sessionIds":{"type":"array","items":{"type":"string","format":"uuid"},"maxItems":4}}
    ChatReply:
      type: "object"
      additionalProperties: false
      required: ["conversationId","reply","scope","generatedAt"]
      properties: {"conversationId":{"type":"string","format":"uuid"},"reply":{"type":"string","minLength":1,"maxLength":24000},"scope":{"type":"array","items":{"type":"string","format":"uuid"}},"generatedAt":{"type":"string","format":"date-time"}}
    AdminPermission:
      type: "string"
      enum: ["viewMetrics","accountSupport","suspension"]
    AdminEntry:
      type: "object"
      additionalProperties: false
      required: ["state","adminId","role","permissions"]
      properties:
        state:
          type: "string"
          enum: ["invitationRequired","enrollmentRequired","challengeRequired","active","accessRevoked"]
        adminId:
          anyOf: [{"type":"string","format":"uuid"},{"type":"null"}]
        role:
          anyOf: [{"type":"string","enum":["owner","staff"]},{"type":"null"}]
        permissions:
          type: "array"
          items: {"$ref":"#/components/schemas/AdminPermission"}
          maxItems: 3
    AdminInviteInput:
      type: "object"
      additionalProperties: false
      required: ["registeredEmail","permissions"]
      properties: {"registeredEmail":{"type":"string","format":"email"},"permissions":{"type":"array","items":{"$ref":"#/components/schemas/AdminPermission"},"maxItems":3,"uniqueItems":true}}
    AdminInvite:
      type: "object"
      additionalProperties: false
      required: ["inviteId","expiresAt","invitationPath"]
      properties: {"inviteId":{"type":"string","format":"uuid"},"expiresAt":{"type":"string","format":"date-time"},"invitationPath":{"type":"string","pattern":"^/"}}
    AdminInviteRedeem:
      type: "object"
      additionalProperties: false
      required: ["invitationToken"]
      properties: {"invitationToken":{"type":"string","minLength":1,"maxLength":512}}
    AdminSessionContext:
      type: "object"
      additionalProperties: false
      required: ["adminId","role","permissions","freshMfa"]
      properties:
        adminId:
          type: "string"
          format: "uuid"
        role:
          type: "string"
          enum: ["owner","staff"]
        permissions:
          type: "array"
          items: {"$ref":"#/components/schemas/AdminPermission"}
          maxItems: 3
        freshMfa:
          type: "boolean"
    AdminInviteCheck:
      type: "object"
      additionalProperties: false
      required: ["status"]
      properties:
        status:
          type: "string"
          enum: ["eligible","wrongAccount","expired","used","invalid"]
    Enrollment:
      type: "object"
      additionalProperties: false
      required: ["enrollmentId","setupUri","expiresAt"]
      properties: {"enrollmentId":{"type":"string","format":"uuid"},"setupUri":{"type":"string","format":"uri"},"expiresAt":{"type":"string","format":"date-time"}}
    TotpCode:
      type: "string"
      pattern: "^[0-9]{6}$"
    EnrollmentVerify:
      type: "object"
      additionalProperties: false
      required: ["enrollmentId","code"]
      properties: {"enrollmentId":{"type":"string","format":"uuid"},"code":{"$ref":"#/components/schemas/TotpCode"}}
    SecondFactor:
      type: "object"
      additionalProperties: false
      required: ["code"]
      properties: {"code":{"$ref":"#/components/schemas/TotpCode"}}
    RecoveryCodes:
      type: "object"
      additionalProperties: false
      required: ["codes"]
      properties: {"codes":{"type":"array","items":{"type":"string","minLength":1,"maxLength":80},"minItems":1}}
    RecoveryRedeem:
      type: "object"
      additionalProperties: false
      required: ["code"]
      properties: {"code":{"type":"string","minLength":1,"maxLength":80}}
    StaffPrincipal:
      type: "object"
      additionalProperties: false
      required: ["adminId","role","state","permissions"]
      properties:
        adminId:
          type: "string"
          format: "uuid"
        role:
          type: "string"
          enum: ["owner","staff"]
        state:
          type: "string"
          enum: ["active","enrollmentRequired","revoked"]
        permissions:
          type: "array"
          items: {"$ref":"#/components/schemas/AdminPermission"}
          maxItems: 3
        version:
          type: "integer"
          minimum: 1
    StaffPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/StaffPrincipal"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    StaffChange:
      type: "object"
      additionalProperties: false
      required: ["role","permissions","enabled"]
      properties: {"role":{"type":"string","enum":["owner","staff"]},"permissions":{"type":"array","items":{"$ref":"#/components/schemas/AdminPermission"},"maxItems":3,"uniqueItems":true},"enabled":{"type":"boolean"},"expectedVersion":{"type":"integer","minimum":1}}
    HealthSignal:
      type: "object"
      additionalProperties: false
      required: ["signal","status","windowStart","windowEnd","lastSampleAt","reading","asOf","series"]
      properties:
        signal:
          type: "string"
          enum: ["frontendAvailability","apiAvailability","apiLatencyP95","apiErrorRate","queueDepth","oldestPendingJob","uploadOutcomes","syncOutcomes","storageUsed","storageLimit","backupLag","purgeOverdue","reportQueueDepth","lastSuccessfulBackup","workerAvailability"]
        status:
          type: "string"
          enum: ["healthy","degraded","unavailable","unknown"]
        windowStart:
          type: "string"
          format: "date-time"
        windowEnd:
          type: "string"
          format: "date-time"
        lastSampleAt:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
        reading: {"$ref":"#/components/schemas/Metric"}
        asOf:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
        series:
          type: "array"
          items: {"$ref":"#/components/schemas/HealthPoint"}
    HealthPoint:
      type: "object"
      additionalProperties: false
      required: ["at","reading"]
      properties: {"at":{"type":"string","format":"date-time"},"reading":{"$ref":"#/components/schemas/Metric"}}
    HealthDelivery:
      oneOf: [{"type":"object","additionalProperties":false,"required":["channel","qualification","counts"],"properties":{"channel":{"$ref":"#/components/schemas/Channel"},"qualification":{"const":"notQualified"},"counts":{"type":"null"}}},{"type":"object","additionalProperties":false,"required":["channel","qualification","counts"],"properties":{"channel":{"$ref":"#/components/schemas/Channel"},"qualification":{"const":"qualified"},"counts":{"anyOf":[{"type":"object","additionalProperties":false,"required":["pending","accepted","delivered","failed","unconfirmed"],"properties":{"pending":{"type":"integer","minimum":0},"accepted":{"type":"integer","minimum":0},"delivered":{"type":"integer","minimum":0},"failed":{"type":"integer","minimum":0},"unconfirmed":{"type":"integer","minimum":0}}},{"type":"null"}]}}}]
    Health:
      type: "object"
      additionalProperties: false
      required: ["cutoff","signals","delivery"]
      properties: {"cutoff":{"type":"string","format":"date-time"},"signals":{"type":"array","items":{"$ref":"#/components/schemas/HealthSignal"}},"delivery":{"type":"array","items":{"$ref":"#/components/schemas/HealthDelivery"},"maxItems":2}}
    ReleaseGate:
      type: "object"
      additionalProperties: false
      required: ["gateId","status","lastVerifiedAt","evidenceReference"]
      properties:
        gateId:
          type: "string"
          minLength: 1
          maxLength: 128
        status:
          type: "string"
          enum: ["passed","failed","pending"]
        lastVerifiedAt:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
        evidenceReference:
          anyOf: [{"type":"string","minLength":1,"maxLength":300},{"type":"null"}]
    ReleaseReadiness:
      type: "object"
      additionalProperties: false
      required: ["gates"]
      properties: {"gates":{"type":"array","items":{"$ref":"#/components/schemas/ReleaseGate"}}}
    AdoptionRange:
      oneOf: [{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last7Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last30Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"allHistory"}}},{"type":"object","additionalProperties":false,"required":["kind","from","through"],"properties":{"kind":{"const":"custom"},"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"}}}]
    AdoptionRequest:
      type: "object"
      additionalProperties: false
      required: ["timeZone","range"]
      properties: {"timeZone":{"type":"string","minLength":1,"maxLength":80},"range":{"$ref":"#/components/schemas/AdoptionRange"}}
    AdoptionCards:
      type: "object"
      additionalProperties: false
      required: ["signups","verified","firstSession","activeDrivers","completedSessions"]
      properties:
        signups: {"$ref":"#/components/schemas/Metric"}
        verified: {"$ref":"#/components/schemas/Metric"}
        firstSession: {"$ref":"#/components/schemas/Metric"}
        activeDrivers: {"$ref":"#/components/schemas/Metric"}
        completedSessions: {"$ref":"#/components/schemas/Metric"}
    AdoptionFunnel:
      type: "object"
      additionalProperties: false
      required: ["verificationConversion","firstSessionConversion"]
      properties: {"verificationConversion":{"$ref":"#/components/schemas/Metric"},"firstSessionConversion":{"$ref":"#/components/schemas/Metric"}}
    AdoptionPoint:
      type: "object"
      additionalProperties: false
      required: ["from","through","activeDrivers","completedSessions"]
      properties: {"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"},"activeDrivers":{"$ref":"#/components/schemas/Metric"},"completedSessions":{"$ref":"#/components/schemas/Metric"}}
    Adoption:
      type: "object"
      additionalProperties: false
      required: ["timeZone","from","through","publicationRevision","coverageThrough","cohortComplete","cards","funnel","trend"]
      properties:
        timeZone:
          type: "string"
          minLength: 1
          maxLength: 80
        from:
          anyOf: [{"type":"string","format":"date"},{"type":"null"}]
        through:
          anyOf: [{"type":"string","format":"date"},{"type":"null"}]
        publicationRevision:
          anyOf: [{"type":"string","minLength":1,"maxLength":64},{"type":"null"}]
        coverageThrough:
          anyOf: [{"type":"string","format":"date-time"},{"type":"null"}]
        cohortComplete:
          type: "boolean"
        cards: {"$ref":"#/components/schemas/AdoptionCards"}
        funnel: {"$ref":"#/components/schemas/AdoptionFunnel"}
        trend:
          type: "array"
          items: {"$ref":"#/components/schemas/AdoptionPoint"}
    SupportLookup:
      oneOf: [{"type":"object","additionalProperties":false,"required":["accountId"],"properties":{"accountId":{"type":"string","format":"uuid"}}},{"type":"object","additionalProperties":false,"required":["registeredEmail"],"properties":{"registeredEmail":{"type":"string","format":"email"}}}]
    SupportAccount:
      type: "object"
      additionalProperties: false
      required: ["accountId","registeredEmail","verificationStatus","accountStatus","signedUpAt"]
      properties:
        accountId:
          type: "string"
          format: "uuid"
        registeredEmail:
          type: "string"
          format: "email"
        verificationStatus:
          type: "string"
          enum: ["verified","unverified"]
        accountStatus:
          type: "string"
          enum: ["active","restricted"]
        signedUpAt:
          type: "string"
          format: "date-time"
    SupportMessage:
      type: "object"
      additionalProperties: false
      required: ["kind"]
      properties: {"kind":{"type":"string","enum":["verification","recovery"]}}
    SupportMessageStatus:
      type: "object"
      additionalProperties: false
      required: ["state"]
      properties: {"state":{"const":"accepted"}}
    SupportLifecycle:
      type: "object"
      additionalProperties: false
      required: ["action","reasonCode"]
      properties: {"action":{"type":"string","enum":["suspend","reinstate"]},"reasonCode":{"type":"string","minLength":1,"maxLength":64}}
    AuditEvent:
      type: "object"
      additionalProperties: false
      required: ["actorId","action","outcome","at","requestId","targetReference","reasonCode"]
      properties:
        actorId:
          type: "string"
          format: "uuid"
        action:
          type: "string"
          minLength: 1
          maxLength: 80
        outcome:
          type: "string"
          enum: ["succeeded","failed","denied"]
        at:
          type: "string"
          format: "date-time"
        requestId:
          type: "string"
          minLength: 1
          maxLength: 128
        targetReference:
          anyOf: [{"type":"string","minLength":1,"maxLength":128},{"type":"null"}]
        reasonCode:
          anyOf: [{"type":"string","minLength":1,"maxLength":64},{"type":"null"}]
    AuditPage:
      type: "object"
      additionalProperties: false
      required: ["items","nextCursor"]
      properties: {"items":{"type":"array","items":{"$ref":"#/components/schemas/AuditEvent"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}
    AuditActorOption:
      type: "object"
      additionalProperties: false
      required: ["actorId","role","state"]
      properties:
        actorId:
          type: "string"
          format: "uuid"
        role:
          anyOf: [{"type":"string","enum":["owner","staff"]},{"type":"null"}]
        state:
          anyOf: [{"type":"string","enum":["active","enrollmentRequired","revoked"]},{"type":"null"}]
    AuditActionOption:
      type: "object"
      additionalProperties: false
      required: ["action","label"]
      properties:
        action:
          type: "string"
          minLength: 1
          maxLength: 80
        label:
          type: "string"
          minLength: 1
          maxLength: 120
    AuditOptions:
      type: "object"
      additionalProperties: false
      required: ["actors","actions"]
      properties:
        actors:
          type: "array"
          items: {"$ref":"#/components/schemas/AuditActorOption"}
        actions:
          type: "array"
          items: {"$ref":"#/components/schemas/AuditActionOption"}
    ChatLinkCompletion:
      type: "object"
      additionalProperties: false
      required: ["state","code"]
      properties: {"state":{"type":"string","minLength":1,"maxLength":128},"code":{"type":"string","minLength":1,"maxLength":1024}}
    McpRequest:
      type: "object"
      required: ["jsonrpc","method","params"]
      properties:
        jsonrpc:
          const: "2.0"
        id:
          oneOf: [{"type":"string","minLength":1,"maxLength":100},{"type":"integer"}]
        method:
          type: "string"
          minLength: 1
          maxLength: 150
        params:
          type: "object"
          required: ["_meta"]
          properties:
            name:
              type: "string"
              minLength: 1
              maxLength: 128
            arguments:
              type: "object"
            _meta:
              type: "object"
              required: ["io.modelcontextprotocol/protocolVersion"]
              properties:
                "io.modelcontextprotocol/protocolVersion":
                  const: "2026-07-28"
                "io.modelcontextprotocol/clientInfo":
                  type: "object"
                  additionalProperties: false
                  required: ["name","version"]
                  properties: {"name":{"type":"string","minLength":1,"maxLength":120},"version":{"type":"string","minLength":1,"maxLength":64}}
                "io.modelcontextprotocol/clientCapabilities":
                  type: "object"
      additionalProperties: false
    McpReply:
      oneOf: [{"type":"object","required":["jsonrpc","id","result"],"properties":{"jsonrpc":{"const":"2.0"},"id":{"oneOf":[{"type":"string","minLength":1,"maxLength":100},{"type":"integer"}]},"result":{"type":"object","required":["resultType"],"properties":{"resultType":{"const":"complete"},"structuredContent":{"type":"object"},"isError":{"type":"boolean"},"content":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["type","text"],"properties":{"type":{"const":"text"},"text":{"type":"string","minLength":1,"maxLength":64000}}}},"_meta":{"type":"object"}}}}},{"type":"object","required":["jsonrpc","error"],"properties":{"jsonrpc":{"const":"2.0"},"id":{"anyOf":[{"oneOf":[{"type":"string","minLength":1,"maxLength":100},{"type":"integer"}]},{"type":"null"}]},"error":{"type":"object","required":["code","message"],"properties":{"code":{"type":"integer"},"message":{"type":"string","minLength":1,"maxLength":240}}}}}]
```

</details>




## 8. Shared Data Contracts

| Contract | Semantics and validation |
| --- | --- |
| Ownership and IDs | Client-generated UUIDs identify offline and replay-safe writes. A known ID confers no access. Validate every parent reference using the current owner. MCP job, provider, cursor, challenge, download and display-version values are opaque. |
| Time and versions | Check `startMs < endMs`, ordered monotonic samples, nonnegative duration, event bounds within the session, and compatible catalog, model, policy and measurement versions. Record wall-clock capture time for retention. Accept known supported versions during the version’s qualified retry horizon. |
| Observation and policy | A usable feed can have no detection and can leave cues for specific classes unobservable. Deliberate pause excludes exposure, and observation-loss pause retains exposure without usable feed. Persist closed intervals with their cause. Preserve individual detections, overlapping incident membership, and one combined warning per qualified incident and policy. Acknowledgment records an action without editing observations or canceling Emergency Mode. |
| Sync batch and receipt | Store each accepted item and its receipt in the same transaction. Compare canonical validated content for replay. Identical eligible replay returns `duplicate` and changed content under the same ID returns `conflict`. A missing dependency that can still arrive is `retryable`. For an identifiable bad item, return `invalid` and a safe reason and process remaining items. Reject an unidentifiable item or invalid envelope before processing the batch. Keep pending items through lost acknowledgments and transient failures. Stop automatic retry of invalid, conflicting, expired, deleted, or permanently ineligible items and surface a recoverable status where applicable. |
| End and recovery | Stop monitoring locally before finalization. Upload eligible required records first, then submit the end intent with their stable IDs. Verify same-session durable receipts, observation coverage of the recorded window, and reference completeness before committing finalization. Respond with `409 sync_incomplete` while required writes are missing. Interrupted recovery uses the latest observation durably recorded after flushing those records. Optional clips remain independent. Publish the summary only when required data and R results are ready. |
| Recording and clip states | Consent version and matching category are checked before local capture and at hosted admission and publication. Request camera only. Default to 3 seconds before and after, independently configurable from 0–5 seconds. Keep the first bounded segment up to 30 seconds and 20 MB, with truncation evidence. Stop local capture immediately on consent loss. The queue holds at most 100 MB or 20 clips. Full or failed recording produces an unavailable clip state without stopping monitoring. |
| Metrics and availability | `available` with numeric zero means a measured zero. Non-available metrics carry a reason and null value. Suppressed metrics carry null value, denominator, and sample size, and related results must pass complementary disclosure checks. Return data revisions, method, units, applicable denominators, and sample sizes. |
| Personal analytics | R applies TRD §5.1 consistently across detail, overview and comparison. Pool incident and warning rates by total monitored hours, union overlapping usable behavior duration, and compare periods only at ≥15 monitored minutes, ≥90% coverage, ≥1 eligible completed session per period, and verified comparable versions. Group whole sessions by start date in the displayed time zone, daily through 30 calendar days and by local Monday-starting week above that. Daily and weekly points carry coverage and exposure. Supply individual durations through 30 detections, then use half-open bins at 0, 2, 5, 10 and 30 seconds with an open-ended last bin. Elapsed-monitoring bands use 0, 5, 15, 30 and 60 minutes with an open-ended last band. An incident contributes to the band containing its start. Keep available figures and withholding reasons, including an absolute change when the prior value is zero. |
| What-If, Studio and benchmark | Replay supported thresholds only on the owner’s eligible measurements under a compatible policy, with accuracy, missed detections and false-alarm estimates only with reference labels. Studio evaluates approved datasets, conditions and methods. Paired inference uses ≥10 complete pairs, two-sided paired permutation, and a 95% paired bootstrap interval with 10,000 draws and seed 20261120. Independent inference uses ≥10 participants per arm, two-sided Fisher’s exact test and 95% Wilson intervals. Label both exploratory at α = 0.05 and retain eligible descriptive output if inference is withheld. Independent arm measures contain the proportion, the exact `incidentParticipants` numerator and the eligible denominator. Suppressed arms return null for all three and for sample size. If either arm is below the minimum, omit both intervals and the Fisher inference. Keep arm results in the order submitted. The catalog serves versioned synthetic fixtures only while additional datasets await institutional approval. Require ≥10 distinct participants in every visible group and apply complementary suppression to views and exports. Published benchmark results use the approved held-out split, versioned labels, per-class usability at approved 10 Hz scoring, and approved aggregate metrics. |
| Reports | RAFIQ validates all evidence references against the frozen job inputs, inserts verified R figures, and rejects unevidenced numerical claims and unapproved content fields. Include the approved aggregate benchmark in general reports. Render PDF and Word from the same immutable reviewed snapshot. Each download authorization lasts five minutes and requires current authenticated eligibility. |
| Admin adoption | Calculate cohort signup, verification and first completed-session milestones in order within seven days of signup. Compute unique active drivers over the exact range independently of bucket counts. Group trends daily through 30 days, then by local Monday-starting week. Suppress direct and inferable groups below 10 contributors across funnels, totals, ranges and publication revisions. Mark incomplete cohorts, withholding and missing detail separately. Preserve anonymous eligible published buckets after source expiry. |

## 9. Real-Time and Event Contracts

### Local monitoring and durable sync

Camera frames, warning output, analysis of current cues and countdown ticks stay in the active tab. The monitoring module emits `LocalObservation` records with session identity, policy/model/catalog versions, stable item ID, elapsed payload and capture time. Feed loss overrides a warning, writes a pause interval, and clears qualification and countdown. Manual stationary resume begins fresh qualification. On connectivity loss, keep the configured tab monitoring through the supported 30-minute window and commit versioned records to encrypted IndexedDB. Reconnect with the same eligible verified driver to flush eligible records and recover a closed tab’s last durable observation. Scope encrypted key wrapping to `WrappedKeyBinding`; persist only its wrapped key alongside encrypted client records. Sign-out clears usable keys across tabs. Optional clip transfer retries separately.

`versions.model` identifies the complete pinned [vision bundle](TRD.md#21-pretrained-browser-vision) used for the session, including the adapted inference code, runtime versions, model files, and WebAssembly assets. Publish the bundle ID through the existing `Versions` field. Retain historical bundle IDs for compatible retries and result provenance.

Use `observableBehaviors` to list enabled classes with usable cues for each interval or measurement sample. A class omitted because its cues are unavailable contributes no confirmed negative. Whole-feed loss uses the existing `observationLoss` state with an empty list and requires manual resume. Raw detector inputs and outputs, including camera frames, landmarks, and object detections, stay in the browser. Optional consented clips follow the existing recording and media contract.

### Emergency confirmation and provider events

The monitored tab enters Emergency Mode only for sustained qualifying drowsiness in an eligible supervised session. Controlled validation uses the approved starting values of 10 seconds of continuous qualification, a 15-second cancellation window, and a 120-second deadline from countdown start. Local cancel, recovery, camera pause, session end and loss of required supervised authority stop new attempts and invalidate outstanding confirmation. Persist an online invalidation if available and sync the ordinary recorded marker separately. A stored sync marker carries no live authority.

The local simulator reads the admitted `operatingMode` through the owner-scoped `GET /api/v1/account/session-context`. The server reads the mode from the saved readiness snapshot. A one-time handoff in the same document grants access to the supervised simulator until the private view is interrupted. The durable mode supports recovery after a reload and grants no supervision or dispatch authority.

The authenticated #90 fixture adds a `PUT` to the sequence resource with `monitoringTabId` and the session's `incidentId`. The server persists the start time and returns `EmergencySequence`. It holds the full cancellation window from that time before issuing a challenge. Invalidation includes the same `monitoringTabId` and can arrive before the start request. The owner reads per-incident attempts by passing `incidentId` to the attempts collection. The fixture's application opt-in returns `syntheticDispatch: true` in the session context for its authorized test driver.

For the current contact, prepare a challenge tied to the authenticated monitoring tab, owned session, sequence, email channel and current contact destination version. Obtain fresh final confirmation only while the active tab can attest to current qualification, usable observation, absence of cancellation and current session state. The final confirmation includes `observedAt` and `supervisorAuthorized`. Check the tab connection, live request, standing eligibility, remaining provider deadline, current supervision, consent, and destination again at the dispatch boundary. Serialize invalidation against the claim and consume the short-lived challenge and unique attempt in one durable transition. Call the provider at most once and in the live dispatch flow. A claimed attempt can remain uncertain after interruption and is never reclaimed by a background worker. Loss of proof withholds dispatch. [Simulator race decision and owner handoff](PHASE_4_DISPATCH_QUALIFICATION.md)

Advance to the second contact only after the current contact’s attempt reports terminal failure. Positive delivery closes progression. Provider acceptance records `accepted` and holds progression. A pending or ambiguous outcome prevents fallback and becomes `unconfirmed` at expiry. A later bounce can update recorded attempt evidence while the closed sequence remains closed. Each new attempt, including for the second contact, requires its own fresh confirmation. On ambiguous HTTP outcome, read sequence status. Reconnect and ordinary retry cannot send the same attempt again.

The #91 simulator includes `checkedAt` and `nextTarget` in the sequence read. `checkedAt` is the server time used to evaluate the deadline. An available `nextTarget` contains `contactId`, `destinationVersion`, `contactOrder`, and `channel`. This read carries no authority. The first claim records the eligible contact order for that sequence. Each later claim still checks the selected destination and its current eligibility. The simulator accepts signed synthetic receipts at `POST /fixture/webhooks/emergency` only when a synthetic recipient and receipt verifier are configured. The signed provider event ID is deduplicated within its channel. The owner-scoped incident read lists recorded delivery updates with their timestamps.

The Resend adapter verifies raw request signatures before extracting provider identifiers. Deduplicate by durable provider event identity. Apply only evidence associated with a known attempt, preserve event timestamps and precedence, and make duplicate and reordered events safe. Persist before acknowledgment, returning retryable provider errors only when durable processing remains unresolved. Provider acceptance and confirmed delivery are distinct. The recipient receives the alert and any permitted map link directly. [Resend raw signature guidance](https://resend.com/changelog/managing-webhooks-via-api)

The #92 simulator can send through the Resend adapter when injected for an allowlisted driver and destination, and when email independently qualifies. Sequence creation advertises `emailLocationEnabled`. The browser uses an existing geolocation grant and checks D21 sharing before capture. The server checks sharing again at dispatch and omits coordinates at 24 hours from capture. It uses the fixed alert with the observation time, and keeps the coordinates transient. Signed Resend events at `POST /webhooks/resend` correlate the `rafiq_attempt` tag and `email_id` to a durable email attempt. A signed event can establish the provider message ID after a lost send response. Live email follows separate qualification. [Email verification and owner handoff](PHASE_4_RESEND_QUALIFICATION.md)

### Durable jobs, report rendering and R

FastAPI commits a durable job with the immutable input revision in the transaction that accepts the operation. PostgreSQL hands the worker an exclusive lease with a fencing generation. The Python worker prepares eligible session inputs and controlled study or benchmark inputs from approved datasets, invokes pinned Rscript with one versioned `RRequest` JSON object, reads one `RResponse` object, and validates the method, revision, authorized scope and result schema. Keep participant-level input and application-only data inside the worker boundary. R emits checked statistics. Python owns eligibility, job state, template selection and artifact publication. Treat nonzero exit, timeout, malformed output and version mismatch as a bounded failure. A reclaimed run can recompute under a new lease. Commit at most one logical result under the current generation, with final eligibility and authoring-grant checks, and leave uncommitted artifacts private for cleanup.

Publish pending, ready, unavailable, withdrawn or failed status only to the authorized caller. Job acceptance and progress reads use their documented operation and scope. Poll the server-provided path using its documented method and filters. Analytics resolution returns to the same read or resolve operation, and report exports use their export status route. Browser requests end after status or result and have no persistent subscription. Job recovery uses the same logical inputs; source expiry, deletion or authorization updates stop release even if calculation completed successfully.

#### ANA-01 local session summary

Analytics, Platform and Records approved the synthetic fixture contract in the #123 task handoff on 7 December 2026. The existing hosted and downstream grants govern release on their respective surfaces. [Issue #123](https://github.com/alisameh05/RAFIQ/issues/123) · [Phase 5 specification](https://github.com/alisameh05/RAFIQ/issues/122)

Start the local calculation with `POST /api/v1/sessions/{sessionId}/analytics`, the authenticated owner's UUID `Idempotency-Key`, and `{"schemaVersion":1}`. Use a finalized session with `fixture-catalog-1`, `fixture-model-1`, `fixture-policy-1` and durable encrypted fixture records. The authenticated test bridge provisions this fixture through the normal session and sync routes. The fixture-specific admission does not broaden the capture or eligibility rules of other monitoring profiles. The full five-behavior catalog defines the canonical scope. The `session-summary-v1` method uses no seed. A lost-response replay returns the same job. Using that key for different inputs returns `409 idempotency_conflict`. Additional keys for the same eligible revision resolve to the same job.

A pending start returns `202` with `Retry-After: 2`. Poll the returned status path with authenticated GET. The fixture adds `job` and `statusPath` to the existing analytics response. Job states are `queued`, `processing`, `ready` and `failed`. The outer state remains `pending`, `ready` or `unavailable` for existing readers. Use the two-second initial poll interval and cap client backoff at 15 seconds, honoring `Retry-After`. Status and result responses are private and non-cacheable. Current authority, source deletion and expiry govern reads and replays.

The database stores the driver, immutable SHA-256 input identity, encrypted fixture snapshot, source finalization, scope and method in the same transaction as the replay identity. The worker prepares and validates records with NumPy and pandas. The fixture uses the v1 `sessionDetail` envelope and `JobLease` fields. Its session input includes monotonic `elapsedMs`, and its method-specific response echoes the lease and method version with `state: "computed"` and a summary with session identity, versions, scope, elapsed window, monitored time, incident and warning counts, usable behavior time and coverage. The worker checks units, denominators, availability, exact counts and finite values. It verifies a second real R invocation within absolute unrounded error 0.000001 before storing the `session-summary-result-v1` projection. Approved consumers can read the same persisted result through the owner-authorized analytics boundary.

The start body is capped at 4 KiB. The encrypted snapshot and each encoded R input are capped at 4 MiB, and each R response at 1 MiB. A database-clock lease lasts 30 seconds, with at most three committed claims. Both R invocations share a 10-second execution budget. Nonzero exits and timeouts use the remaining claim budget. Malformed or incompatible output fails the job immediately. The fenced commit rechecks recovery, account restriction and controlled-use authority, source eligibility and generation. The worker pauses claims and fenced commits while recovery is closed. Diagnostics expose fixed reason codes.

#### Dataset rows, confidence distributions and CSV export (#186)

Issue #186 extends ANA-01 and ANA-03 additively. [Issue #186](https://github.com/alisameh05/RAFIQ/issues/186) · [Fixture tests](../server/tests/test_dataset_export.py)

- **Local item.** D03 stores `datasetRecord` items in the encrypted IndexedDB queue with the common `local-item-1` fields and `atMs`, `behavior` (`Normal`, `Drowsy`, `Distracted`, `Using Phone`, `Eating`, `Drinking`), `ear` (0–2 or `null`), `headPose` (`Forward`, `Down/Side`, `Left`, `Right` or `null`), `confidence` (0–1) and `alert` (`ON` or `OFF`). It samples once a second while the feed is usable and again on any behavior, alert or head-pose change. The sync envelope `endMs` equals `atMs`. Live and synthetic observation intervals share one monotonic session clock and tile `[0, elapsedMs]` contiguously; normal finalization sets `endedAt = startedAt + elapsedMs`, and interrupted recovery uses the last durable interval end.
- **Sync.** `PUT /api/v1/sessions/{sessionId}/sync` decrypts each `datasetRecord`, checks its identity, versions, capture time and fields, and stores it in `session_dataset_rows` under owner RLS in the same transaction as its receipt. An invalid payload gets an `invalid` receipt. A replayed item ID gets `duplicate` and stores nothing new. Before schema `0035_dataset_rows`, a batch containing a `datasetRecord` returns `503 schema_upgrade_required` and stores nothing, so the same item IDs commit after the upgrade.
- **Session analytics.** The snapshot carries `behaviorAnalysisVersion: 2` and, when rows exist, columnar `datasetRows` `{atMs, behavior, confidence}`. `session_summary.R` assigns each row to the interval containing `atMs`. A `normal` row counts when that interval is usable. A behavior row counts when the behavior was observable there. Without dataset rows, detection confidences are used for the behaviors. `confidenceDistributions` follows `FixtureConfidenceDistribution`, and the worker recomputes every statistic and bin independently within 0.000001.
- **Upgrading ready results.** Changing the hashed marker gives a session a new input revision. A ready result without `confidenceDistributions` stays readable. A fresh request key queues the upgraded job and returns the earlier result as `previousResult` until the new job is ready. The original request key still resolves its original job. Jobs queued with version 1 keep the version 1 checks.
- **Limits.** A session snapshot holds at most 43,200 dataset rows, 12 monitored hours at the steady 1 Hz cadence. A session over the limit returns `413 analytics_input_too_large`. The worker spools R input in a 64 MiB temporary filesystem and bounds a whole Personal Overview input at 32 MiB. An overview over that bound fails once without retrying.
- **Personal Overview.** `personal-overview-v3` adds pooled `confidenceDistributions` and four `timeOfDay` buckets that follow `FixtureTimeOfDayBucket`. The worker converts each session start to milliseconds after local midnight in the requested time zone. A daylight-saving change during a session does not shift its later offsets. Cached `personal-overview-v2` jobs are not reused because the method is part of the revision. D09 still renders a v2 result and labels time of day as unavailable.
- **Export.** `GET /api/v1/sessions/{sessionId}/export` (`exportSessionDataset`) follows the path definition above. It returns `401` without authentication and `404` for another driver's, deleted or expired session. A restricted account receives `403`, and a session that has not ended receives `409 session_not_ended`.

#### Saved What-If comparison fixture

The local fixture implements ANA-04 for [#129](https://github.com/alisameh05/RAFIQ/issues/129). The same routes and worker run in `local-live` for [#222](https://github.com/alisameh05/RAFIQ/issues/222), admitting both synthetic fixture sessions and real browser camera sessions (`rafiq-phase2-catalog-1`, `rafiq-phase2-policy-1`, `local-live-what-if-series-v1` at `250 ms` cadence in `40`-sample batches, up to `2,048` measurement/interval records per session). Other modes return no sources or runs. The hosted replay and reference-label contracts remain subject to provider and data qualification. The fixture accepts the retained evidence defined for [#128](implementation-artifacts/spec-gh-128-what-if-source.md), with an additional `fixture-what-if-labeled-series-v1` version for synthetic reference evidence. Each score in that version carries `referenceLabel` as true, false or null. Unrecognized label values supply no comparable reference evidence for that sample. Eligible score descriptives remain available. All measurement records for a source use a single series version. Labels apply only to the matching behavior and sample on the accepted cadence.

- `POST /api/v1/analysis/what-if/runs` accepts `sessionId`, `sourceRevision`, and `thresholds` in a body of at most 4 KiB. Supply a UUID `Idempotency-Key`. The service rechecks the current owner, source revision, completeness and threshold bounds. Equivalent normalized inputs reuse one run, even with a new key. Reusing a key for changed inputs gives `409`. A changed threshold or source starts a new run with a different key.
- A pending start or retry returns `202` and `Retry-After: 2`. Read the returned `statusPath` with GET. The response contains `job` with `jobId`, `state` and `updatedAt`, plus `createdAt`, `statusPath`, `input` and `result`. The saved input includes the source, opaque source and input revisions, method and analysis versions, cadence, baseline and proposed thresholds, and per-behavior observation counts and observable duration. The result is null until ready. Terminal and already-ready responses use `200`.
- `GET /api/v1/analysis/what-if/runs` pages owner-scoped run summaries by creation time and run ID with a default limit of 25 and a maximum of 50. History omits result values. `POST /api/v1/analysis/what-if/runs/{jobId}/retry` has no body and requeues a retryable run after checking the saved revision and current eligibility. A repeat while queued, processing or ready returns its current state. Invalid inputs require a new valid simulation. An expired source can return an owner-visible unavailable state with null inputs and results. Deleted jobs, inaccessible links and foreign cursors use the generic unavailable response.
- `fixture-score-replay-v1` uses the recorded fixture thresholds of 0.80 for Drowsiness and 0.85 for Phone use (`100 ms` cadence). In `local-live`, `local-live-score-replay-v1` replays `local-live-what-if-series-v1` camera sessions (`250 ms` cadence) against the `rafiq-phase2-policy-1` baseline thresholds (`0.65` for Drowsiness and Distraction; `0.25` for Phone use, Eating and Drinking). Both sides classify the same score samples using an inclusive threshold. R counts positive samples and contiguous positive episodes within observable intervals, and scales episode counts by the same observable time on each side. This score fixture supplies threshold evidence. Recorded incident, warning and emergency records retain their independent meanings. Each comparison row includes the behavior, sample size, observable duration, both descriptive sides, and a nullable quality comparison. Quality uses the common labeled sample subset and withholds precision or recall when the required denominator is zero. The ready result binds these aggregates to the accepted input revision and a successful independent R rerun.
- The service stores the accepted input and an encrypted measurement snapshot separately from the result. A 30-second worker lease fences publication by generation. R runs twice within one 10-second budget. A transient runtime error permits an explicit retry of that snapshot. A stopped worker can be reclaimed, with three automatic reclaims before an explicit retry. Publication rechecks recovery, source expiry, account lifecycle and ownership. Session deletion cascades to the saved snapshot and results.

[Approved What-If screens](design/screens/D13-SHAPE.md) · [Fixture API and R tests](../server/tests/test_what_if_runs.py)

### MCP Streamable HTTP and tools

The #102 qualification fixture exercises the consent and transport contract with synthetic identities on loopback. The local runbook records the client, scope checks and pending Clerk qualification. [Local MCP qualification](PHASE_6_MCP_LOCAL.md)

The proposed wire profile is the stateless `2026-07-28` revision, subject to deployed reference-client qualification. Implement the revision’s transport and authentication rules, including protected resource discovery, S256 PKCE, client and audience binding, `WWW-Authenticate`, and origin validation. Return `405` for GET and DELETE at the MCP endpoint under this profile. Each JSON-RPC request uses its own POST with `Accept: application/json, text/event-stream`. Mirror the protocol version and method headers and the tool name for `tools/call`. RAFIQ uses JSON responses and accepts that Streamable HTTP clients can read request-scoped SSE under the protocol. Keep an authenticated durable report job independent of the request connection. The client checks its status with a fresh authorized call and retries a lost start or submission using its original request identity. Limit tool discovery and execution to approved capabilities and current scopes. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) · [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [Clerk CIMD](https://clerk.com/docs/guides/configure/auth-strategies/oauth/client-id-metadata-documents)

Advertise the tools capability from `server/discover`. Return current permitted tool definitions from `tools/list` and apply the tool-level authorization check again on `tools/call`. The protocol layer supplies result metadata, including `io.modelcontextprotocol/serverInfo`. Each tool’s input and successful structured output is a JSON Schema entry in the bundle below. Publish those schemas with their reachable local definitions, and validate input before dispatch and output before release. Tool inputs use an object root. Use JSON-RPC errors for invalid envelopes and unsupported methods. For execution failures, use the MCP tool error result with `isError: true` and a safe `McpToolError` object serialized in a text content block. A revision-required draft returns the typed validation outcome. Use protocol authorization errors and challenges for invalid tokens and insufficient scopes. Error details may identify invalid fields and safe code values.


| Tool | Scope | Input → output | Behavior |
| --- | --- | --- | --- |
| `list_sessions` | `driving:read` | `McpPageInput` → `McpSummaryPage` | Page eligible completed session summaries. |
| `get_session_summary` | `driving:read` | `McpSessionInput` → `McpSummary` | Read one eligible owner session summary. |
| `get_session_analytics` | `driving:read` | `McpSessionInput` → `McpAnalytics` | Read approved validated session metrics. |
| `list_session_events` | `driving:read` | `McpEventInput` → `McpEventPage` | Page eligible event metadata for an owned session. |
| `start_report` | `reports:author` | `McpReportStart` → `McpJobStatus` | Submit a session or personal-trend report job. Same request ID and inputs select the same owned logical job. |
| `get_report_inputs` | `reports:author` | `McpJobId` → `McpReportInputs` | Read that job’s approved template, evidence and limitations. |
| `get_report_status` | `reports:author` | `McpJobId` → `McpJobStatus` | Read the opaque job state. |
| `submit_report_draft` | `reports:author` | `McpDraft` → `McpDraftResult` | Validate the draft and cite only job evidence. An identical accepted submission selects the same snapshot. |

The [loopback report qualification contract](PHASE_6_MCP_LOCAL.md#local-contract-for-review) specifies the local input and draft versions, section versions, approved claim mapping, owner-visible lifecycle and display fields used to verify AC-19 and AC-20 in #105. These fixture fields are proposed for hosted contract approval.

### Message schemas and examples

The JSON Schema bundle includes the MCP application payloads, local monitoring events, device-key binding, and worker messages. The following fixtures use example values only. For public MCP publication, export each tool schema with its reachable local definitions and keep references within that schema.

<details>
<summary>JSON Schema 2020-12 bundle</summary>

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "urn:rafiq:api:message-schemas:v1",
  "$defs": {
    "FieldError": {"type":"object","additionalProperties":false,"required":["pointer","code"],"properties":{"pointer":{"type":"string","pattern":"^/"},"code":{"type":"string","minLength":1,"maxLength":64}}},
    "Behavior": {"type":"string","pattern":"^[a-z][a-zA-Z0-9]{0,39}$","description":"Enabled code in the referenced behavior catalog. Baseline: drowsiness, distraction, phoneUse, eating, drinking."},
    "Severity": {"type":"string","pattern":"^[a-z][a-zA-Z0-9]{0,39}$","description":"Approved severity code for the referenced policy version."},
    "Versions": {"type":"object","additionalProperties":false,"required":["catalog","model","policy"],"properties":{"catalog":{"type":"string","minLength":1,"maxLength":64},"model":{"type":"string","minLength":1,"maxLength":64},"policy":{"type":"string","minLength":1,"maxLength":64}}},
    "ObservationInterval": {"type":"object","additionalProperties":false,"required":["startMs","endMs","state","reason","observableBehaviors"],"properties":{"startMs":{"type":"integer","minimum":0},"endMs":{"type":"integer","minimum":0},"state":{"type":"string","enum":["usable","observationLoss","deliberatePause"]},"reason":{"anyOf":[{"type":"string","enum":["cameraLost","poorLight","obstructed","lowConfidence","otherUnusable"]},{"type":"null"}]},"observableBehaviors":{"type":"array","items":{"$ref":"#/$defs/Behavior"},"maxItems":30}}},
    "Measurement": {"type":"object","additionalProperties":false,"required":["code","unit","value"],"properties":{"code":{"type":"string","minLength":1,"maxLength":64,"description":"Stable cue or measurement code in the qualified series or policy catalog."},"unit":{"type":"string","minLength":1,"maxLength":50},"value":{"type":"number"}}},
    "MeasurementSample": {"type":"object","additionalProperties":false,"required":["elapsedMs","observableBehaviors","values"],"properties":{"elapsedMs":{"type":"integer","minimum":0},"observableBehaviors":{"type":"array","items":{"$ref":"#/$defs/Behavior"},"maxItems":30},"values":{"type":"array","items":{"$ref":"#/$defs/Measurement"},"maxItems":50}}},
    "MeasurementSeries": {"type":"object","additionalProperties":false,"required":["seriesVersion","samples"],"properties":{"seriesVersion":{"type":"string","minLength":1,"maxLength":64},"samples":{"type":"array","items":{"$ref":"#/$defs/MeasurementSample"},"minItems":1}}},
    "Detection": {"type":"object","additionalProperties":false,"required":["detectionId","behavior","startMs","endMs","confidence","measurements"],"properties":{"detectionId":{"type":"string","format":"uuid"},"behavior":{"$ref":"#/$defs/Behavior"},"startMs":{"type":"integer","minimum":0},"endMs":{"type":"integer","minimum":0},"confidence":{"type":"number","minimum":0,"maximum":1},"measurements":{"type":"array","items":{"$ref":"#/$defs/Measurement"},"maxItems":50}}},
    "Incident": {"type":"object","additionalProperties":false,"required":["incidentId","startMs","endMs","detectionIds"],"properties":{"incidentId":{"type":"string","format":"uuid"},"startMs":{"type":"integer","minimum":0},"endMs":{"type":"integer","minimum":0},"detectionIds":{"type":"array","items":{"type":"string","format":"uuid"},"minItems":1}}},
    "Warning": {"type":"object","additionalProperties":false,"required":["warningId","incidentId","detectionIds","severity","elapsedMs","acknowledgedAtMs"],"properties":{"warningId":{"type":"string","format":"uuid"},"incidentId":{"type":"string","format":"uuid"},"detectionIds":{"type":"array","items":{"type":"string","format":"uuid"},"minItems":1},"severity":{"$ref":"#/$defs/Severity"},"elapsedMs":{"type":"integer","minimum":0},"acknowledgedAtMs":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]}}},
    "WarningAcknowledgment": {"type":"object","additionalProperties":false,"required":["warningId","acknowledgedAtMs"],"properties":{"warningId":{"type":"string","format":"uuid"},"acknowledgedAtMs":{"type":"integer","minimum":0}}},
    "EmergencyMarker": {"type":"object","additionalProperties":false,"required":["sequenceId","elapsedMs","state"],"properties":{"sequenceId":{"type":"string","format":"uuid"},"elapsedMs":{"type":"integer","minimum":0},"state":{"type":"string","enum":["active","canceled","closed"]}}},
    "SyncItem": {
      "oneOf": [
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"observationInterval"},"payload":{"$ref":"#/$defs/ObservationInterval"}}},
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"measurements"},"payload":{"$ref":"#/$defs/MeasurementSeries"}}},
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"detection"},"payload":{"$ref":"#/$defs/Detection"}}},
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"incident"},"payload":{"$ref":"#/$defs/Incident"}}},
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"warning"},"payload":{"$ref":"#/$defs/Warning"}}},
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"warningAcknowledgment"},"payload":{"$ref":"#/$defs/WarningAcknowledgment"}}},
        {"type":"object","additionalProperties":false,"required":["itemId","capturedAt","kind","payload"],"properties":{"itemId":{"type":"string","format":"uuid"},"capturedAt":{"type":"string","format":"date-time"},"kind":{"const":"emergencyMarker"},"payload":{"$ref":"#/$defs/EmergencyLocalMarker"}}}
      ]
    },
    "EmergencyLocalMarker": {"type":"object","additionalProperties":false,"required":["sequenceId","elapsedMs","state"],"properties":{"sequenceId":{"type":"string","format":"uuid"},"elapsedMs":{"type":"integer","minimum":0},"state":{"type":"string","enum":["countdown","canceled","recovered","cameraPaused","sessionEnded"]}}},
    "DateFilter": {"oneOf":[{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last7Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last30Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"allHistory"}}},{"type":"object","additionalProperties":false,"required":["kind","from","through"],"properties":{"kind":{"const":"custom"},"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"}}}]},
    "AnalysisScope": {"type":"object","additionalProperties":false,"required":["range","timeZone","behaviors"],"properties":{"range":{"$ref":"#/$defs/DateFilter"},"timeZone":{"type":"string","minLength":1,"maxLength":80},"behaviors":{"type":"array","items":{"$ref":"#/$defs/Behavior"},"maxItems":30},"sessionIds":{"type":"array","items":{"type":"string","format":"uuid"},"maxItems":4,"minItems":2}}},
    "AnalyticsRead": {"type":"object","additionalProperties":false,"required":["behaviors"],"properties":{"behaviors":{"type":"array","items":{"$ref":"#/$defs/Behavior"},"maxItems":30}}},
    "Provenance": {"type":"object","additionalProperties":false,"required":["inputRevision","methodVersion","analysisVersion","observationUnit","seed"],"properties":{"inputRevision":{"type":"string","minLength":1,"maxLength":64},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"analysisVersion":{"type":"string","minLength":1,"maxLength":64},"observationUnit":{"type":"string","minLength":1,"maxLength":80},"seed":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]}}},
    "UnavailableMetric": {"type":"object","additionalProperties":false,"required":["status","value","unit","denominator","sampleSize","reason"],"properties":{"status":{"type":"string","enum":["unavailable","suppressed","incomplete"]},"value":{"type":"null"},"unit":{"type":"string","minLength":1,"maxLength":50},"denominator":{"type":"null"},"sampleSize":{"type":"null"},"reason":{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]}}},
    "AvailableMetric": {"type":"object","additionalProperties":false,"required":["status","value","unit","denominator","sampleSize","reason"],"properties":{"status":{"const":"available"},"value":{"type":"number"},"unit":{"type":"string","minLength":1,"maxLength":50},"denominator":{"anyOf":[{"type":"number","minimum":0},{"type":"null"}]},"sampleSize":{"type":"integer","minimum":0},"reason":{"type":"null"}}},
    "Metric": {"oneOf":[{"$ref":"#/$defs/AvailableMetric"},{"$ref":"#/$defs/UnavailableMetric"}]},
    "Coverage": {"type":"object","additionalProperties":false,"required":["overall","belowTarget","byBehavior"],"properties":{"overall":{"$ref":"#/$defs/Metric"},"belowTarget":{"anyOf":[{"type":"boolean"},{"type":"null"}]},"byBehavior":{"type":"array","items":{"$ref":"#/$defs/BehaviorCoverage"}}}},
    "BehaviorCoverage": {"type":"object","additionalProperties":false,"required":["behavior","coverage"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"coverage":{"$ref":"#/$defs/Metric"}}},
    "Kpis": {"type":"object","additionalProperties":false,"required":["completedSessions","monitoredMs","incidents","incidentsPerHour","behaviorDurationMs","behaviorTimeShare","coverage","warnings","warningsPerHour"],"properties":{"completedSessions":{"type":"integer","minimum":0},"monitoredMs":{"type":"integer","minimum":0},"incidents":{"$ref":"#/$defs/Metric"},"incidentsPerHour":{"$ref":"#/$defs/Metric"},"behaviorDurationMs":{"$ref":"#/$defs/Metric"},"behaviorTimeShare":{"$ref":"#/$defs/Metric"},"coverage":{"$ref":"#/$defs/Coverage"},"warnings":{"$ref":"#/$defs/Metric"},"warningsPerHour":{"$ref":"#/$defs/Metric"}}},
    "Breakdown": {"type":"object","additionalProperties":false,"required":["behavior","detections","durationMs","sessionShare"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"detections":{"$ref":"#/$defs/Metric"},"durationMs":{"$ref":"#/$defs/Metric"},"sessionShare":{"$ref":"#/$defs/Metric"}}},
    "Overlap": {"type":"object","additionalProperties":false,"required":["left","right","incidentCount","jointlyObservableSessions"],"properties":{"left":{"$ref":"#/$defs/Behavior"},"right":{"$ref":"#/$defs/Behavior"},"incidentCount":{"$ref":"#/$defs/Metric"},"jointlyObservableSessions":{"type":"integer","minimum":0}}},
    "DurationSample": {"type":"object","additionalProperties":false,"required":["behavior","durationMs"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"durationMs":{"type":"integer","minimum":0}}},
    "DurationBin": {"type":"object","additionalProperties":false,"required":["behavior","fromMs","beforeMs","count"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"fromMs":{"type":"integer","minimum":0},"beforeMs":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]},"count":{"type":"integer","minimum":0}}},
    "Distribution": {"oneOf":[{"type":"object","additionalProperties":false,"required":["kind","sampleSize","samples"],"properties":{"kind":{"const":"individual"},"sampleSize":{"type":"integer","minimum":0,"maximum":30},"samples":{"type":"array","items":{"$ref":"#/$defs/DurationSample"},"maxItems":30}}},{"type":"object","additionalProperties":false,"required":["kind","sampleSize","bins"],"properties":{"kind":{"const":"binned"},"sampleSize":{"type":"integer","minimum":31},"bins":{"type":"array","items":{"$ref":"#/$defs/DurationBin"}}}}]},
    "TrendPoint": {"type":"object","additionalProperties":false,"required":["from","through","incidentsPerHour","warningsPerHour","behaviorTimeShare","monitoredMs","coverage"],"properties":{"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"},"incidentsPerHour":{"$ref":"#/$defs/Metric"},"warningsPerHour":{"$ref":"#/$defs/Metric"},"behaviorTimeShare":{"$ref":"#/$defs/Metric"},"monitoredMs":{"type":"integer","minimum":0},"coverage":{"$ref":"#/$defs/Metric"}}},
    "ExposureBand": {"type":"object","additionalProperties":false,"required":["fromMs","beforeMs","monitoredMs","contributors","coverage","incidentsPerHour"],"properties":{"fromMs":{"type":"integer","minimum":0},"beforeMs":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]},"monitoredMs":{"type":"integer","minimum":0},"contributors":{"type":"integer","minimum":0},"coverage":{"$ref":"#/$defs/Metric"},"incidentsPerHour":{"$ref":"#/$defs/Metric"}}},
    "Finding": {"type":"object","additionalProperties":false,"required":["metric","current","prior","absoluteChange","relativeChange","withheldReason"],"properties":{"metric":{"type":"string","enum":["incidentsPerHour","warningsPerHour","behaviorTimeShare"]},"current":{"$ref":"#/$defs/Metric"},"prior":{"$ref":"#/$defs/Metric"},"absoluteChange":{"anyOf":[{"type":"number"},{"type":"null"}]},"relativeChange":{"anyOf":[{"type":"number"},{"type":"null"}]},"withheldReason":{"anyOf":[{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]},{"type":"null"}]}}},
    "ComparedSession": {"type":"object","additionalProperties":false,"required":["sessionId","versions","kpis","breakdown"],"properties":{"sessionId":{"type":"string","format":"uuid"},"versions":{"$ref":"#/$defs/Versions"},"kpis":{"$ref":"#/$defs/Kpis"},"breakdown":{"type":"array","items":{"$ref":"#/$defs/Breakdown"}}}},
    "SessionAnalysis": {"type":"object","additionalProperties":false,"required":["sessionId","versions","provenance","behaviors","kpis","breakdown","distribution","descriptive"],"properties":{"sessionId":{"type":"string","format":"uuid"},"versions":{"$ref":"#/$defs/Versions"},"provenance":{"$ref":"#/$defs/Provenance"},"behaviors":{"type":"array","items":{"$ref":"#/$defs/Behavior"}},"kpis":{"$ref":"#/$defs/Kpis"},"breakdown":{"type":"array","items":{"$ref":"#/$defs/Breakdown"}},"distribution":{"$ref":"#/$defs/Distribution"},"descriptive":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["statistic","behavior","metric"],"properties":{"statistic":{"type":"string","enum":["mean","median","min","max","standardDeviation"]},"behavior":{"anyOf":[{"$ref":"#/$defs/Behavior"},{"type":"null"}]},"metric":{"$ref":"#/$defs/Metric"}}}}}},
    "Overview": {"type":"object","additionalProperties":false,"required":["scope","periodFrom","periodThrough","provenance","sessionVersions","kpis","pendingCount","unavailableCount","breakdown","overlap","trend","selected","bands","findings","recurringBehaviors"],"properties":{"scope":{"$ref":"#/$defs/AnalysisScope"},"periodFrom":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},"periodThrough":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},"provenance":{"$ref":"#/$defs/Provenance"},"sessionVersions":{"type":"array","items":{"$ref":"#/$defs/Versions"}},"kpis":{"$ref":"#/$defs/Kpis"},"pendingCount":{"type":"integer","minimum":0},"unavailableCount":{"type":"integer","minimum":0},"breakdown":{"type":"array","items":{"$ref":"#/$defs/Breakdown"}},"overlap":{"type":"array","items":{"$ref":"#/$defs/Overlap"}},"trend":{"type":"array","items":{"$ref":"#/$defs/TrendPoint"}},"selected":{"type":"array","items":{"$ref":"#/$defs/ComparedSession"},"maxItems":4},"bands":{"type":"array","items":{"$ref":"#/$defs/ExposureBand"},"maxItems":5},"findings":{"type":"array","items":{"$ref":"#/$defs/Finding"}},"recurringBehaviors":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["behavior","measure","metric"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"measure":{"type":"string","enum":["count","duration","sessionShare"]},"metric":{"$ref":"#/$defs/Metric"}}}}}},
    "SimulationThreshold": {"type":"object","additionalProperties":false,"required":["behavior","score"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"score":{"type":"number","minimum":0,"maximum":1}}},
    "ReplaySource": {"type":"object","additionalProperties":false,"required":["sessionId","startedAt","versions","seriesVersion","adjustableBehaviors","hasReferenceLabels"],"properties":{"sessionId":{"type":"string","format":"uuid"},"startedAt":{"type":"string","format":"date-time"},"versions":{"$ref":"#/$defs/Versions"},"seriesVersion":{"type":"string","minLength":1,"maxLength":64},"adjustableBehaviors":{"type":"array","items":{"$ref":"#/$defs/Behavior"},"maxItems":30},"hasReferenceLabels":{"type":"boolean"}}},
    "SimulationCreate": {"type":"object","additionalProperties":false,"required":["sessionId","thresholds"],"properties":{"sessionId":{"type":"string","format":"uuid"},"thresholds":{"type":"array","items":{"$ref":"#/$defs/SimulationThreshold"},"maxItems":30,"minItems":1}}},
    "SimulationMetric": {"type":"object","additionalProperties":false,"required":["code","behavior","baseline","simulated"],"properties":{"code":{"type":"string","enum":["incidentCount","warningCount","incidentRate","precision","recall","falseAlarms","missedDetections","accuracy"]},"behavior":{"anyOf":[{"$ref":"#/$defs/Behavior"},{"type":"null"}]},"baseline":{"$ref":"#/$defs/Metric"},"simulated":{"$ref":"#/$defs/Metric"}}},
    "SimulationResult": {"type":"object","additionalProperties":false,"required":["provenance","source","thresholds","comparison"],"properties":{"provenance":{"$ref":"#/$defs/Provenance"},"source":{"$ref":"#/$defs/ReplaySource"},"thresholds":{"type":"array","items":{"$ref":"#/$defs/SimulationThreshold"}},"comparison":{"type":"array","items":{"$ref":"#/$defs/SimulationMetric"}}}},
    "StudyMethod": {"type":"string","enum":["pairedPermutation","fishersExact"]},
    "StudyCreate": {"type":"object","additionalProperties":false,"required":["datasetId","version","method","conditionIds"],"properties":{"datasetId":{"type":"string","minLength":1,"maxLength":128},"version":{"type":"string","minLength":1,"maxLength":64},"method":{"$ref":"#/$defs/StudyMethod"},"conditionIds":{"type":"array","items":{"type":"string","minLength":1,"maxLength":128},"maxItems":2,"minItems":2,"uniqueItems":true}}},
    "StudyGroup": {"type":"object","additionalProperties":false,"required":["conditionId","measure","interval"],"properties":{"conditionId":{"type":"string","minLength":1,"maxLength":128},"measure":{"$ref":"#/$defs/Metric"},"incidentParticipants":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]},"interval":{"anyOf":[{"$ref":"#/$defs/Interval"},{"type":"null"}]}}},
    "Interval": {"type":"object","additionalProperties":false,"required":["lower","upper","level"],"properties":{"lower":{"type":"number"},"upper":{"type":"number"},"level":{"const":0.95}}},
    "StudyInference": {"type":"object","additionalProperties":false,"required":["estimate","interval","pValue","alpha","label","bootstrapDraws","bootstrapSeed"],"properties":{"estimate":{"$ref":"#/$defs/Metric"},"interval":{"anyOf":[{"$ref":"#/$defs/Interval"},{"type":"null"}]},"pValue":{"type":"number","minimum":0,"maximum":1},"alpha":{"const":0.05},"label":{"const":"exploratory"},"bootstrapDraws":{"anyOf":[{"const":10000},{"type":"null"}]},"bootstrapSeed":{"anyOf":[{"const":20261120},{"type":"null"}]}}},
    "StudyFisherInference": {"type":"object","additionalProperties":false,"required":["pValue","alpha","label"],"properties":{"pValue":{"type":"number","minimum":0,"maximum":1},"alpha":{"const":0.05},"label":{"const":"exploratory"}}},
    "StudyResult": {"type":"object","additionalProperties":false,"required":["provenance","input","groups","inference","inferenceWithheldReason","limitations","exportAvailable"],"properties":{"provenance":{"$ref":"#/$defs/Provenance"},"input":{"$ref":"#/$defs/StudyCreate"},"groups":{"type":"array","items":{"$ref":"#/$defs/StudyGroup"},"maxItems":2},"inference":{"anyOf":[{"$ref":"#/$defs/StudyInference"},{"$ref":"#/$defs/StudyFisherInference"},{"type":"null"}]},"inferenceWithheldReason":{"anyOf":[{"type":"string","enum":["expired","deleted","revoked","ineligible","storageLimit","transferInterrupted","sourceUnavailable","insufficientData","incompatibleVersions","lowCoverage","suppressed","incomplete","dependencyUnavailable","notQualified"]},{"type":"null"}]},"limitations":{"type":"array","items":{"type":"string","minLength":1,"maxLength":250}},"exportAvailable":{"type":"boolean"}}},
    "BenchmarkClass": {"type":"object","additionalProperties":false,"required":["behavior","precision","recall","f1","accuracy","coverage","tp","fp","tn","fn","unusableFrameCount"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"precision":{"$ref":"#/$defs/Metric"},"recall":{"$ref":"#/$defs/Metric"},"f1":{"$ref":"#/$defs/Metric"},"accuracy":{"$ref":"#/$defs/Metric"},"coverage":{"$ref":"#/$defs/Metric"},"tp":{"type":"integer","minimum":0},"fp":{"type":"integer","minimum":0},"tn":{"type":"integer","minimum":0},"fn":{"type":"integer","minimum":0},"unusableFrameCount":{"type":"integer","minimum":0}}},
    "BenchmarkResult": {"type":"object","additionalProperties":false,"required":["datasetVersion","annotationVersion","scoringVersion","versions","method","classes","overallCoverage","monitoredHours","falseWarningsPerHour","warningDelayP95Ms","limitations","warningDelay"],"properties":{"datasetVersion":{"type":"string","minLength":1,"maxLength":64},"annotationVersion":{"type":"string","minLength":1,"maxLength":64},"scoringVersion":{"type":"string","minLength":1,"maxLength":64},"versions":{"$ref":"#/$defs/Versions"},"method":{"type":"string","minLength":1,"maxLength":64},"classes":{"type":"array","items":{"$ref":"#/$defs/BenchmarkClass"}},"overallCoverage":{"$ref":"#/$defs/Metric"},"monitoredHours":{"type":"number","minimum":0},"falseWarningsPerHour":{"$ref":"#/$defs/Metric"},"warningDelayP95Ms":{"$ref":"#/$defs/Metric"},"limitations":{"type":"array","items":{"type":"string","minLength":1,"maxLength":250}},"warningDelay":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["statistic","metric"],"properties":{"statistic":{"type":"string","enum":["p50","p95","maximum"]},"metric":{"$ref":"#/$defs/Metric"}}},"maxItems":3}}},
    "AdoptionRange": {"oneOf":[{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last7Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"last30Days"}}},{"type":"object","additionalProperties":false,"required":["kind"],"properties":{"kind":{"const":"allHistory"}}},{"type":"object","additionalProperties":false,"required":["kind","from","through"],"properties":{"kind":{"const":"custom"},"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"}}}]},
    "AdoptionRequest": {"type":"object","additionalProperties":false,"required":["timeZone","range"],"properties":{"timeZone":{"type":"string","minLength":1,"maxLength":80},"range":{"$ref":"#/$defs/AdoptionRange"}}},
    "AdoptionCards": {"type":"object","additionalProperties":false,"required":["signups","verified","firstSession","activeDrivers","completedSessions"],"properties":{"signups":{"$ref":"#/$defs/Metric"},"verified":{"$ref":"#/$defs/Metric"},"firstSession":{"$ref":"#/$defs/Metric"},"activeDrivers":{"$ref":"#/$defs/Metric"},"completedSessions":{"$ref":"#/$defs/Metric"}}},
    "AdoptionFunnel": {"type":"object","additionalProperties":false,"required":["verificationConversion","firstSessionConversion"],"properties":{"verificationConversion":{"$ref":"#/$defs/Metric"},"firstSessionConversion":{"$ref":"#/$defs/Metric"}}},
    "AdoptionPoint": {"type":"object","additionalProperties":false,"required":["from","through","activeDrivers","completedSessions"],"properties":{"from":{"type":"string","format":"date"},"through":{"type":"string","format":"date"},"activeDrivers":{"$ref":"#/$defs/Metric"},"completedSessions":{"$ref":"#/$defs/Metric"}}},
    "Adoption": {"type":"object","additionalProperties":false,"required":["timeZone","from","through","publicationRevision","coverageThrough","cohortComplete","cards","funnel","trend"],"properties":{"timeZone":{"type":"string","minLength":1,"maxLength":80},"from":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},"through":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]},"publicationRevision":{"anyOf":[{"type":"string","minLength":1,"maxLength":64},{"type":"null"}]},"coverageThrough":{"anyOf":[{"type":"string","format":"date-time"},{"type":"null"}]},"cohortComplete":{"type":"boolean"},"cards":{"$ref":"#/$defs/AdoptionCards"},"funnel":{"$ref":"#/$defs/AdoptionFunnel"},"trend":{"type":"array","items":{"$ref":"#/$defs/AdoptionPoint"}}}},
    "McpPageInput": {"type":"object","additionalProperties":false,"required":[],"properties":{"cursor":{"type":"string","minLength":1,"maxLength":512},"limit":{"type":"integer","minimum":1,"maximum":100}}},
    "McpSummary": {"type":"object","additionalProperties":false,"required":["sessionId","startedAt","endedAt","durationMs","coverage","behaviorCounts","incidentCount"],"properties":{"sessionId":{"type":"string","format":"uuid"},"startedAt":{"type":"string","format":"date-time"},"endedAt":{"type":"string","format":"date-time"},"durationMs":{"type":"integer","minimum":0},"coverage":{"anyOf":[{"type":"number","minimum":0,"maximum":1},{"type":"null"}]},"behaviorCounts":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["behavior","count"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"count":{"type":"integer","minimum":0}}}},"incidentCount":{"type":"integer","minimum":0}}},
    "McpSummaryPage": {"type":"object","additionalProperties":false,"required":["items","nextCursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/$defs/McpSummary"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}},
    "McpSessionInput": {"type":"object","additionalProperties":false,"required":["sessionId"],"properties":{"sessionId":{"type":"string","format":"uuid"}}},
    "McpEventInput": {"type":"object","additionalProperties":false,"required":["sessionId"],"properties":{"sessionId":{"type":"string","format":"uuid"},"cursor":{"type":"string","minLength":1,"maxLength":512},"limit":{"type":"integer","minimum":1,"maximum":100}}},
    "McpEvent": {"type":"object","additionalProperties":false,"required":["eventId","behavior","startMs","durationMs","severity"],"properties":{"eventId":{"type":"string","format":"uuid"},"behavior":{"$ref":"#/$defs/Behavior"},"startMs":{"type":"integer","minimum":0},"durationMs":{"type":"integer","minimum":0},"severity":{"$ref":"#/$defs/Severity"}}},
    "McpEventPage": {"type":"object","additionalProperties":false,"required":["items","nextCursor"],"properties":{"items":{"type":"array","items":{"$ref":"#/$defs/McpEvent"}},"nextCursor":{"anyOf":[{"type":"string","minLength":1,"maxLength":512},{"type":"null"}]}}},
    "McpMetric": {"type":"object","additionalProperties":false,"required":["metricCode","value","unit","method"],"properties":{"metricCode":{"type":"string","minLength":1,"maxLength":80},"value":{"type":"number"},"unit":{"type":"string","minLength":1,"maxLength":50},"method":{"type":"string","minLength":1,"maxLength":100}}},
    "McpAnalytics": {"type":"object","additionalProperties":false,"required":["sessionId","metrics"],"properties":{"sessionId":{"type":"string","format":"uuid"},"metrics":{"type":"array","items":{"$ref":"#/$defs/McpMetric"}}}},
    "McpReportStart": {"oneOf":[{"type":"object","additionalProperties":false,"required":["requestId","kind","sessionId"],"properties":{"requestId":{"type":"string","format":"uuid"},"kind":{"const":"session"},"sessionId":{"type":"string","format":"uuid"}}},{"type":"object","additionalProperties":false,"required":["requestId","kind","scope"],"properties":{"requestId":{"type":"string","format":"uuid"},"kind":{"const":"personalTrend"},"scope":{"$ref":"#/$defs/AnalysisScope"}}}],"type":"object"},
    "McpJobId": {"type":"object","additionalProperties":false,"required":["jobId"],"properties":{"jobId":{"type":"string","minLength":1,"maxLength":128}}},
    "McpJobStatus": {"type":"object","additionalProperties":false,"required":["jobId","state"],"properties":{"jobId":{"type":"string","minLength":1,"maxLength":128},"state":{"type":"string","enum":["queued","processing","ready","revisionRequired","blocked","failed","withdrawn","expired"]}}},
    "McpEvidence": {"type":"object","additionalProperties":false,"required":["evidenceId","sessionId","figure"],"properties":{"evidenceId":{"type":"string","minLength":1,"maxLength":128},"sessionId":{"anyOf":[{"type":"string","format":"uuid"},{"type":"null"}]},"figure":{"$ref":"#/$defs/McpMetric"}}},
    "McpReportInputs": {"type":"object","additionalProperties":false,"required":["jobId","template","scopeSessionIds","evidence","limitations"],"properties":{"jobId":{"type":"string","minLength":1,"maxLength":128},"template":{"type":"object","additionalProperties":false,"required":["version","kind","sectionIds"],"properties":{"version":{"type":"string","minLength":1,"maxLength":64},"kind":{"type":"string","enum":["session","personalTrend"]},"sectionIds":{"type":"array","items":{"type":"string","minLength":1,"maxLength":128},"minItems":1}}},"scopeSessionIds":{"type":"array","items":{"type":"string","format":"uuid"}},"evidence":{"type":"array","items":{"$ref":"#/$defs/McpEvidence"}},"limitations":{"type":"array","items":{"type":"string","minLength":1,"maxLength":250}}}},
    "McpDraftFinding": {"type":"object","additionalProperties":false,"required":["sectionId","claim","evidenceIds"],"properties":{"sectionId":{"type":"string","minLength":1,"maxLength":128},"claim":{"type":"string","minLength":1,"maxLength":400},"evidenceIds":{"type":"array","items":{"type":"string","minLength":1,"maxLength":128},"maxItems":20,"minItems":1}}},
    "McpDraft": {"type":"object","additionalProperties":false,"required":["jobId","submissionId","templateVersion","title","findings"],"properties":{"jobId":{"type":"string","minLength":1,"maxLength":128},"submissionId":{"type":"string","format":"uuid"},"templateVersion":{"type":"string","minLength":1,"maxLength":64},"title":{"type":"string","minLength":1,"maxLength":160},"findings":{"type":"array","items":{"$ref":"#/$defs/McpDraftFinding"},"minItems":1}}},
    "McpDraftResult": {"oneOf":[{"type":"object","additionalProperties":false,"required":["job","outcome"],"properties":{"job":{"$ref":"#/$defs/McpJobStatus"},"outcome":{"const":"accepted"}}},{"type":"object","additionalProperties":false,"required":["job","outcome","errors"],"properties":{"job":{"$ref":"#/$defs/McpJobStatus"},"outcome":{"const":"revisionRequired"},"errors":{"type":"array","items":{"$ref":"#/$defs/FieldError"},"maxItems":50,"minItems":1}}}]},
    "McpToolError": {"type":"object","additionalProperties":false,"required":["code","message","retryable"],"properties":{"code":{"type":"string","enum":["resourceUnavailable","insufficientScope","invalidInput","conflict","temporarilyUnavailable","notReady"]},"message":{"type":"string","minLength":1,"maxLength":160},"retryable":{"type":"boolean"}}},
    "LocalObservation": {"type":"object","additionalProperties":false,"required":["sessionId","versions","item"],"properties":{"sessionId":{"type":"string","format":"uuid"},"versions":{"$ref":"#/$defs/Versions"},"item":{"$ref":"#/$defs/SyncItem"}}},
    "JobLease": {"type":"object","additionalProperties":false,"required":["jobId","leaseGeneration","leaseExpiresAt","inputRevision"],"properties":{"jobId":{"type":"string","minLength":1,"maxLength":128},"leaseGeneration":{"type":"integer","minimum":1},"leaseExpiresAt":{"type":"string","format":"date-time"},"inputRevision":{"type":"string","minLength":1,"maxLength":64}}},
    "RFixtureJobLease": {"type":"object","additionalProperties":false,"required":["jobId","leaseGeneration","leaseExpiresAt","inputRevision"],"properties":{"jobId":{"type":"string","minLength":1,"maxLength":128},"leaseGeneration":{"type":"integer","minimum":1},"leaseExpiresAt":{"type":"string","format":"date-time"},"inputRevision":{"type":"string","pattern":"^sha256:[a-f0-9]{64}$"}}},
    "RSessionRecord": {"type":"object","additionalProperties":false,"required":["sessionId","startedAt","endedAt","versions","intervals","detections","incidents","warnings","emergencies"],"properties":{"sessionId":{"type":"string","format":"uuid"},"startedAt":{"type":"string","format":"date-time"},"endedAt":{"type":"string","format":"date-time"},"versions":{"$ref":"#/$defs/Versions"},"intervals":{"type":"array","items":{"$ref":"#/$defs/ObservationInterval"}},"detections":{"type":"array","items":{"$ref":"#/$defs/Detection"}},"incidents":{"type":"array","items":{"$ref":"#/$defs/Incident"}},"warnings":{"type":"array","items":{"$ref":"#/$defs/Warning"}},"emergencies":{"type":"array","items":{"$ref":"#/$defs/EmergencyMarker"}}}},
    "RStudyRow": {"type":"object","additionalProperties":false,"required":["participantKey","conditionId","incidents","monitoredMs"],"properties":{"participantKey":{"type":"string","minLength":1,"maxLength":128},"conditionId":{"type":"string","minLength":1,"maxLength":128},"incidents":{"type":"integer","minimum":0},"monitoredMs":{"type":"integer","minimum":0}}},
    "RBenchmarkObservation": {"type":"object","additionalProperties":false,"required":["participantKey","elapsedMs","behavior","reference","prediction"],"properties":{"participantKey":{"type":"string","minLength":1,"maxLength":128,"description":"Approved controlled-dataset pseudonym scoped to one run."},"elapsedMs":{"type":"integer","minimum":0},"behavior":{"$ref":"#/$defs/Behavior"},"reference":{"type":"string","enum":["present","absent","unusable"]},"prediction":{"type":"string","enum":["present","absent","unusable"]}}},
    "RBenchmarkSession": {"type":"object","additionalProperties":false,"required":["participantKey","monitoredMs","usableFeedMs","frames","warningEvaluations","sessionKey"],"properties":{"participantKey":{"type":"string","minLength":1,"maxLength":128},"monitoredMs":{"type":"integer","minimum":0},"usableFeedMs":{"type":"integer","minimum":0},"frames":{"type":"array","items":{"$ref":"#/$defs/RBenchmarkObservation"}},"warningEvaluations":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["warningId","matched","delayMs"],"properties":{"warningId":{"type":"string","format":"uuid"},"matched":{"type":"boolean"},"delayMs":{"anyOf":[{"type":"integer","minimum":0},{"type":"null"}]}}}},"sessionKey":{"type":"string","minLength":1,"maxLength":128}}},
    "RAdoptionFact": {"type":"object","additionalProperties":false,"required":["driverKey","signupAt","verifiedAt","completions"],"properties":{"driverKey":{"type":"string","minLength":1,"maxLength":128},"signupAt":{"type":"string","format":"date-time"},"verifiedAt":{"anyOf":[{"type":"string","format":"date-time"},{"type":"null"}]},"completions":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["sessionId","endedAt"],"properties":{"sessionId":{"type":"string","format":"uuid"},"endedAt":{"type":"string","format":"date-time"}}}}}},
    "ROutputFailure": {"type":"object","additionalProperties":false,"required":["code","retryable"],"properties":{"code":{"type":"string","enum":["invalidInput","unsupportedVersion","computationFailed"]},"retryable":{"type":"boolean"}}},
    "RFixtureSessionRecord": {"type":"object","additionalProperties":false,"required":["sessionId","startedAt","endedAt","versions","elapsedMs","intervals","detections","incidents","warnings","emergencies"],"properties":{"sessionId":{"type":"string","format":"uuid"},"startedAt":{"type":"string","format":"date-time"},"endedAt":{"type":"string","format":"date-time"},"versions":{"$ref":"#/$defs/Versions"},"elapsedMs":{"type":"integer","minimum":0,"maximum":9007199254740991},"intervals":{"type":"array","items":{"$ref":"#/$defs/ObservationInterval"}},"detections":{"type":"array","items":{"$ref":"#/$defs/Detection"}},"incidents":{"type":"array","items":{"$ref":"#/$defs/Incident"}},"warnings":{"type":"array","items":{"$ref":"#/$defs/Warning"}},"emergencies":{"type":"array","items":{"$ref":"#/$defs/EmergencyMarker"}}}},
    "RFixtureMetric": {"type":"object","additionalProperties":false,"required":["status","value","unit","denominator","sampleSize","reason"],"properties":{"status":{"enum":["available","unavailable"]},"value":{"type":["number","null"],"minimum":0},"unit":{"enum":["count","ms","ratio"]},"denominator":{"type":["integer","null"],"minimum":1},"sampleSize":{"enum":[1,null]},"reason":{"enum":["insufficientData",null]}}},
    "RFixtureBehaviorAnalysis": {"type":"object","additionalProperties":false,"required":["breakdown","distribution"],"properties":{"breakdown":{"type":"array","maxItems":5,"items":{"type":"object","additionalProperties":false,"required":["behavior","count","durationMs"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"count":{"type":["integer","null"],"minimum":0,"maximum":1024},"durationMs":{"type":["integer","null"],"minimum":0,"maximum":9007199254740991}}}},"distribution":{"oneOf":[{"type":"object","additionalProperties":false,"required":["kind","sampleSize","samples"],"properties":{"kind":{"const":"individual"},"sampleSize":{"type":"integer","minimum":0,"maximum":30},"samples":{"type":"array","maxItems":30,"items":{"type":"object","additionalProperties":false,"required":["behavior","durationMs"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"durationMs":{"type":"integer","minimum":1,"maximum":9007199254740991}}}}}},{"type":"object","additionalProperties":false,"required":["kind","sampleSize","bins"],"properties":{"kind":{"const":"binned"},"sampleSize":{"type":"integer","minimum":31,"maximum":1024},"bins":{"type":"array","maxItems":5,"items":{"type":"object","additionalProperties":false,"required":["behavior","counts"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"counts":{"type":"array","maxItems":5,"items":{"type":"integer","minimum":0,"maximum":1024},"minItems":5}}}}}}]}}},
    "RFixtureSummary": {"type":"object","additionalProperties":false,"required":["sessionId","versions","elapsedMs","behaviors","kpis"],"properties":{"sessionId":{"type":"string","format":"uuid"},"versions":{"$ref":"#/$defs/Versions"},"elapsedMs":{"type":"integer","minimum":0,"maximum":9007199254740991},"behaviors":{"const":["drowsiness","distraction","phoneUse","eating","drinking"]},"kpis":{"type":"object","additionalProperties":false,"required":["monitoredMs","incidents","behaviorDurationMs","coverage","warnings"],"properties":{"monitoredMs":{"type":"integer","minimum":0,"maximum":9007199254740991},"incidents":{"$ref":"#/$defs/RFixtureMetric"},"behaviorDurationMs":{"$ref":"#/$defs/RFixtureMetric"},"coverage":{"type":"object","additionalProperties":false,"required":["overall","belowTarget","byBehavior"],"properties":{"overall":{"$ref":"#/$defs/RFixtureMetric"},"belowTarget":{"type":["boolean","null"]},"byBehavior":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["behavior","coverage"],"properties":{"behavior":{"$ref":"#/$defs/Behavior"},"coverage":{"$ref":"#/$defs/RFixtureMetric"}}},"minItems":5,"maxItems":5}}},"warnings":{"$ref":"#/$defs/RFixtureMetric"}}},"behaviorAnalysis":{"$ref":"#/$defs/RFixtureBehaviorAnalysis"}}},
    "RFixtureSessionRequest": {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"sessionDetail"},"lease":{"$ref":"#/$defs/RFixtureJobLease"},"methodVersion":{"const":"session-summary-v1"},"inputs":{"type":"object","additionalProperties":false,"required":["session","filter"],"properties":{"session":{"$ref":"#/$defs/RFixtureSessionRecord"},"filter":{"type":"object","additionalProperties":false,"required":["behaviors"],"properties":{"behaviors":{"const":["drowsiness","distraction","phoneUse","eating","drinking"]}}}}}}},
    "RFixtureSessionResponse": {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"sessionDetail"},"lease":{"$ref":"#/$defs/RFixtureJobLease"},"methodVersion":{"const":"session-summary-v1"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/RFixtureSummary"}}},
    "RRequest": {
      "oneOf": [
        {"$ref":"#/$defs/RFixtureSessionRequest"},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"sessionDetail"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["session","filter"],"properties":{"session":{"$ref":"#/$defs/RSessionRecord"},"filter":{"$ref":"#/$defs/AnalyticsRead"}}}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"personalOverview"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["sessions","scope"],"properties":{"sessions":{"type":"array","items":{"$ref":"#/$defs/RSessionRecord"}},"scope":{"$ref":"#/$defs/AnalysisScope"}}}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"whatIf"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["session","source","series","request","referenceLabels"],"properties":{"session":{"$ref":"#/$defs/RSessionRecord"},"source":{"$ref":"#/$defs/ReplaySource"},"series":{"$ref":"#/$defs/MeasurementSeries"},"request":{"$ref":"#/$defs/SimulationCreate"},"referenceLabels":{"type":"array","items":{"$ref":"#/$defs/RBenchmarkObservation"}}}}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"studio"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["request","rows"],"properties":{"request":{"$ref":"#/$defs/StudyCreate"},"rows":{"type":"array","items":{"$ref":"#/$defs/RStudyRow"}}}}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"benchmark"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["datasetVersion","annotationVersion","scoringVersion","versions","sessions"],"properties":{"datasetVersion":{"type":"string","minLength":1,"maxLength":64},"annotationVersion":{"type":"string","minLength":1,"maxLength":64},"scoringVersion":{"type":"string","minLength":1,"maxLength":64},"versions":{"$ref":"#/$defs/Versions"},"sessions":{"type":"array","items":{"$ref":"#/$defs/RBenchmarkSession"}}}}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"reportEvidence"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["kind","sessionResult","overviewResult","benchmark"],"properties":{"kind":{"type":"string","enum":["session","personalTrend"]},"sessionResult":{"anyOf":[{"$ref":"#/$defs/SessionAnalysis"},{"type":"null"}]},"overviewResult":{"anyOf":[{"$ref":"#/$defs/Overview"},{"type":"null"}]},"benchmark":{"anyOf":[{"$ref":"#/$defs/BenchmarkResult"},{"type":"null"}]}}}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","methodVersion","inputs"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"adoption"},"lease":{"$ref":"#/$defs/JobLease"},"methodVersion":{"type":"string","minLength":1,"maxLength":64},"inputs":{"type":"object","additionalProperties":false,"required":["request","facts","coverageThrough"],"properties":{"request":{"$ref":"#/$defs/AdoptionRequest"},"facts":{"type":"array","items":{"$ref":"#/$defs/RAdoptionFact"}},"coverageThrough":{"anyOf":[{"type":"string","format":"date-time"},{"type":"null"}]}}}}}
      ]
    },
    "RResponse": {
      "oneOf": [
        {"$ref":"#/$defs/RFixtureSessionResponse"},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"sessionDetail"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/SessionAnalysis"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"personalOverview"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/Overview"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"whatIf"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/SimulationResult"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"studio"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/StudyResult"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"benchmark"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/BenchmarkResult"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"reportEvidence"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/RReportEvidence"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","result"],"properties":{"schemaVersion":{"const":1},"kind":{"const":"adoption"},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"computed"},"result":{"$ref":"#/$defs/Adoption"}}},
        {"type":"object","additionalProperties":false,"required":["schemaVersion","kind","lease","state","error"],"properties":{"schemaVersion":{"const":1},"kind":{"type":"string","enum":["sessionDetail","personalOverview","whatIf","studio","benchmark","reportEvidence","adoption"]},"lease":{"$ref":"#/$defs/JobLease"},"state":{"const":"failed"},"error":{"$ref":"#/$defs/ROutputFailure"}}}
      ]
    },
    "RReportEvidence": {"type":"object","additionalProperties":false,"required":["evidence","limitations"],"properties":{"evidence":{"type":"array","items":{"$ref":"#/$defs/McpEvidence"}},"limitations":{"type":"array","items":{"type":"string","minLength":1,"maxLength":250}}}},
    "WrappedKeyBinding": {"type":"object","additionalProperties":false,"required":["driverId","deviceId","keyVersion"],"properties":{"driverId":{"type":"string","format":"uuid"},"deviceId":{"type":"string","format":"uuid"},"keyVersion":{"type":"string","minLength":1,"maxLength":64}}}
  }
}
```

</details>

<details>
<summary>MCP and internal message examples</summary>

```json
[
  {"schema":"McpPageInput","value":{}},
  {"schema":"McpSummaryPage","value":{"items":[{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","startedAt":"2026-11-10T09:00:00Z","endedAt":"2026-11-10T09:20:00Z","durationMs":1200000,"coverage":0.95,"behaviorCounts":[{"behavior":"drowsiness","count":1}],"incidentCount":1}],"nextCursor":null}},
  {"schema":"McpSessionInput","value":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003"}},
  {"schema":"McpSummary","value":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","startedAt":"2026-11-10T09:00:00Z","endedAt":"2026-11-10T09:20:00Z","durationMs":1200000,"coverage":0.95,"behaviorCounts":[{"behavior":"drowsiness","count":1}],"incidentCount":1}},
  {"schema":"McpSessionInput","value":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003"}},
  {"schema":"McpAnalytics","value":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","metrics":[{"metricCode":"incidentCount","value":1,"unit":"count","method":"distinctIncidents"}]}},
  {"schema":"McpEventInput","value":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003"}},
  {"schema":"McpEventPage","value":{"items":[{"eventId":"8e3a6200-4d85-4abd-a790-000000000005","behavior":"drowsiness","startMs":300000,"durationMs":4000,"severity":"initial"}],"nextCursor":null}},
  {"schema":"McpReportStart","value":{"requestId":"8e3a6200-4d85-4abd-a790-000000000020","kind":"session","sessionId":"8e3a6200-4d85-4abd-a790-000000000003"}},
  {"schema":"McpJobStatus","value":{"jobId":"job_example_3d91","state":"queued"}},
  {"schema":"McpJobId","value":{"jobId":"job_example_3d91"}},
  {"schema":"McpReportInputs","value":{"jobId":"job_example_3d91","template":{"version":"session-1","kind":"session","sectionIds":["incidents"]},"scopeSessionIds":["8e3a6200-4d85-4abd-a790-000000000003"],"evidence":[{"evidenceId":"ev_incidents","sessionId":"8e3a6200-4d85-4abd-a790-000000000003","figure":{"metricCode":"incidentCount","value":1,"unit":"count","method":"distinctIncidents"}}],"limitations":["This report describes one controlled session."]}},
  {"schema":"McpJobId","value":{"jobId":"job_example_3d91"}},
  {"schema":"McpJobStatus","value":{"jobId":"job_example_3d91","state":"queued"}},
  {"schema":"McpDraft","value":{"jobId":"job_example_3d91","submissionId":"8e3a6200-4d85-4abd-a790-000000000021","templateVersion":"session-1","title":"Controlled session review","findings":[{"sectionId":"incidents","claim":"The session recorded a qualifying incident.","evidenceIds":["ev_incidents"]}]}},
  {"schema":"McpDraftResult","value":{"job":{"jobId":"job_example_3d91","state":"processing"},"outcome":"accepted"}},
  {"schema":"JobLease","value":{"jobId":"job_example_3d91","leaseGeneration":1,"leaseExpiresAt":"2026-11-10T09:22:00Z","inputRevision":"inputs-3"}},
  {"schema":"WrappedKeyBinding","value":{"driverId":"8e3a6200-4d85-4abd-a790-000000000001","deviceId":"8e3a6200-4d85-4abd-a790-000000000002","keyVersion":"wrap-1"}},
  {"schema":"LocalObservation","value":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","versions":{"catalog":"baseline-1","model":"fixture-1","policy":"stationary-1"},"item":{"itemId":"8e3a6200-4d85-4abd-a790-000000000019","capturedAt":"2026-11-10T09:05:15Z","kind":"observationInterval","payload":{"startMs":295000,"endMs":315000,"state":"usable","reason":null,"observableBehaviors":["drowsiness"]}}}},
  {"schema":"McpToolError","value":{"code":"resourceUnavailable","message":"The requested item is unavailable.","retryable":false}},
  {"schema":"RRequest","value":{"schemaVersion":1,"kind":"sessionDetail","lease":{"jobId":"job_example_3d91","leaseGeneration":1,"leaseExpiresAt":"2026-11-10T09:22:00Z","inputRevision":"inputs-3"},"methodVersion":"methods-1","inputs":{"session":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","startedAt":"2026-11-10T09:00:00Z","endedAt":"2026-11-10T09:20:00Z","versions":{"catalog":"baseline-1","model":"fixture-1","policy":"stationary-1"},"intervals":[{"startMs":0,"endMs":1140000,"state":"usable","reason":null,"observableBehaviors":["drowsiness"]},{"startMs":1140000,"endMs":1200000,"state":"observationLoss","reason":"cameraLost","observableBehaviors":[]}],"detections":[{"detectionId":"8e3a6200-4d85-4abd-a790-000000000005","behavior":"drowsiness","startMs":300000,"endMs":304000,"confidence":0.91,"measurements":[]}],"incidents":[{"incidentId":"8e3a6200-4d85-4abd-a790-000000000004","startMs":300000,"endMs":304000,"detectionIds":["8e3a6200-4d85-4abd-a790-000000000005"]}],"warnings":[{"warningId":"8e3a6200-4d85-4abd-a790-000000000006","incidentId":"8e3a6200-4d85-4abd-a790-000000000004","detectionIds":["8e3a6200-4d85-4abd-a790-000000000005"],"severity":"initial","elapsedMs":302000,"acknowledgedAtMs":304000}],"emergencies":[]},"filter":{"behaviors":["drowsiness"]}}}},
  {"schema":"RResponse","value":{"schemaVersion":1,"kind":"sessionDetail","lease":{"jobId":"job_example_3d91","leaseGeneration":1,"leaseExpiresAt":"2026-11-10T09:22:00Z","inputRevision":"inputs-3"},"state":"computed","result":{"sessionId":"8e3a6200-4d85-4abd-a790-000000000003","versions":{"catalog":"baseline-1","model":"fixture-1","policy":"stationary-1"},"provenance":{"inputRevision":"inputs-3","methodVersion":"methods-1","analysisVersion":"analysis-1","observationUnit":"session","seed":null},"behaviors":["drowsiness"],"kpis":{"completedSessions":1,"monitoredMs":1200000,"incidents":{"status":"available","value":1,"unit":"count","denominator":null,"sampleSize":1,"reason":null},"incidentsPerHour":{"status":"available","value":3,"unit":"incidents/hour","denominator":0.3333333333333333,"sampleSize":1,"reason":null},"behaviorDurationMs":{"status":"available","value":4000,"unit":"ms","denominator":null,"sampleSize":1,"reason":null},"behaviorTimeShare":{"status":"available","value":0.0033333333333333335,"unit":"ratio","denominator":1200000,"sampleSize":1,"reason":null},"coverage":{"overall":{"status":"available","value":0.95,"unit":"ratio","denominator":1200000,"sampleSize":1,"reason":null},"belowTarget":false,"byBehavior":[{"behavior":"drowsiness","coverage":{"status":"available","value":0.95,"unit":"ratio","denominator":1200000,"sampleSize":1,"reason":null}}]},"warnings":{"status":"available","value":1,"unit":"count","denominator":null,"sampleSize":1,"reason":null},"warningsPerHour":{"status":"available","value":3,"unit":"warnings/hour","denominator":0.3333333333333333,"sampleSize":1,"reason":null}},"breakdown":[{"behavior":"drowsiness","detections":{"status":"available","value":1,"unit":"count","denominator":null,"sampleSize":1,"reason":null},"durationMs":{"status":"available","value":4000,"unit":"ms","denominator":null,"sampleSize":1,"reason":null},"sessionShare":{"status":"available","value":1,"unit":"ratio","denominator":1,"sampleSize":1,"reason":null}}],"distribution":{"kind":"individual","sampleSize":1,"samples":[{"behavior":"drowsiness","durationMs":4000}]},"descriptive":[{"statistic":"mean","behavior":"drowsiness","metric":{"status":"available","value":4000,"unit":"ms","denominator":null,"sampleSize":1,"reason":null}}]}}},
  {"schema":"RResponse","value":{"schemaVersion":1,"kind":"sessionDetail","lease":{"jobId":"job_example_3d91","leaseGeneration":1,"leaseExpiresAt":"2026-11-10T09:22:00Z","inputRevision":"inputs-3"},"state":"failed","error":{"code":"unsupportedVersion","retryable":false}}}
]
```

</details>



## 10. Pagination, Filtering, Sorting, and Caching

Lists use opaque forward cursors with a default of 25 and a maximum of 100 unless an operation defines a narrower bound. Order sessions and clips newest first by the relevant timestamp and break ties by ID. Use creation order for run and report lists and reverse chronological order for audit. Keep cursor scope bound to the caller, effective filters and stable ordering. Return `items: []` and `nextCursor: null` for an empty page. Recheck access per page and skip records no longer eligible. Query date bounds are inclusive `from` and exclusive `before` instants. Analysis and adoption calendar filters use inclusive date bounds in the specified zone. Use POST bodies for complex private filter selections and exact email lookup. Enforce a bounded timeline window inside the session.

The session-list fixture contract is narrower: `GET /api/v1/sessions` defaults to 25 and accepts `limit` 1–50, ordered newest-first by `(startedAt, sessionId)`. D06 exposes no filters and requests the full eligible history. This does not resolve the hosted pagination approval still recorded in §18. For Issue #77, D07/D08 decrypt only matching owner- and session-scoped IndexedDB records in the browser; the browser does not call the proposed timeline or incident read operations above.

D06 keeps its return context ephemerally in the current tab, bound to the driver account, Clerk session and history entry. It contains only the selected session ID, row IDs, opaque cursors and viewport offset; it contains no decrypted evidence. Reauthorize before restoring private content and clear the context on sign-out, identity change or eligibility loss.

Send `Cache-Control: private, no-store` on private results, errors and bytes. Keep authorized reusable R results in the server-side store under input revision and filter scope, and invalidate them when source eligibility changes. Avoid retaining private pages and bytes in service-worker or browser application caches. Abort reads on sign-out or loss of authority. Playback uses authenticated fetch, with a bounded in-memory player object revoked on teardown or a known eligibility change. Qualify playback and requests for individual ranges on the supported laptop. Authorize before emitting range metadata, including `416`. Declared routes expose only eligible private bytes.

## 11. Error Handling Standards

REST operations use `application/problem+json` with a stable `type` URN, `code`, safe `title`, HTTP status and opaque `requestId`. Field errors identify JSON Pointers and safe codes. The standard `404 resource_unavailable` also covers cross-owner, deleted, expired and unknown private resources. Use `403 account_restricted` with the published support contact for a restricted driver’s own account. Authenticated callers can see permitted action-specific states without receiving private information about another principal. See the embedded OpenAPI responses. [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457.html)

| Status | Meaning and client behavior |
| --- | --- |
| `400` | Malformed envelope or syntactically invalid request. Correct the input before retrying. |
| `401` / `403` | Sign in or renew identity where applicable. For a forbidden action, apply the published reason and follow the permitted flow. For revoked admin or MCP authority, close the affected view. |
| `404` | Use the neutral unavailable state, clear the resource and return to an authorized list. |
| `409` | State, version, replay, quota or eligibility conflict. Refresh relevant state before taking an allowed action. |
| `413` / `415` / `416` / `422` | Respect body bounds, accepted media and range, or field validation. No retry of identical invalid input. |
| `429` | Wait for `Retry-After` and recheck current authority. Provider allowance can use a distinct safe code. |
| `500` / `502` / `503` / `504` | Safe internal or dependency failure. Retry only documented idempotent or replay-safe operations within their deadline. Consult status after ambiguous emergency dispatch. |

For Phase 1, a verified eligible driver reads the current publication at `GET /api/v1/account/controlled-use`. The response carries `version` and the plain-text `stationary`, `supervised`, `camera` and `recording` fields. Acceptance requires `accepted: true` and the exact published version. A stale version returns `409 controlled_use_changed`. Repeat the same successful PUT safely while that version remains current.

`GET /api/v1/account/workspace` and `POST /api/v1/account/readiness` resolve Dashboard and the stationary readiness handoff for the authenticated driver. Both return `destination`, `accountId` and `acceptedVersion` after current verification, eligibility and acceptance checks. The readiness POST prepares context without starting monitoring. An eligible driver awaiting acceptance receives `403 controlled_use_required`. The publication and private endpoints remain held with `503 account_unavailable` when no approved version is published. [Publication and evidence](ACCOUNT_ENTRY_TEST.md#controlled-use-acceptance-and-private-entry)

Use action-specific codes where the client needs to distinguish states. Required distinctions include `controlled_use_changed`, `sync_incomplete`, `idempotency_conflict`, `clip_quota_exceeded`, `confirmation_expired`, `channel_not_qualified`, `provider_not_qualified`, `provider_connection_expired`, `provider_allowance_exhausted`, `mfa_required`, `fresh_mfa_required`, and `last_owner_required`. Use `provider_allowance_exhausted` with `429` and `Retry-After` only when a reset time is known. Availability and suppression of individual data points use typed success states. MCP and provider event handling use their protocol or provider-specific error and acknowledgment rules.

## 12. Security and Reliability Requirements

- Enforce TLS for web, API, identity, database and providers. Use explicit approved browser origins and narrowly scoped allowed request and exposed response headers for each environment. Check callback signature, audience, origin where applicable, and state before accepting side effects. Authorize every file read, including ranges and downloads. Keep credentials, tokens, wraps, precise location, raw measurements, chat content, report text, exact lookup values and reusable provider URLs out of telemetry. Log bounded counts, timing, status codes, span and request correlation, job lag and coarse reasons. Keep audit separate with its own access and retention policy.
- Gate each commit with current account, owner, version and source checks. Use owner-aware database constraints and RLS under least-privilege runtime and worker roles. Treat auth loss, deletion or expiry as stronger than queued replay, upload publication, rendered output, or stale retrieval. Deny immediately and purge retained copies including backups within 30 days. Apply ordered deletion, lifecycle and revocation records during restore before reopening reads. Retained session and incident data expires after 90 days from end, hosted clips after seven days from capture, queued clips and precise coordinates after 24 hours from capture, and reports after 30 days from creation or earlier loss of a required source.
- A report grant change during authoring or rendering blocks publication. A chat send checks current consent and provider connection before dispatch and before releasing a reply. Bind one active temporary conversation to the Clerk session, current provider credential and consent. Discard it on close, sign-out, sharing revocation or disconnect. Suppress an in-flight response invalidated before release and exclude prompts and replies from persistent application state. Condition release of bytes and metrics on current eligibility.
- Bound interactive deadlines, concurrency, item and body sizes, retries, and polling. Initial poll delay is 2 seconds, doubling to a 15-second cap on consecutive pending responses, with jitter and respect for `Retry-After`. Stop polling when the view is hidden, terminal, canceled, or no longer authorized. Resume on an eligible view or reconnect. Apply a bounded interactive request deadline and a separate upload deadline sized for the measured workload. Exhausted time becomes a transitory or terminal state according to the operation. Backoff applies to retryable sync, callback and worker processing. Emergency dispatch has a separate short confirmation and deadline and no application-level provider retry.
- Use transaction boundaries for sync item and receipt, finalization commitment, source state and dependent job insertion, emergency confirmation consumption and attempt claim, sensitive admin writes and their audit, and job publication. Fence job result release against lease generation, including after process interruption. Admin support messages persist a deduplicated intent and safe outcome. Authorization checks and replay identity must survive worker and service restarts.
- Qualify against TRD §8. Targets include dashboard p95 ≤3 s at 20 signed-in users in the initial test and ≤2 s at 100 for public release, at least 95% of up-to-20 MB uploads within 60 s over a 5 Mbps uplink, 99% availability during the seven-day test, 15-minute restore and 5-minute recovery point. Measure both capacity levels and require zero lost or duplicate eligible records on supported disconnect and retry. Keep private gateway, worker, auth verification and recovery cost within the zero-project-cost release constraint. Monitor upload success, request p95, queue age, stale health data, backup lag, purge and per-channel outcomes.

## 13. API Versioning and Evolution

Use additive backward-compatible v1 response fields and new operation IDs for new capabilities. Clients handle unknown optional response fields and future status codes with a safe unavailable state. Use a new major path or negotiated message revision for incompatible changes. Version sync and worker messages independently and keep enough decoding compatibility for eligible offline and leased work across deployments. Hold upgraded clients until the server supports their advertised message revision. Treat loss of compatibility as recoverable setup or migration, while preserving eligible queued data. Deprecate only with a supported replacement, affected-consumer review and an announced migration window. MCP revisions and provider protocol versions have independent qualification.

## 14. External Integrations

| Integration | Boundary and qualification |
| --- | --- |
| Clerk | Verified email identity, recovery, same-account verified linking, signed lifecycle events, and MCP OAuth. Qualify Google and Apple independently and verify account supporting message behavior with the deployed identity configuration. Confirm CIMD client admission, resource and token audience checks, current grant and revocation, refresh behavior and available free-plan capacity. |
| Supabase PostgreSQL | Private authoritative structured data, job leases, lifecycle and RLS. Qualify quota, connection pool, database growth and independent recovery. |
| Private media and artifacts | FastAPI uses server credentials. Neon S3-compatible storage is a pilot candidate; qualify public media separately. Qualify export storage and independent encrypted recovery before activation. |
| Resend Free | Use the Resend adapter and signed callback configuration. Qualify verified sender, live delivery, and zero project cost independently. |
| Optional ChatGPT | Link using independently qualified official subscription-backed access and current disclosure. Existing docs identify a program requirement for ChatGPT. Keep the capability gated until its own integration evidence passes. |
| Next.js on Vercel, Python/R host | Serve public web assets through the selected frontend. Confirm qualified zero-cost frontend and always-on hosted API/worker behavior before public exposure. A local or attended demo does not complete public availability and recovery checks. |

## 15. API Testing and Contract Validation

| Test group | Evidence required before implementation handoff or release |
| --- | --- |
| Static document contract | Parse the embedded OpenAPI and standalone JSON Schemas, resolve references, validate examples and their status, and check operation IDs, path parameters, Markdown links and requirement traceability. |
| Workflow and state | Exercise J1–J8 as two drivers, a delegated supervisor, a permitted external agent, qualified provider test fixtures, and independently scoped admins. Verify loading, ready, zero, unavailable, empty, incomplete, suppressed and recovery states at the indicated boundaries. Run UI keyboard and screen-reader checks for setup and review. |
| Authority and isolation | Wrong parent and owner, changed IDs, switched accounts, cached links, revoked consent, expired grant or session, canceled provider linking, restricted account, stale MFA, reused TOTP, recovery-code replay and last-Owner invariant. Verify RLS with the runtime role and test the driver, MCP, chat, media, worker and admin partitions. |
| Sync, files, and restore | Partial batch commit and lost response, duplicate and conflicting IDs, reordered references, tab crash, sign-out, consent change, expiry and deletion while sending or restoring. Confirm required-record end behavior, optional media independence, clip caps, valid and invalid ranges, and denied bytes after an intervening lifecycle change. Restored reads remain blocked until deletion and revocation are applied. |
| Emergency dispatch | Controlled stationary or simulator fixtures with stale tab, camera loss, cancellation/recovery, changed destination, consent loss, expiry before claim, races at dispatch, offline before second contact, negative or unordered callbacks, ambiguous acceptance, and provider event deduplication. Assert at most one provider call per attempt and zero unintended alerts in the qualification fixtures. |
| Jobs, analytics and reports | Exercise lease races, input invalidation, retry and interrupted render, suppressed groups, exact known fixture counts and unrounded numerical tolerance ≤0.000001. Verify 30/31 detections, both pause types, calendar/time band boundaries, overlapping counts, coverage and version comparability. Revoke grant during authoring and before release, reject unsupported references, and compare PDF and Word to the same reviewed figures. |
| Admin disclosure and provider gates | Exercise 9 versus 10 contributors, complementary suppression and cross-range and revision differencing, incomplete cohorts, distinct-driver totals after expiry, stale versus fresh-zero metrics and channel-specific status. Record external identity, MCP reference-client, storage, callback and chat capability evidence independently of static tests. |

## 16. Requirements Traceability Matrix

| Requirement | Ownership and contract | Evidence |
| --- | --- | --- |
| FR-01 / AC-01 | M01 Clerk entry, `getAccount`, `acceptControlledUse` | J1, public entry and recovery without institutional affiliation |
| FR-02 / AC-02 | M01 current caller and owner checks, M03/M04 private reads, M07/M08 scoped contexts, M09 least privilege | J2, J6–J8, cross-owner ID and revocation tests |
| FR-03 / AC-03 | M01 `getPreferences`, `putPreferences`, M04 consent, M05 contact and location settings | J1–J3, preference and contact edit checks |
| FR-04 / AC-04 | M02 local readiness and controls, M03 `startSession` and `finalizeSession` | J1–J3, camera denial, manual resume and supervisor scope |
| FR-05 / AC-05 | M02 local inference and versioned observation | J1, J3, usable and unavailable observations, local video |
| FR-06 / AC-06 | M02 safe pause, M03 `syncSession` and `getTimeline` | J1, J3, J4, observation-loss reason and fresh resume |
| FR-07 / AC-07 | M02 combined warnings, M03 sync and `getIncident` | J1, J3, J4, overlapping evidence and acknowledgment |
| FR-08 / AC-08 | M03 key binding, `unwrapDeviceKey`, `syncSession` and `finalizeSession` | J2, J8, offline replay, crash and switch isolation |
| FR-09 / AC-09 | M02 local qualification and cancellation, M05 `prepareEmergencyAttempt`, `confirmEmergencyAttempt` and `invalidateEmergencySequence` | J3, fresh dwell, cancel and deadline races |
| FR-10 / AC-10 | M05 ordered contacts and consent, `getEmergencySequence` and callback operations | J3, delivery versus acceptance, opt-out and no stale fallback |
| FR-11 / AC-11 | M03 `syncSession`, `getSession`, `getTimeline` and `getIncident` | J1, J2, J4, durable grouping, timings and observation coverage |
| FR-12 / AC-12 | M04 `putRecordingConsent`, `registerClip`, `uploadClip` and `playClip` | J1, J2, video-only bounds and revocation |
| FR-13 / AC-13 | M04 `listClips` and `deleteClip`, M03 `deleteSession`, M01 `deleteAccount`, M07 withdrawal, M10 purge | J2, J6, lifecycle and restore tests |
| FR-14 / AC-14 | M06 `getDashboard`, `getSessionAnalytics`, `resolvePersonalOverview`, M03 timeline and incident reads | J4, deterministic KPI, chart, comparison and availability fixtures |
| FR-15 / AC-15 | M06 R provenance, `getStudy` and method-specific eligibility | J5, reproducible estimates, evidence and withholding reasons |
| FR-16 / AC-16 | M06 `listReplaySources`, `getReplaySource`, `validateReplayThresholds`, `startSimulation`, `listSimulations`, `getSimulation` and fixture `retrySimulation` | J5, owner-scoped selection and paging, threshold and revision validation, compatible replay and reference label checks |
| FR-17 / AC-17 | M06 dataset and Studio operations, `downloadStudyAggregate` | J5, approved fixtures and suppression across output channels |
| FR-18 / AC-18 | M06 `getBenchmark` and internal approved benchmark publication | J5, J6, held-out aggregate verification |
| FR-19 / AC-19 | M07 report-authoring tools, `getReportStatus`, `getReport`, report export operations | J6, evidence checking, snapshot parity and withdrawal |
| FR-20 / AC-20 | M07 `getMcpResourceMetadata`, `handleMcp`, scoped tools and `revokeMcpGrant` | J6, J8, compatible client, scopes, refresh and immediate revocation |
| FR-21 / AC-21 | M08 qualification, link, consent, `sendChatMessage`, close and disconnect | J7, temporary handling and consent-race tests |
| FR-22 / AC-22 | M09 `getServiceHealth`, `getReleaseReadiness`, `resolveAdoption`, support, invitation, MFA, access and audit operations | J8, aggregate disclosure, least privilege, verified action and audit |
| NFR-01–06 / SM-01–05 | §12 targets, M02 supported local device and accessibility, M03/M04 reliability, M06 evidence, M09 restricted operational projections, M10 restore | J1–J8 and TRD §8 release evidence |

| Journey | Data and user actions | State and recovery check |
| --- | --- | --- |
| J1 First controlled session | M01 sign up and accept use, M02 readiness/observe/resume, M03 start and end, M06 ready summary | Camera denied returns to recheck. Pending sync or analysis shows status, then ready summary. |
| J2 Private recovery, clips and deletion | M03 same-owner unlock and durable sync, M04 private replay and deletion, M01 account deletion | Sign-out and account switch lock the queue. Missing clip becomes unavailable without removing independent evidence. |
| J3 Supervised warning and contact alert | M02 local warnings, M05 countdown, per-channel confirmation, delivery evidence and authorized review | Cancellation stops unsent attempts. Uncertainty expires to Unconfirmed. Recipient opens direct message without signing in. |
| J4 Understand and compare | M06 ready dashboard, filtered overview and comparisons with evidence from M03/M05 | New pending sessions preserve the previous eligible scope. No usable exposure and zero detections are distinct. |
| J5 Simulate, study and benchmark | M06 compatible replay, saved runs, controlled fixtures, aggregate export and approved benchmark | Show queued runs, unavailable sources, withheld inference, no reference labels and suppressed groups explicitly. |
| J6 Agent-authored reports | M07 authorize scopes, collect approved evidence, submit and revise draft, review/export | Revocation stops release. Expired links can be requested again only from a still-eligible snapshot. |
| J7 Temporary chat | M08 link qualified provider, consent, send/follow up and close or revoke | Expired link or quota gets actionable feedback. Closing or revoking clears local chat and invalidated replies. |
| J8 Operate and support | M09 metrics and adoption, invitations, MFA, exact lookup, message, suspend/reinstate and audit | Display stale and suppressed values distinctly. Restriction locks hosted sync; fresh eligible identity lets pending records retry. |

## 17. Architecture Consistency Review

The HTTP and message surfaces follow the architecture’s ownership, module interfaces and logical schema. The API derives resource authority at the server and keeps internal object keys, staff-only data, raw live video, worker leases and report authoring evidence out of unrelated surfaces. Device and sync writes preserve stable identity, R results remain the source for published numbers, contact delivery stays separate from detection feedback, report authoring stays agent-only, and administration sees narrow account and aggregate projections.

Current requirements reflect the later client-neutral MCP, independently qualified channels and optional chat decisions. The archived architecture spine in Git commit `4923de79cb4c4b6a166091d0f3ef53a05a71ddfb` records the earlier AD-1–AD-8. The current architecture and TRD are the source for later decisions and the release tests. PRD §8.5 uses the same strict emergency fallback wording as FR-10, TRD §6 and J3.

## 18. Open Questions and Decisions Requiring Approval

### Architecture conflicts and decisions required

| Decision or gap | Affected contract and approval evidence |
| --- | --- |
| Browser-to-dispatch liveness and timing | FR-09/10 and TRD §6 require live per-attempt proof and cancellation precedence. The separate challenge plus confirmation protocol and tab binding are proposed. Qualify cancellation, camera pause, reconnect, stale destination and disconnect races at the final provider boundary. An HTTPS attestation cannot prove that the browser state stayed unchanged between observations. Withhold dispatch when live authority cannot be established and hold each live channel until this behavior passes its qualification. |
| Contract limits and timings | Confirm measurement format/catalog, replay cadence, per-session size and sync envelope bounds. Qualify polling defaults, per-route body limits, upload timeout, provider deadlines, lease durations, admission and abuse limits, fresh MFA window, and authorization status checks against TRD §8 and the offline window. |
| MCP revision and Clerk compatibility | Verify a client-neutral reference client for the proposed 2026-07-28 profile, Clerk CIMD admission, resource audience, separate consent, token refresh and immediate revocation on the zero-cost deployment. Confirm supported revisions from actual client evidence before publishing compatibility claims. |
| Report and Studio export | Approve private export storage, retained artifact cleanup and PDF/DOCX verification. For Studio, record approval of the format, media type and storage and cleanup policy from the owning contributors in [#132](https://github.com/alisameh05/RAFIQ/issues/132). The D15 control and local download route remain unavailable until the approved format ID is configured and the qualification evidence below is recorded. |
| Admin publication and freshness | Approve fixed publication units, cross-range and cross-revision disclosure rules and freshness thresholds. Withhold results where anonymity or the necessary input cannot be established. |
| Provider and hosting qualification | Record independent evidence for Google, Apple, email and each optional subscription chat adapter, including the provider-specific linking wire shape. Confirm public host, private media capacity, zero charge, independent backup destination and restore evidence. |
| Runtime and design handoff | Freeze the qualified vision bundle ID, supported behavior catalog, recording format and approved evidence catalogs. Qualify browser binary playback and the dashboard payload on the reference laptop. Resolve RAFIQ-specific warning, chart and focus presentation through the existing experience and visual design handoff. |

### ANA-05 Studio aggregate qualification for #132

The route is gated on the approved format ID `rafiq-studio-aggregate-json-v1`, configured with `RAFIQ_STUDY_EXPORT_APPROVED_FORMAT` only after the owning contributors record approval of the format, media type and storage and cleanup policy on #132. `local-live` sets this format ID by default for its synthetic studies ([#222](https://github.com/alisameh05/RAFIQ/issues/222)). Without it, a current owned run returns 409 `study_export_unavailable`, and the result reports `exportAvailable: false` with the D15 unavailable state. Missing authentication or current authority follows the account gate. Unknown, cross-owner, stale and withdrawn runs return 404 `resource_unavailable`. A run that is not ready returns 409 `study_export_not_ready`, and a saved aggregate that fails the disclosure recheck returns 409 `study_export_withheld`. Every denial uses a private, uncached problem response with no attachment or aggregate content.

Format, media type and artifact retention approval are still pending. The proposal for review is UTF-8 JSON (`application/json`, `Content-Disposition: attachment; filename="rafiq-studio-aggregate-{jobId}.json"`) generated on demand from the immutable saved run, without a retained server artifact, so there is no cleanup duty. The document carries `format`, `run`, `dataset` (with ordered conditions), `method`, `provenance`, `groups`, `inference`, `inferenceWithheldReason` and `limitations`. `groups`, `inference`, `inferenceWithheldReason`, `limitations` and `provenance` are identical to the saved view. Release repeats the ownership, current-source, readiness and individual and complementary suppression checks. Any group below 10 participants, any comparison or interval that would reveal it, any extra field or any provenance that differs from the saved revision withholds the whole file. A synthetic fixture can exercise the gate in CI, which records no owner approval.

Before enabling downloads outside fixtures, record the owning-contributor approval and exact candidate. The synthetic suite compares bytes with D15 and its accessible data for paired and independent fixtures, including provenance, method, exact counts, permitted numeric values and suppression of small groups and complementary totals, intervals and comparisons. It also verifies that changed IDs, account switches, stale or withdrawn sources and loss of authority before release yield zero aggregate bytes. Real approval and candidate evidence stay with the owners on #132.

### ANA-06 local benchmark release for #133

`GET /api/v1/analysis/benchmark` uses current account and controlled-use authority and returns private, uncached data. With no `releaseId`, it opens the current release. An explicit reference resolves that exact revision. The local fixture uses a fingerprinted aggregate and matching release ID.

- `approved` includes `result` with `releaseId`, `scope`, `sample`, `sampleUnit` (`participants` or `episodes`), and `versions.runtime` alongside the benchmark values. The two `p95` fields must match, including availability, units and sample metadata.
- `pending`, `withheld` and `missing` carry only `state`. A failed approved artifact read returns a retryable 503 with `benchmark_read_failed`. An unavailable metric carries a reason, and withheld metrics or counts carry no quantitative values. A measured zero carries the value and its measured state. Count fields can carry `withheld` or `missing`.
- The loopback report authoring and review paths consume the same aggregate and require current approval for the frozen reference. An older approved release can still resolve by exact ID. A withdrawn release is stored as `withdrawn` or `withheld` and exposed as `withheld` on `getBenchmark` while blocking dependent `personalTrend` report review and authoring. Report drill-down verifies report ownership and the report’s exact benchmark reference before returning a link back.
- The synthetic approval index serves `local-fixture`, CI and `local-live`. In `local-live`, `RAFIQ_BENCHMARK_REGISTRY` replaces it. Hosted accounts open in the `pending` state unless `RAFIQ_BENCHMARK_REGISTRY` points to an approved, non-synthetic held-out release index, and hosted mode always rejects synthetic fixture references (`synthetic-controlled-release-v1`). Analytics and Release own qualification of the held-out approval index, history and withdrawal procedure in [the held-out benchmark qualification record](PHASE_5_BENCHMARK_QUALIFICATION.md) for [#134](https://github.com/alisameh05/RAFIQ/issues/134).

### Local-live administration runtime for #223

These rules apply to `RAFIQ_MODE=local-live`. `local-fixture` keeps its seeded synthetic A04 and A05 data and the Clerk stub for A07. Other modes are unchanged.

- **A07 `sendSupportMessage`.** Sends verification and recovery emails through the Resend adapter from `RAFIQ_RESEND_FROM`, only to registered emails in `RAFIQ_RESEND_ALLOWED_RECIPIENTS`. Without a Resend key or with an empty allowlist, the call returns `503 support_messaging_unavailable` before it records intent or consumes a rate limit. A registered email outside the allowlist returns `409 support_recipient_not_approved`, and the attempt is recorded as `failed` and audited. Resend `429` passes through as `429 rate_limited` with `Retry-After`, other provider errors return `502 support_message_failed`, and a lost connection returns `503 support_messaging_unavailable`. Each failure stays retryable with the original `Idempotency-Key`. The provider key is `support/{adminId}/{Idempotency-Key}`, so Resend sends at most one email per intent. The email links to sign-in or recovery and carries no codes, tokens or provider payloads.
- **A04 producers.** Migration `0038_admin_telemetry_writers` lets `rafiq_worker` write health signals, their per-minute series and the email channel state, and lets `rafiq_api` and `rafiq_callback` write delivery events and their deduplication rows. `rafiq_admin_metrics` stays read-only. The worker reads backlogs only through the aggregate `m10_operational_snapshot()` and keeps 30 days of its series. Dispatch projects each live Resend attempt as `pending`, then `accepted` or `failed`, under `dispatch:{attemptId}:{state}`. Webhooks project `delivered` or `failed` under `resend:{svix-id}`. A telemetry write never blocks dispatch, receipt storage or job claims.
- **A05 gates.** `ops/local-live/seed-supabase.sql` adds the baseline catalog as `pending`. Results are recorded by the release owner and never overwritten by the seed.

[Issue #223](https://github.com/alisameh05/RAFIQ/issues/223) · [Local-live setup](LOCAL_LIVE.md#9-admin-console-a01a09)

### DAT-02 fixture read contract for #78

**Review status.** Driver Records and Media and Product UI approval is pending. This contract describes the authenticated fixture candidate. Production object storage, reference-device playback, and hosted release evidence remain pending.

- `GET /api/v1/clips` combines one behavior, one owned session, inclusive `from`, and exclusive `before`. D10 converts local date selections at local midnight, including across daylight-saving changes. Results sort by exact database `(captured_at, id)`, newest first. The opaque cursor binds to the owner and filters. Limits are 1–50, with 25 by default. An out-of-scope session returns an empty page. `hasClipHistory` distinguishes an empty unfiltered first use from previously held clips without identifying excluded rows.
- `GET /api/v1/clips/{clipId}/playback` and `GET /api/v1/sessions/{sessionId}/incidents/{incidentId}/clip` both return clip metadata, source session start, recorded behaviors, and nullable incident start and end. Protected resources that are gone, expired, or outside the caller’s scope return the generic unavailable problem. The incident lookup also requires the durable incident to belong to the supplied session and owner. D10 and D11 show the recorded incident start when known, the confirmed end when older captures have only an end, and an unavailable label otherwise.
- The fixture incident registration accepts an optional `startMs` from the captured incident. It records the first value only after finding the same owned, durable incident with a strictly later end. Older queued captures can omit the field.
- `GET /api/v1/clips/{clipId}/content` returns full WebM with `200` and a single closed, open-ended, or suffix byte range with `206`. Closed ends past the representation clamp to the final byte. Malformed, multipart, and unsatisfiable requests return `416` with `Content-Range: bytes */length` only after authorizing an eligible representation. An eligible pending clip returns `409 clip_pending`. Absent or terminal content returns the generic unavailable problem, with no representation metadata. The fixture reads the full object or the selected slice from private PostgreSQL byte storage.
- DAT-03 uses `GET /api/v1/sessions/{sessionId}/deletion` and `GET /api/v1/clips/{clipId}/deletion` to reconcile lost responses. The current eligible owner receives `{"state":"deleted"}` for an acknowledged deletion or `{"state":"active"}` for an eligible target. Expired, unknown and other-driver references return the generic unavailable problem. These responses are private and non-cacheable.
- D11 fetches bytes with the active driver’s bearer token after explicit Play. The browser caps the in-memory object at 20 MB, rechecks clip metadata every ten seconds while visible, and clears bytes and the object URL on teardown, loss of access, hide, or disconnection. An expiry timer clears playback at the known deadline. A retry reauthorizes before fetching. Return state binds to the tab, driver account and Clerk session. D10 reopens the authorized page and focuses the opener or a surviving result. D08 reauthorizes the originating incident before restoring focus.

[Issue #78](https://github.com/alisameh05/RAFIQ/issues/78) · [D10 brief](design/screens/D10-SHAPE.md) · [D11 brief](design/screens/D11-SHAPE.md) · [HTTP range semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.1.2)

### Engineering implementation recorded for Issue #62 Phase 2 (1 Dec 2026)

The entries below record **what the synthetic fixture branch implements** and what still requires an approved contract. They do not settle an open decision, activate a gated integration, or replace the approval evidence named above.

| Topic | Implemented in this branch | Still Pending owner approval |
| --- | --- | --- |
| Wire coercion | Session, sync, device-key and analytics models accept the documented JSON string forms for UUID and timestamp fields while keeping the rest of each model strict. Field validation, owner checks and version checks remain unchanged. | Confirm that this coercion is the published wire contract for hosted clients and generated SDKs. |
| Session list pagination | The fixture defaults to 25 rows, accepts `limit` 1–50, and uses an opaque base64url cursor over the last `(startedAt, sessionId)` pair. The cursor retains the full stored timestamp precision. Pages are newest-first and owner-scoped. D06 requests no date or state filters. | Approve the cursor encoding, default/cap values and stable ordering for hosted pagination before hosted clients depend on it. |
| Device-key routes | `/api/v1/devices/{device_id}/key`, `.../key/unwrap` and `.../key/{key_id}` are served alongside `/api/v1/device-keys*`. Both forms require the authenticated owner and reject a path device ID that differs from the body. | Choose the canonical route family and any deprecation window for external clients. |
| Finalization state | Session responses carry `finalizationKind` (`null` while active, `normal` or `interrupted` after finalization). Interrupted finalization records the recognized time and the last durable observation. Browser mocks may omit the new key during transition. | Confirm the no-durable-observation rule and whether an interrupted end may ever omit `endedAt`. |
| Key custody | Fixture AES-KW wrapping and the synthetic wrap secret are retained for deterministic local tests; raw keys remain memory-only in the browser. | Production per-driver KEK/KMS custody, rotation and hosted recovery are Pending; no production key path is claimed. |
| Encrypted item parents | `retryable` and `permanentlyIneligible` receipts are stored and surfaced for bounded retry and terminal ineligibility. Parents inside opaque `payload` bytes are not inspected by the server. | Decide whether an envelope-level parent reference is required and how it is represented without reading encrypted payloads. |
| Supervised and emergency seams | The simulator implements the D04 countdown, one synthetic attempt per eligible channel and ordered fallback with fresh active-tab authority. Signed synthetic receipts update the owner's D08 delivery evidence. | Approve the supervised motion procedure, confirmation lifetime and final dispatch race behavior before independent live channel qualification. |

The DAT-01 fixture binds registration to the owner and device-authorized session's durable incident, its saved recording revision and category snapshot. A known incident whose observation has not synchronized returns the retryable `incident_pending` code. The fixture uses request memory for in-flight bytes and commits complete media with its outcome under the driver's quota lock. The 250 MB initial and 500 MB public allowances are tracked separately from the device queue. [DAT-01 evidence and hosted qualification](implementation-artifacts/DAT-01-CLIP-EVIDENCE.md)

The proposed wire conventions include UUID and casing choices, individual clip upload admission, HTTP polling defaults, and private media fetch. Confirm these during contract review and update this specification before enabling any gated integration. Ali Sameh retains release approval under the PRD and TRD.
