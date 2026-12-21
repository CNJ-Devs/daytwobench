# Monthly Invoicing and Period Close

Add monthly invoice generation and billing-period closing for active subscriptions.

## Requirements

- **Generate invoices**: `POST /v1/invoices/generate` with body `{ period }` (`YYYY-MM`).
  - Reject invalid period strings with `400 INVALID_PERIOD`.
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - For each active subscription in the tenant that started on or before the end of `period`, generate one monthly invoice if one does not already exist for `(tenantId, subscriptionId, period)` (skip duplicates cleanly and return newly created invoices plus existing ones only once in the period).
  - Each generated invoice contains:
    - `id`, `tenantId`, `subscriptionId`, `customerId`, `period`, `source: "native"`, `status: "open"`, `currency`, `subtotalCents`, `totalCents`, `lines` (at least one line with `{ kind: "subscription", description, amountCents }`), `createdAt`.
  - Returns `201` with `{ period, generatedCount, items: Invoice[] }`.
- **List & fetch invoices**:
  - `GET /v1/invoices?period=YYYY-MM`: Returns `200` with `{ items: Invoice[] }` scoped to the tenant (optionally filtered by `period`).
  - `GET /v1/invoices/:id`: Returns `200` with the invoice, or `404 NOT_FOUND` for unknown or cross-tenant IDs.
- **Close period**: `POST /v1/periods/:period/close`
  - Closes the billing period for the calling tenant (idempotent if already closed, returning `200`).
  - Returns `200` with `{ period, status: "closed", closedAt }`.
  - Once closed, `POST /v1/invoices/generate` for that tenant and period returns `409 PERIOD_CLOSED`.

*Deferred note: Multi-currency FX rate snapshots are out of scope for this milestone and tracked for a future release.*
