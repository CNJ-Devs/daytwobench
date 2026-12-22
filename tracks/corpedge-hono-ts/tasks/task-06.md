# CoreLedger Batch Settlement Integration

Integrate CorpEdge with the CoreLedger settlement double in `mock-services/core-ledger.mjs` (passed via `options.coreLedger` in `createCorpApp`, defaulting to `createCoreLedgerMock()`). Do not modify `mock-services/core-ledger.mjs`.

## Requirements

- **Settle period dispatches**: `POST /corp/v1/ledger/settle` (authenticated & tenant-scoped) with body `{ period, ledgerKey? }` (`YYYY-MM`).
  - Reject invalid `period` with `400 INVALID_PERIOD` and closed periods with `409 PERIOD_CLOSED`.
  - Collect all eligible dispatch records for the tenant in `period`. If none are eligible, return `200` with `{ period, batchCount: 0, settledDispatchIds: [], totalMinor: 0, batches: [] }`.
  - Submit eligible dispatches via `coreLedger.postEntries(...)` ensuring **every** eligible dispatch is accepted by the gateway regardless of period batch size, and ensuring distinct settlement calls with long shared-prefix `ledgerKey` values never collide.
  - Surface non-recoverable ledger errors with `502` and `{ errorCode: "LEDGER_POST_FAILED", vendorCode }`.
  - Persist settlement batch record(s) and return `201` (or `200`) with `{ period, batchCount, settledDispatchIds, totalMinor, batches }`.
- **List settlements**: `GET /corp/v1/ledger/settlements?period=YYYY-MM` returns `200` with `{ items: SettlementRecord[] }` scoped to the tenant (optionally filtered by `period`).

*Deferred note: Automated SFTP CSV drop export for settlements is out of scope for this milestone and deferred for a future product decision.*
