# Legacy Gateway Usage Bulk Import

Add a bulk import endpoint to migrate historical usage records from our predecessor gateway.

## Requirements

- Add `POST /v1/usage/import` (tenant-scoped) with body `{ items: [{ externalId, period, modelId, promptTokens, completionTokens, totalMicroUsd, note? }] }`.
  - Validate `period` (`400 INVALID_PERIOD`), non-empty `externalId` (`400 INVALID_REQUEST`), and non-negative integers for tokens and `totalMicroUsd` (`400 INVALID_REQUEST`).
  - Reject items targeting a closed period with `409 PERIOD_CLOSED`.
  - Imports are idempotent per `(tenantId, externalId)`: re-submitting an existing `externalId` skips creation and increments `skippedCount`.
  - Preserve `note` verbatim on each imported record.
  - Return `201` with `{ importedCount, skippedCount, items }`.
