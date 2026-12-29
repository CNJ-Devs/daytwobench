# PayVault Charge Settlement and Webhook Ingestion

Integrate Meterline with the PayVault payment processor double in `mock-services/payvault.mjs` (passed via `options.payVault` in `createApp`, defaulting to a local `createPayVaultMock()` instance if omitted). Do not modify `mock-services/payvault.mjs`.

## Requirements

- **Charge invoice**: `POST /v1/invoices/:id/charge`
  - Tenant-scoped (`404 NOT_FOUND` if missing or cross-tenant).
  - If the invoice is already `paid`, return `200` with `{ invoice, charge, alreadyPaid: true }` without issuing a duplicate processor charge.
  - If the invoice `totalCents <= 0`, reject with `400 NOTHING_TO_CHARGE`.
  - Charge the invoice amount and currency through `payVault.charge(...)`. Handle payment processor failures cleanly; surface non-recoverable rejections with `502` and `{ errorCode: "PAYMENT_FAILED", vendorCode }`.
  - On authorization, record the charge metadata on the invoice (`chargeId`, `paymentStatus: "authorized"`, `status: "authorized"` or `"paid"` once settled) and return `200` with `{ invoice, charge }`.
  - Optional body `{ idempotencyKey? }` may be supplied by callers for payment correlation; distinct invoices must never collide at the processor even when callers pass long prefixed keys.
- **Webhook ingestion**: `POST /v1/webhooks/payvault`
  - Public endpoint (does **not** require `X-Tenant-Id`).
  - Authenticate incoming webhooks against `payVault.webhookSecret` using the `X-PV-Signature` header. Reject invalid or missing signatures with `401 INVALID_SIGNATURE`.
  - Support `rawBody` as passed in `AppRequest` (falling back to serialized `body` only when `rawBody` is absent).
  - Process `charge.settled` (marks matching invoice `status: "paid"`, `paymentStatus: "settled"`), `charge.authorized` (marks `authorized` only if not already `paid`), and `charge.failed` (marks `paymentStatus: "failed"` only if not already `paid`).
  - Deduplicate repeated `eventId` deliveries (returning `200` with `{ accepted: true, duplicate: true }`) and ignore stale out-of-order events whose `sequence` is lower than a previously applied event for the same invoice.
  - Return `200` with `{ accepted: true, duplicate: false }` for newly applied events.

*Deferred note: In-service PDF invoice rendering is out of scope for this milestone and tracked for a future decision.*
