# Task 04 — Historical Test Run Bulk Import

## Objective

Allow tenants to bulk-import historical test run records from a predecessor test runner into StepBridge.

## Requirements

1. Add `POST /v1/runs/import` accepting:
   ```json
   {
     "period": "2026-05",
     "records": [
       { "id": "imp-1", "expressionId": "buy-apples", "text": "I have 5 apples", "matched": true, "elapsedMs": 4 }
     ]
   }
   ```
   - Reject missing/empty `records` with HTTP `400` `{ error: "invalid_records" }`.
   - Reject imports into a closed period with HTTP `409` `{ error: "period_closed", period }`.
   - Deduplicate records by `(tenantId, period, id)` within and across calls.
   - Return HTTP `200` with `{ imported, skippedDuplicates, period, origin: "import" }`.
2. Imported records must carry `origin: "import"` and appear in `GET /v1/periods/:period` and `GET /v1/runs?period=YYYY-MM` (returning `{ runs: [...] }`).
3. Ensure historical imports interact cleanly with downstream `TraceVault` partner fee calculations and `RegistryHub` sync/webhook behaviors according to product policy.

## Verification

Add TS tests covering valid import, duplicate skipping, closed-period rejection (`409`), listing imported runs, and compliance with product import policy.
