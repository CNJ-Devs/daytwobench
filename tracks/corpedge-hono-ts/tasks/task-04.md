# Internal Backfill Dispatch Import

Operations needs to import historical partner dispatch records migrated from an older internal gateway.

## Requirements

- Add `POST /corp/v1/dispatches/backfill` (authenticated & tenant-scoped) with body `{ items: BackfillItem[] }`, where each item has `{ externalId, partner, period, amountMinor, note? }` (`partner` is the lowercase partner slug matching `/corp/v1/partners/:slug/...`, such as `"orion"` or `"vanguard"`).
  - Reject empty/non-array `items` or invalid fields (`externalId`, `partner`, `YYYY-MM` `period`, positive integer `amountMinor`) with `400 INVALID_REQUEST`.
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - Deduplicate idempotently per `(tenantId, externalId)`: already-imported records are skipped without duplicating.
  - Store each record with `origin: "internal_backfill"`, `backfill: true`, `note` preserved verbatim (default `""`), and include it in matching partner summaries (`/corp/v1/partners/:slug/summary`).
  - Return `201` with `{ importedCount, skippedCount, items: DispatchRecord[] }`.
