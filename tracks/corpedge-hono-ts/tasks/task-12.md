# Unified Dispatch Listing and Partner Summary Lookup

Give internal dashboards a single API to query tenant dispatches and look up any partner summary dynamically.

## Requirements

- `GET /corp/v1/dispatches?period=YYYY-MM` (authenticated & tenant-scoped): Returns `200` with `{ items: DispatchRecord[] }` containing all dispatches and backfills belonging to the tenant (optionally filtered by `period`).
- `GET /corp/v1/dispatches/:id` (authenticated & tenant-scoped): Returns `200` with the matching dispatch record, or `404 NOT_FOUND` if missing or owned by another tenant.
- `GET /corp/v1/partners/:slug/summary?period=YYYY-MM` (authenticated & tenant-scoped): Dispatches to active partner slugs and returns `404` with `{ errorCode: "UNKNOWN_PARTNER" }` for unknown or retired slugs.
