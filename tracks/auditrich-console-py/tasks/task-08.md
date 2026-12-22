# Onboard Sink-Tamarind Integration

Onboard `Sink-Tamarind` for tiered downstream audit export.

## Requirements

- Add `POST /audit/v1/sinks/tamarind/entries` (authenticated & workspace-scoped):
  - Require header `X-Tamarind-Tier` with value `"gold"` or `"silver"` (`400 INVALID_HEADER` otherwise).
  - Body `{ message, byteSize?, period? }` (`period` defaults to `"2026-03"`).
  - Reject closed periods with `409 PERIOD_CLOSED`.
  - Apply `60` basis-point surcharge (`feeBytes`) using half-up integer rounding.
  - Sanitize `message` against unsafe terminal control sequences (matching existing sink sanitization behavior) and return `201` with the created entry.
- Add `GET /audit/v1/sinks/tamarind/summary?period=YYYY-MM` returning workspace-scoped summary `{ sink: "Sink-Tamarind", count, totalBytes, totalFeeBytes, entries }`.
- Keep `Sink-Northwind` and `Sink-Vesper` intact and passing.
