# Task 24 — Stale Flag Lifecycle and Prerequisite-Safe Archival

## Objective

Help teams identify unused feature flags and safely archive retired flags without breaking dependent flag evaluations.

## Requirements

1. Add `GET /v1/flags/stale?asOfPeriod=YYYY-MM` (authenticated, tenant-isolated):
   - Evaluate tenant non-archived flags against frozen exposure history ending at `asOfPeriod` according to standing flag-lifecycle policy.
   - Return HTTP `200` `{ asOfPeriod, staleFlags: Array<{ key, reason }> }` sorted lexicographically by `key`.
2. Add `POST /v1/flags/:key/archive` (authenticated, tenant-isolated):
   - Unknown or cross-tenant flag returns HTTP `404` `{ error: "not_found" }`.
   - Enforce prerequisite dependency safeguards per standing flag-lifecycle policy before archiving.
   - Mark the flag `archived: true` and return HTTP `200` `{ flag, archived: true }`.
   - Omit archived flags from active bundle exports (`GET /v1/targets/:name/export`) and enforce archived evaluation behavior on `POST /v1/evaluate` and `POST /v1/evaluate/batch`.
3. Persist archived flag state when `dataDir` is configured.

## Verification

Add TS tests covering stale flag detection, active-flag exclusion, prerequisite dependency protection, archived export omission, and archived evaluation behavior per product policy.
