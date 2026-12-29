# Legacy Invoice Bulk Import

Support importing historical invoices migrated from customers' previous billing systems.

## Requirements

- Add `POST /v1/invoices/import` (tenant-scoped) with body `{ items: ImportItem[] }`, where each item has `{ externalId, customerId, period, totalCents, currency?, note? }`.
  - Reject empty/non-array `items` with `400 INVALID_REQUEST`.
  - Reject items missing `externalId`, `customerId`, valid `period` (`YYYY-MM`), or non-negative integer `totalCents` with `400 INVALID_REQUEST`.
  - Deduplicate idempotently per `(tenantId, externalId)`: already-imported records are skipped cleanly rather than duplicated.
  - Store each imported invoice with `source: "imported"`, `imported: true`, `status: "paid"`, `currency` (default `"USD"`), `subtotalCents: totalCents`, `totalCents`, and `note` preserved verbatim (default `""`).
  - Return `201` with `{ importedCount, skippedCount, items: Invoice[] }` containing the newly created invoices.
- Imported invoices appear in `GET /v1/invoices` and partner exports alongside native invoices, with `source: "imported"`, `imported: true`, and `note` intact.
