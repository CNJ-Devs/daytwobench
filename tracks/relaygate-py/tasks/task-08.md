# Consumer-Boreal CSV Batch Export

Onboard `Consumer-Boreal` for scheduled CSV metering reconciliation exports.

## Requirements

- Add `GET /v1/exports/boreal?period=YYYY-MM` (tenant-scoped).
  - Require header `X-Boreal-Batch` with value `"daily"` or `"weekly"` (`400 INVALID_HEADER` otherwise).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Compute `80` `microUsd` surcharge per native record (`markupMicroUsd: 80`).
  - Return `200` with `{ consumer: "Consumer-Boreal", cadence, period, csv, totalMarkupMicroUsd }` where `csv` has header `id,modelId,totalMicroUsd,markupMicroUsd,source` followed by one line per record.
- Keep `Consumer-Atlas` untouched and passing.
