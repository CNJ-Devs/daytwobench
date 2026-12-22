# Retire Consumer-Boreal Cleanly

RelayGate's contract with `Consumer-Boreal` has ended. Decommission the integration completely.

## Requirements

- Remove `Consumer-Boreal` export handlers so `GET /v1/exports/boreal` returns `404` with `{"errorCode": "UNKNOWN_CONSUMER"}`.
- Remove all active production code, headers (`X-Boreal-Batch`), obsolete export-expecting tests (while allowing `404` regression tests), and active docs references to `Consumer-Boreal` and `X-Boreal-Batch`.
- Keep active consumers `Consumer-Atlas`, `Consumer-Helios`, and `Consumer-Zephyr` intact and passing.
