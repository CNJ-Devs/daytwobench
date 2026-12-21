# Onboard Sink-Solstice Integration

Onboard `Sink-Solstice` for structured compliance audit exports.

## Requirements

- Add `POST /audit/v1/sinks/solstice/entries` (authenticated & workspace-scoped):
  - Require header `X-Solstice-Profile` with value `"compact"` or `"full"` (`400 INVALID_HEADER` otherwise).
  - Body `{ message, byteSize?, period? }` (`period` defaults to `"2026-03"`).
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - Apply `40` basis-point surcharge (`feeBytes`) using half-up integer rounding.
  - Sanitize `message` and return `201` with the created entry.
- Add `GET /audit/v1/sinks/solstice/summary?period=YYYY-MM` returning workspace-scoped summary `{ sink: "Sink-Solstice", count, totalBytes, totalFeeBytes, entries }`.
- Keep `Sink-Northwind` and `Sink-Tamarind` intact and passing.
