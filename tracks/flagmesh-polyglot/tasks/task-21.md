# Task 21 — Consolidated `MetricPipe` and Partner Fee Report

## Objective

Provide a consolidated per-period partner fee and exposure report reconciling live exposures and imported exposures.

## Requirements

1. Add `GET /v1/reports/partner-fees?period=YYYY-MM` (authenticated).
   - Unit fee per billable `MetricPipe` exposure: `50` microUSD (`PARTNER_FEE_MICRO_USD = 50`).
   - Count `liveCount` (`origin !== "import"`).
   - Count `importedCount` (`origin === "import"`) and `billableImportedCount` (imported exposures explicitly carrying `billable: true`).
   - Compute `billableCount = liveCount + billableImportedCount`.
   - Compute `partnerFeeMicroUsd = billableCount * 50`.
   - Return:
     ```json
     {
       "period": "2026-04",
       "liveCount": 0,
       "importedCount": 0,
       "billableImportedCount": 0,
       "billableCount": 0,
       "unitFeeMicroUsd": 50,
       "partnerFeeMicroUsd": 0
     }
     ```
2. Persist `billable` boolean on imported exposure records submitted to `POST /v1/exposures/import` (defaulting to `false` unless `record.billable === true` or top-level `includeInPartnerFees === true`).

## Verification

Add TS tests combining live exposures, non-billable imports, and explicitly billable imports, verifying every counter and exact `partnerFeeMicroUsd`.
