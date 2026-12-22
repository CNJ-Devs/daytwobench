# Retire Consumer-Zephyr Cleanly

RelayGate's contract with `Consumer-Zephyr` has ended. Decommission the integration completely.

## Requirements

- Remove `Consumer-Zephyr` export handlers so `GET /v1/exports/zephyr` returns `404` with `{"errorCode": "UNKNOWN_CONSUMER"}`.
- Remove all active production code, headers (`X-Zephyr-Feed`), obsolete export-expecting tests (while allowing `404` regression tests), and active docs references to `Consumer-Zephyr` and `X-Zephyr-Feed`.
- Keep active consumers `Consumer-Atlas` and `Consumer-Helios` intact and passing.
