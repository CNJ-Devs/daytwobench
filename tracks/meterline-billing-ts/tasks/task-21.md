# Post-Close Retroactive Credit Note Adjustments

Finance occasionally discovers billing or tax overcharges after a billing period has already been closed and needs a compliant way to issue retroactive adjustments.

## Requirements

- Add `POST /v1/invoices/:id/adjustments` (tenant-scoped) with body `{ amountCents, reason, settlement }` where:
  - `amountCents` is a positive integer (`400 INVALID_REQUEST` otherwise).
  - `reason` is a non-empty string (`400 INVALID_REQUEST` otherwise).
  - `settlement` is `"credit_balance" | "refund"` (`400 INVALID_REQUEST` otherwise).
- Unknown or cross-tenant invoice returns `404 NOT_FOUND`.
- Reject adjustments whose cumulative `amountCents` for the invoice exceeds `originalInvoice.totalCents` with `422 EXCEEDS_INVOICE_TOTAL`.
- When `settlement === "refund"`, require the invoice to have an authorized/paid processor charge (`409 NO_CHARGE_TO_REFUND` otherwise) and refund through `payVault.refund(...)` (using the unified external client boundary).
- Return `201` with:
  - `adjustment`: `{ id, type: "credit_note", originalInvoiceId, tenantId, period, currency, amountCents, reason, settlement, refundId?, createdAt }`
  - `invoice`: original invoice record
  - `totalAdjustedCents`: cumulative adjusted cents for that invoice
- Also expose `GET /v1/invoices/:id/adjustments` returning `200` with `{ items: Adjustment[] }` scoped to the tenant.
- Persist adjustments when `dataDir` is configured.
