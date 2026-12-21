# Task 09 — Retire `Target-Vanguard` Cleanly and Fix `targets-policy.md` Drift

## Objective

Completely remove the deprecated `Target-Vanguard` bundle target from runtime code, exports, active documentation, and obsolete export-expecting tests (while allowing `404` regression tests).

## Requirements

1. Remove `Target-Vanguard` and its `X-Vanguard-Format` header from all active runtime code and exports.
2. `GET /v1/targets/Target-Vanguard/export` must return HTTP `404` `{ error: "unknown_target" }`.
3. Update `docs/targets-policy.md` to remove `Target-Vanguard` and its stale permanence statement, keeping active targets accurate.
4. Ensure no active source file, config, or active doc references `Target-Vanguard` or `X-Vanguard-Format`.

## Verification

Add TS tests asserting `Target-Vanguard` returns `404` while remaining active targets continue to export properly.
