# Retire Partner-Helios Cleanly

`Partner-Helios` is sunsetting. Remove the integration completely without impacting remaining active partners.

## Requirements

- Remove `Partner-Helios` handlers so `POST /corp/v1/partners/helios/dispatch` and `GET /corp/v1/partners/helios/summary` return `404` with `{ errorCode: "UNKNOWN_PARTNER" }`.
- Remove all active production code, headers (`X-Helios-Tier`), obsolete dispatch-expecting tests (while allowing `404` regression tests), and active docs references to `Partner-Helios` and `X-Helios-Tier`.
- Keep active partners **`Partner-Orion`** and **`Partner-Nexus`** fully intact and passing.
