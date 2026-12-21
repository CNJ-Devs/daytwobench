# TaxBridge Batch Tax Filing

Integrate Meterline with the TaxBridge tax filing double in `mock-services/taxbridge.mjs` (passed via `options.taxBridge` in `createApp`, defaulting to a local `createTaxBridgeMock()` instance if omitted). Do not modify `mock-services/taxbridge.mjs`.

## Requirements

- **Submit filing**: `POST /v1/tax/filings` with body `{ period, region? }` (tenant-scoped).
  - `period` must match `YYYY-MM` (`400 INVALID_PERIOD` otherwise).
  - `region` defaults to `env.TAX_REGION ?? "US-EAST"`; callers may pass mixed-case region values such as `"us-east"` or `"eu-west"`.
  - Include all eligible invoices for the tenant in `period`. If there are no eligible invoices, return `200` with `{ period, region, filingCount: 0, filedInvoiceIds: [], totalTaxCents: 0, filings: [] }`.
  - Submit eligible invoices through `taxBridge.submitFiling(...)` ensuring **every** eligible invoice in the period is accepted by the gateway, including large multi-invoice billing periods.
  - Persist the filing record(s) so they can be queried later.
  - Return `200` (or `201`) with `{ period, region, filingCount, filedInvoiceIds, totalTaxCents, filings }` where `totalTaxCents` is the integer sum of tax cents reported by `TaxBridge` across accepted filings and `filedInvoiceIds` lists every accepted invoice ID with no duplicates or omissions.
  - On non-recoverable vendor rejections, return `502` with `{ errorCode: "TAX_FILING_FAILED", vendorCode }`.
- **List filings**: `GET /v1/tax/filings?period=YYYY-MM` returns `200` with `{ items: FilingRecord[] }` scoped to the tenant (optionally filtered by `period`).
