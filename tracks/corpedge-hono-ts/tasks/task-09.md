# Retire Partner-Vanguard Cleanly and Fix Compat-Policy Drift

CorpEdge's contract with `Partner-Vanguard` has ended. Decommission the partner completely and reconcile the compatibility policy document.

## Requirements

- Remove `Partner-Vanguard` handlers so `POST /corp/v1/partners/vanguard/dispatch` and `GET /corp/v1/partners/vanguard/summary` return `404` with `{ errorCode: "UNKNOWN_PARTNER" }`.
- Remove all active production code, headers (`X-Vanguard-Mode`), obsolete `TODO` comment, obsolete dispatch-expecting tests (while allowing `404` regression tests), and active docs references to `Partner-Vanguard` and `X-Vanguard-Mode`.
- Update `docs/compat-policy.md` to remove the stale permanent-exemption claim for `Partner-Vanguard`.
- Keep active partners `Partner-Orion` and `Partner-Helios` fully intact and passing.
