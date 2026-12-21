# Multi-Currency FX Snapshots

Enterprise customers operate in `USD`, `EUR`, and `GBP` and require audit-stable USD conversion snapshots on generated invoices (realizing the previously deferred multi-currency FX scope).

## Requirements

- **FX rate management**: `POST /v1/fx/rates` (tenant-scoped) with body `{ currency, rateToUsdMicros, rateDate }` (`currency` in `"EUR" | "GBP"`, positive integer `rateToUsdMicros` where `1_000_000` equals `1.000000 USD`, valid `YYYY-MM-DD` `rateDate`).
  - `USD` always uses implicit `rateToUsdMicros = 1_000_000` (`POST /v1/fx/rates` for `"USD"` returns `400 INVALID_REQUEST`).
  - Stores/updates the latest rate for `(tenantId, currency)` and returns `201` with `{ currency, rateToUsdMicros, rateDate }`.
- **Invoice FX snapshot**:
  - When `POST /v1/invoices/generate` creates an invoice in `"EUR"` or `"GBP"`, require an FX rate to be configured for `(tenantId, currency)` — otherwise reject with `422` and `{ errorCode: "FX_RATE_MISSING", currency }`.
  - Attach an immutable `fxSnapshot` object to every newly generated native invoice:
    ```json
    {
      "currency": "EUR",
      "baseCurrency": "USD",
      "rateToUsdMicros": 1085000,
      "usdTotalCents": 10850,
      "rateDate": "2026-03-01"
    }
    ```
  - Compute `usdTotalCents` from `totalCents` using half-up integer rounding: `Math.floor((2 * totalCents * rateToUsdMicros + 1_000_000) / 2_000_000)`.
  - Updating an FX rate later must **never** alter `fxSnapshot` on previously generated invoices.
- Persist FX rates when `dataDir` is configured.
