# LegacyIAM Revocation Webhook Ingestion

Listen for asynchronous revocation notifications from `LegacyIAM` so compromised subjects are blocked immediately.

## Requirements

- Add public endpoint `POST /corp/v1/webhooks/iam` (no `Authorization` or `X-Corp-Tenant` required).
  - Verify `X-IAM-Signature` against `legacyIam.webhookSecret` using the exact request body (`rawBody` when provided). Reject missing or invalid signatures with `401` and `{ errorCode: "INVALID_SIGNATURE" }`.
  - Deduplicate repeated `eventId` deliveries, returning `200` with `{ accepted: true, duplicate: true }`.
  - Track monotonic `revocationVersion` per subject `sub` so stale out-of-order events with lower `revocationVersion` never overwrite a newer revocation state (e.g., an old `"token.reinstated"` event must not un-revoke a subject revoked at a higher version).
  - When `action === "token.revoked"`, mark the subject revoked so subsequent authenticated requests for that `sub` return `401` with `{ errorCode: "TOKEN_REVOKED" }`.
  - When `action === "token.reinstated"` with a strictly newer or equal version, clear the revocation for that `sub`.
  - Return `200` with `{ accepted: true, duplicate: false }` for newly processed events.
