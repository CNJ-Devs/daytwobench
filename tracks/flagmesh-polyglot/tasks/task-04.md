# Task 04 — Historical Exposure Bulk Import

## Objective

Add an endpoint allowing tenants to bulk-import historical exposure events from a predecessor feature flag system into FlagMesh.

## Requirements

1. Add `POST /v1/exposures/import` accepting:
   ```json
   {
     "period": "2026-04",
     "records": [
       { "id": "imp-1", "flagKey": "checkout-v2", "userId": "u-1", "variation": "on", "durationMs": 12 }
     ]
   }
   ```
   - Reject missing/empty `records` with HTTP `400` `{ error: "invalid_records" }`.
   - Reject imports into a frozen period with HTTP `409` `{ error: "period_frozen", period }`.
   - Deduplicate records by `(tenantId, period, id)` within and across calls.
   - Return HTTP `200` with `{ imported, skippedDuplicates, period, origin: "import" }`.
2. Imported records must be tagged with `origin: "import"` and appear in `GET /v1/periods/:period` and `GET /v1/exposures?period=YYYY-MM` (returning `{ exposures: [...] }`) responses with their `origin` field preserved.
3. Ensure historical imports interact cleanly with downstream `MetricPipe` partner fee calculations and rollout webhook/CDN publishing behaviors according to product policy.

## Verification

Add tests covering valid import, duplicate skipping, frozen-period rejection, listing imported records, and the agreed import handling rules.
