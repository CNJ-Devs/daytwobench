# Retire Sink-Tamarind Cleanly

AuditRich's contract with `Sink-Tamarind` has ended. Decommission the integration completely.

## Requirements

- Remove `Sink-Tamarind` handlers so `POST /audit/v1/sinks/tamarind/entries` and `GET /audit/v1/sinks/tamarind/summary` return `404` with `{"errorCode": "UNKNOWN_SINK"}`.
- Remove all active production code, headers (`X-Tamarind-Tier`), obsolete sink-expecting tests (while allowing `404` regression tests), and active docs references to `Sink-Tamarind` and `X-Tamarind-Tier`.
- Keep active sinks `Sink-Northwind` and `Sink-Solstice` intact and passing.
