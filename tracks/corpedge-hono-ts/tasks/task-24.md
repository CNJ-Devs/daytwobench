# Compliance Audit Snapshot Export with Canonical Checksum

Provide a deterministic compliance snapshot for a tenant's billing period so external auditors can independently verify every gateway calculation.

## Requirements

- Add `GET /corp/v1/audit/snapshot?period=YYYY-MM` (authenticated & tenant-scoped).
  - Reject missing/invalid `period` with `400 INVALID_PERIOD`.
  - Assemble a canonical, deterministically sorted `payload` containing:
    - `period`: `YYYY-MM`
    - `tenantId`: caller tenant ID
    - `dispatches`: all tenant dispatches and backfills in `period`, sorted ascending by `id`
    - `reversals`: all reversals linked to those dispatches, sorted ascending by `id`
    - `settlements`: ledger settlement batch records in `period`, sorted ascending by `batchId`
    - `partners`: summary object keyed strictly by currently active partner slugs (`orion` and `nexus`) containing `{ partner, count, totalFeeMinor }`
    - `quotaRollover`: rollover summary for `period` (or `null` if not processed)
  - Compute `checksum`: lowercase hex SHA-256 of canonical JSON serialization of `payload` (object keys sorted recursively, skipping `undefined`, no whitespace).
  - Return `200` with `{ payload, checksum }`.
- Repeated calls for an unchanged period must produce the exact same `checksum`.
