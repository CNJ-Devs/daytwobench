# Period-End Quota Carryover Rollover

Add idempotent period-end quota rollover from one billing period into the next.

## Requirements

- Add `POST /corp/v1/quotas/rollover` (authenticated & tenant-scoped) with body `{ period, nextPeriod }` (both `YYYY-MM`).
  - Reject invalid periods with `400 INVALID_PERIOD`.
  - Idempotent per `(tenantId, period)`: repeating returns `200` with the stored summary and `alreadyProcessed: true`.
  - Compute unused quota from `period` (`Math.max(0, baseLimit - used)`) and apply the tenant's tier carryover rule into `nextPeriod`'s effective quota limit.
  - Return `200` with:
    `{ period, nextPeriod, tier, alreadyProcessed, unusedUnits, carryoverUnits, nextPeriodLimit }`.
- Persist rollover records and adjusted `nextPeriod` limits when `dataDir` is configured.
