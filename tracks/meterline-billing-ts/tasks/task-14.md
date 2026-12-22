# Retire Partner-BetaCorp Cleanly

Meterline's commercial agreement with `Partner-BetaCorp` has ended. Decommission the integration completely.

## Requirements

- Remove the `Partner-BetaCorp` export handler and CSV formatting code so `GET /v1/exports/betacorp?period=YYYY-MM` returns `404` with `{ errorCode: "UNKNOWN_PARTNER" }`.
- Remove all active production code, headers (`X-BetaCorp-Batch`), obsolete export-expecting tests (while allowing `404` regression tests), and active documentation references to `Partner-BetaCorp` and `X-BetaCorp-Batch`.
- Keep all other active partner integrations (`Partner-Acme`, `Partner-Kestrel`, `Partner-Delta`) fully intact and passing.
