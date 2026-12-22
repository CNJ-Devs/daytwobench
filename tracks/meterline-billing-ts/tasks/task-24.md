# Compliance Audit Replay Export with Canonical Checksum

Provide a deterministic compliance audit replay snapshot covering a tenant's billing period so external auditors can independently verify every calculation.

## Requirements

- Add `GET /v1/audit/replay?period=YYYY-MM` (tenant-scoped).
  - Reject missing/invalid `period` with `400 INVALID_PERIOD`.
  - Assemble a canonical, deterministically sorted snapshot `payload` containing:
    - `period`: `YYYY-MM`
    - `tenantId`: caller tenant ID
    - `invoices`: all tenant invoices in `period`, sorted ascending by `id`, preserving `source`, `imported`, `currency`, `totalCents`, and frozen `fxSnapshot` (when present)
    - `adjustments`: all `credit_note` adjustments linked to those invoices, sorted ascending by `id`
    - `taxFilings`: tax filing records for `period` (containing only eligible native invoice IDs), sorted ascending by `filingId`
    - `partners`: summary object keyed strictly by currently active partner slugs (`acme` and `kestrel`) containing `{ partner, totalFeeCents, invoiceCount }` reflecting applicable surcharge exemptions
    - `credits`: `{ remainingBalanceCents, forfeitedCents }`
  - Compute `checksum`: lowercase hex SHA-256 of canonical JSON serialization of `payload` (object keys sorted recursively, no whitespace).
  - Return `200` with `{ payload, checksum }`.
- Repeated calls for the same unchanged period must return the exact same `checksum`.
