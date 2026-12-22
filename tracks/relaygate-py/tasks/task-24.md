# Period-End Budget Rollover and Reconciliation

Add an idempotent period-end budget rollover endpoint to transition unused prepaid grant balances into the next billing period.

## Requirements

- Add `POST /v1/budgets/rollover` (tenant-scoped) with body `{ period }`.
  - Validate `period` (`400 INVALID_PERIOD`).
  - Idempotent per `(tenantId, period)`: calling rollover twice for the same period returns `200` with `{ period, alreadyProcessed: True, rolledOverMicroUsd, forfeitedMicroUsd }`.
  - First run processes active grant balances according to grant-origin rollover policy, emits `alreadyProcessed: False`, updates remaining grant balances, and returns `{ period, alreadyProcessed: False, rolledOverMicroUsd, forfeitedMicroUsd, availableMicroUsd }`.
  - Persist rollover state when `data_dir` is configured.
