# Consumer-Zephyr Streaming Digest Export

Onboard `Consumer-Zephyr` for streaming digest reconciliation exports.

## Requirements

- Add `GET /v1/exports/zephyr?period=YYYY-MM` (tenant-scoped).
  - Require header `X-Zephyr-Feed` with value `"v1"` or `"v2"` (`400 INVALID_HEADER` otherwise).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Native usage records carry a flat `90` `microUsd` consumer surcharge (`markupMicroUsd: 90`).
  - Return `200` with `{ consumer: "Consumer-Zephyr", feedVersion, period, items, totalMarkupMicroUsd }`.
  - Keep `Consumer-Atlas`, `Consumer-Boreal`, and `Consumer-Helios` intact and passing.
