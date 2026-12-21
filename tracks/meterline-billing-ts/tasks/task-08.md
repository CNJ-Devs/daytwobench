# Partner-BetaCorp CSV Remittance Export

Onboard `Partner-BetaCorp` as a second remittance export partner using a flat CSV format.

## Requirements

- Extend `GET /v1/exports/:partner?period=YYYY-MM` to support **`betacorp`** (`Partner-BetaCorp`).
- Optional header `X-BetaCorp-Batch` identifies the partner batch label (default `"default"`).
- Contractual surcharge: `feeCents: 200` per exported native invoice.
- Return `200` with response header `Content-Type: text/csv; charset=utf-8` and a CSV body:
  - Header row: `partner,batch,invoice_id,customer_id,amount_cents,fee_cents,currency`
  - One row per invoice in the tenant's requested period (`partner` column is `"Partner-BetaCorp"`).
- Existing `Partner-Acme` export behavior must remain unchanged.
