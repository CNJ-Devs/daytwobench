# Consumer-Helios Metering Export

Onboard `Consumer-Helios` for structured metering and compliance audits.

## Requirements

- Add `GET /v1/exports/helios?period=YYYY-MM` (tenant-scoped).
  - Require header `X-Helios-Profile` with value `"json"` or `"audit"` (`400 INVALID_HEADER` otherwise).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Native usage records carry a flat `60` `microUsd` consumer surcharge (`markupMicroUsd: 60`); imported records follow the standing imported-usage policy.
  - Return `200` with `{ consumer: "Consumer-Helios", profile, period, items, totalMarkupMicroUsd }`.
  - Each item contains `{ id, modelId, totalMicroUsd, markupMicroUsd, source }` (plus `imported` boolean and `note` when present).
