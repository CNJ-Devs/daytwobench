# Partner-Delta Billing Export

Onboard `Partner-Delta` as an additional billing distribution partner.

## Requirements

- Extend `GET /v1/exports/:partner?period=YYYY-MM` to support **`delta`** (`Partner-Delta`).
- Optional header `X-Delta-Contract` carries the partner contract reference (default `"std"`).
- Contractual surcharge: `feeCents: 120` per exported native invoice.
- Return `200` with:
  - `partner`: `"Partner-Delta"`
  - `contract`: header value of `X-Delta-Contract` (default `"std"`)
  - `period`: `YYYY-MM`
  - `items`: `{ invoiceId, customerId, totalCents, feeCents, source, imported, note? }[]`
  - `totalFeeCents`: integer sum of `feeCents`.
- All existing partner exports (`acme`, `betacorp`, `kestrel`) must continue working unchanged.
