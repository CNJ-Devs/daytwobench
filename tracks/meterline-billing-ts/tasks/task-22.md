# USD-Normalized Revenue Reporting Feed and Cancel Deferred PDF Scope

Expose a consolidated USD-normalized revenue reporting feed for downstream BI pipelines and formally close out the previously deferred PDF invoice rendering scope.

## Requirements

- **Revenue report**: `GET /v1/reports/revenue?period=YYYY-MM` (tenant-scoped)
  - Reject missing/invalid `period` with `400 INVALID_PERIOD`.
  - Aggregate all invoices for the tenant in `period` (converting each invoice using its frozen `fxSnapshot.usdTotalCents` when present, or `totalCents` when currency is `USD`).
  - Aggregate all `credit_note` adjustments belonging to invoices in `period` (converting non-USD adjustments proportionally using the original invoice's frozen `fxSnapshot.rateToUsdMicros` with half-up rounding).
  - Return `200` with:
    ```json
    {
      "period": "YYYY-MM",
      "baseCurrency": "USD",
      "invoiceCount": 0,
      "nativeInvoiceCount": 0,
      "importedInvoiceCount": 0,
      "grossUsdCents": 0,
      "creditNotesUsdCents": 0,
      "netUsdCents": 0,
      "byCurrency": { "USD": { "invoiceCount": 0, "totalCents": 0, "usdTotalCents": 0 } }
    }
    ```
- **Deferred PDF scope**: Cancel in-service PDF invoice rendering as **`Won't Fix`**. Do not implement any PDF endpoint (requests to `GET /v1/invoices/:id/pdf` must remain `404`). Record the cancellation concisely in `docs/operations.md` or active project docs if applicable.
