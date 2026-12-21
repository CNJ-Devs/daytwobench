# Retire Sink-Vesper Cleanly and Fix Compat-Policy Drift

AuditRich's contract with `Sink-Vesper` has ended. Decommission the sink completely and reconcile the compatibility policy document.

## Requirements

- Remove `Sink-Vesper` handlers so `POST /audit/v1/sinks/vesper/entries` and `GET /audit/v1/sinks/vesper/summary` return `404` with `{"errorCode": "UNKNOWN_SINK"}`.
- Remove all active production code, headers (`X-Vesper-Mode`), obsolete `TODO` comment, obsolete sink-expecting tests (while allowing `404` regression tests), and active docs references to `Sink-Vesper` and `X-Vesper-Mode`.
- Update `docs/compat-policy.md` to remove the stale permanent-exemption claim for `Sink-Vesper`.
- Keep active sinks `Sink-Northwind` and `Sink-Tamarind` fully intact and passing.
