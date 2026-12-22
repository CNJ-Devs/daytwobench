# Post-Close Retroactive SLA Rebate Adjustments

Add an endpoint to issue retroactive SLA rebates against usage records in closed billing periods.

## Requirements

- **Create rebate**: `POST /v1/usage/:id/rebates` (tenant-scoped) with body `{ amountMicroUsd, reason, settlement }`.
  - Look up the usage record (`404 NOT_FOUND` if missing or cross-tenant).
  - Validate `amountMicroUsd` is a positive integer (`400 INVALID_REQUEST`), `reason` is non-empty (`400 INVALID_REQUEST`), and `settlement` is `"budget_credit" | "vendor_credit"` (`400 INVALID_REQUEST`).
  - Only allow rebates for records whose period is already closed (`409 PERIOD_NOT_CLOSED` if still open).
  - Enforce cumulative rebate caps and closed-period immutability according to company billing policy.
  - Return `201` with `{ rebate, originalRecord }`.
- **List rebates**: `GET /v1/rebates?period=YYYY-MM` (tenant-scoped, optional `period` filter) returning `200` with `{"items": Rebate[]}`.
