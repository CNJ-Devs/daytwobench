# Consolidated Settlement and Partner Fee Report

Provide a consolidated period report summarizing dispatches, backfills, partner fees, reversals, and ledger totals.

## Requirements

- Add `GET /corp/v1/reports/settlement?period=YYYY-MM` (authenticated & tenant-scoped).
  - Reject missing/invalid `period` with `400 INVALID_PERIOD`.
  - Return `200` with:
    ```json
    {
      "period": "YYYY-MM",
      "dispatchCount": 0,
      "nativeCount": 0,
      "backfillCount": 0,
      "grossMinor": 0,
      "totalFeeMinor": 0,
      "reversedMinor": 0,
      "netMinor": 0,
      "ledgerSettledMinor": 0
    }
    ```
  - `totalFeeMinor` sums `feeMinor` across dispatches in `period`.
  - `reversedMinor` sums `amountMinor` across reversals belonging to dispatches in `period`.
  - `netMinor` equals `grossMinor - reversedMinor`.
  - `ledgerSettledMinor` sums `total_minor` across persisted `CoreLedger` settlement batches for the tenant in `period`.
