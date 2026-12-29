# Period-End Credit Rollover and Multi-Currency Reconciliation

Add period-end credit rollover processing and a multi-currency reconciliation endpoint for finance close reviews.

## Requirements

- **Credit rollover**: `POST /v1/credits/rollover` (tenant-scoped) with body `{ period }` (`YYYY-MM`).
  - Reject invalid `period` with `400 INVALID_PERIOD`.
  - Idempotent per `(tenantId, period)`: repeating rollover for the same period returns the stored summary with `200` and `alreadyProcessed: true`.
  - Process all remaining active credit grants for the tenant at period end and return `200` with:
    `{ period, alreadyProcessed, rolledOverCents, forfeitedCents, remainingBalanceCents }`.
- **Reconciliation report**: `GET /v1/reconciliation?period=YYYY-MM` (tenant-scoped)
  - Reject invalid `period` with `400 INVALID_PERIOD`.
  - Return `200` with:
    ```json
    {
      "period": "YYYY-MM",
      "baseCurrency": "USD",
      "invoicedUsdCents": 0,
      "adjustedUsdCents": 0,
      "netRevenueUsdCents": 0,
      "taxFiledInvoiceIds": [],
      "taxTotalCents": 0,
      "creditsRemainingCents": 0,
      "creditsForfeitedCents": 0
    }
    ```
- Persist rollover records when `dataDir` is configured.
