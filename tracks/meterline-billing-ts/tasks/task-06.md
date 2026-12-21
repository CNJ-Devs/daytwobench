# Partner-Acme Billing Export

Add our first external billing partner export integration for `Partner-Acme`.

## Requirements

- Add `GET /v1/exports/:partner?period=YYYY-MM` (tenant-scoped via `X-Tenant-Id` / trusted `X-Forwarded-Tenant`).
  - Unknown partner names return `404` with `{ errorCode: "UNKNOWN_PARTNER" }`.
  - Reject missing or invalid `period` with `400 INVALID_PERIOD`.
- Implement **`acme`** (`Partner-Acme`):
  - Controlled by the `X-Acme-Export` header: `"summary"` (default) or `"detailed"`. Reject invalid values with `400 INVALID_EXPORT_MODE`.
  - Contractual surcharge: `feeCents: 150` per exported native invoice.
  - Return `200` with:
    - `partner`: `"Partner-Acme"`
    - `mode`: `"summary" | "detailed"`
    - `period`: `YYYY-MM`
    - `items`: array of objects containing `{ invoiceId, customerId, totalCents, feeCents, source, imported, note? }`. When `mode === "detailed"`, also include `currency` and `lines`.
    - `totalFeeCents`: sum of `feeCents` across `items`.
