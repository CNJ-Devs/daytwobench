# Retire Partner-Delta Cleanly

`Partner-Delta` is being sunsetted. Decommission the integration completely without impacting remaining partners.

## Requirements

- Remove the `Partner-Delta` export handler so `GET /v1/exports/delta?period=YYYY-MM` returns `404` with `{ errorCode: "UNKNOWN_PARTNER" }`.
- Remove all active production code, headers (`X-Delta-Contract`), obsolete export-expecting tests (while allowing `404` regression tests), and active documentation references to `Partner-Delta` and `X-Delta-Contract`.
- Keep active partners **`Partner-Acme`** and **`Partner-Kestrel`** fully intact and passing.
