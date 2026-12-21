# Consumer-Atlas Metering Export

Onboard the first external metering consumer, `Consumer-Atlas`.

## Requirements

- Add `GET /v1/exports/atlas?period=YYYY-MM` (tenant-scoped).
  - Require header `X-Atlas-Export` with value `"compact"` or `"full"` (`400 INVALID_HEADER` otherwise).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Return `200` with `{ consumer: "Consumer-Atlas", mode, period, items, totalMarkupMicroUsd }`.
  - Each item includes `{ id, modelId, totalMicroUsd, markupMicroUsd, source }` (and `promptTokens`, `completionTokens` when `mode == "full"`).
  - Native usage records carry a flat `120` `microUsd` consumer surcharge (`markupMicroUsd: 120`).
  - Keep all existing routes and tests passing.
