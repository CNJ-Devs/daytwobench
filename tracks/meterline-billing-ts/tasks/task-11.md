# Partner-Kestrel Billing Export

Onboard `Partner-Kestrel` as an enterprise analytics partner export.

## Requirements

- Extend `GET /v1/exports/:partner?period=YYYY-MM` to support **`kestrel`** (`Partner-Kestrel`).
- Controlled by the `X-Kestrel-Mode` header: `"compact"` (default) or `"full"`. Reject invalid values with `400 INVALID_EXPORT_MODE`.
- Contractual surcharge: `feeCents: 75` per exported native invoice.
- Return `200` with:
  - `partner`: `"Partner-Kestrel"`
  - `mode`: `"compact" | "full"`
  - `period`: `YYYY-MM`
  - `items`: `{ invoiceId, totalCents, feeCents, source, imported, note? }[]` (in `"full"` mode also include `customerId`, `currency`, and `status`).
  - `totalFeeCents`: integer sum of `feeCents`.
- Existing `Partner-Acme` and `Partner-BetaCorp` exports must continue working unchanged.
