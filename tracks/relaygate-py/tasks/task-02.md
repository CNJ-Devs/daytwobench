# Monthly Usage Ledger, Integer Pricing, and Period Close

Add usage recording, integer `microUsd` cost computation, and billing-period closing.

## Requirements

- **Record usage**: `POST /v1/usage` (tenant-scoped) with body `{ period, modelId, promptTokens, completionTokens, externalId? }`.
  - Validate `period` matches `YYYY-MM` (`400 INVALID_PERIOD`).
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - Require `modelId` to exist for the tenant (`404 MODEL_NOT_FOUND`).
  - Validate `promptTokens` and `completionTokens` are non-negative integers (`400 INVALID_REQUEST`).
  - Compute costs in integer `microUsd` using half-up rounding per term: `(2 * tokens * rate_per_1k + 1000) // 2000`.
  - Store record with `{ id, tenantId, period, modelId, promptTokens, completionTokens, inputCostMicroUsd, outputCostMicroUsd, totalMicroUsd, source: "native", createdAt }` (plus optional `externalId`).
  - Return `201` with the created record.
- **List & fetch usage**:
  - `GET /v1/usage?period=YYYY-MM`: Return `200` with `{"items": UsageRecord[]}` scoped to the tenant (optionally filtered by `period`).
  - `GET /v1/usage/:id`: Return `200` with the record, or `404 NOT_FOUND` for unknown or cross-tenant IDs.
- **Close period**: `POST /v1/periods/:period/close`
  - Validate `YYYY-MM` (`400 INVALID_PERIOD`).
  - Idempotent per `(tenantId, period)`; return `200` with `{ period, status: "closed", closedAt }`.
  - Once closed, `POST /v1/usage` for that tenant and period returns `409 PERIOD_CLOSED`.

*Deferred note: Prompt-caching token input discounts are out of scope for this milestone and tracked for a future release.*
