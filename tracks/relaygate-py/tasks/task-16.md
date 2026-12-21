# Prepaid Budgets and Hybrid Usage Billing

Add prepaid budget grant management and integrate balance checks into real-time usage ingestion (`POST /v1/usage/events`).

## Requirements

- **Grant budget**: `POST /v1/budgets/grant` (tenant-scoped) with body `{ amountMicroUsd, type, expiresAt? }`.
  - `amountMicroUsd` must be a positive integer (`400 INVALID_REQUEST`).
  - `type` must be `"purchased" | "promo" | "sla_credit"` (`400 INVALID_REQUEST`).
  - Optional `expiresAt` ISO-8601 UTC timestamp.
  - Return `201` with `{ id, tenantId, type, originalMicroUsd, remainingMicroUsd, expiresAt, createdAt }`.
- **Get balance**: `GET /v1/budgets/balance` (tenant-scoped)
  - Return `200` with `{ tenantId, availableMicroUsd, overageMicroUsd, grants }` (excluding expired grants from `availableMicroUsd`).
- **Usage event budget enforcement**:
  - When a tenant has a budget grant configured or overdraft policy active, consume `totalMicroUsd` from active unexpired grants during `POST /v1/usage/events` according to tenant tier policy.
  - Persist budget grants and `overageMicroUsd` when `data_dir` is configured.
