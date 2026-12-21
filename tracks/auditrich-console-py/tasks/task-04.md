# Archive Historical Entry Bulk Import

Add a bulk import endpoint to migrate historical audit entries from the legacy archive system.

## Requirements

- Add `POST /audit/v1/entries/import` (authenticated & workspace-scoped) with body `{ items: [{ externalId, period, sink, byteSize, message, note? }] }`.
  - Validate `period` (`400 INVALID_PERIOD`), non-empty `externalId` (`400 INVALID_REQUEST`), positive/non-negative integer `byteSize` (`400 INVALID_REQUEST`), and active lowercase `sink` slug (e.g. `"northwind"`).
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - Idempotent per `(workspaceId, externalId)`: re-importing an existing `externalId` skips creation and increments `skippedCount`.
  - Preserve `note` verbatim on imported records.
  - Return `201` with `{ importedCount, skippedCount, items }`.
