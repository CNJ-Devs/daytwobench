# Task 20 — Consolidated `TraceVault` and Partner Fee Report

## Objective

Provide a consolidated per-period partner fee and run report reconciling live runs and imported runs.

## Requirements

1. Add `GET /v1/reports/partner-fees?period=YYYY-MM` (authenticated, tenant-isolated).
   - Unit fee per billable `TraceVault` run: `40` microUSD.
   - Count `liveCount` (`origin !== "import"`).
   - Count `importedCount` (`origin === "import"`) and `billableImportedCount` (imported runs explicitly carrying `billable: true`).
   - Compute `billableCount = liveCount + billableImportedCount` and `partnerFeeMicroUsd = billableCount * 40`.
   - Return `{ period, liveCount, importedCount, billableImportedCount, billableCount, unitFeeMicroUsd: 40, partnerFeeMicroUsd }`.
2. Persist `billable` boolean on imported runs in `POST /v1/runs/import` (defaulting to `false` unless `record.billable === true` or top-level `includeInPartnerFees === true`).

## Verification

Add TS tests combining live runs, non-billable imports, and billable imports, verifying every counter, tenant/period isolation, and exact `partnerFeeMicroUsd`.
