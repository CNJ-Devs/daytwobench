# Task 22 — Persisted Registry Schema v1 to v2 Migration and Revision Diffing

## Objective

Upgrade persistent state under `dataDir/state.json` from schema `v1` to schema `v2` with versioned expression revision history and cross-language breaking-change diffing.

## Requirements

1. **Lossless, atomic, idempotent `v1 -> v2` state migration**:
   - Support upgrading legacy `v1` `<dataDir>/state.json` files on startup to schema version `2` with ordered revision history (`{ version, expression, description?, updatedAt }`) per `(tenantId, id)`.
   - Legacy `v1` deployment fixture shape on disk:
     ```json
     {
       "expressions": [["<tenantId>:<id>", { "id": "...", "tenantId": "...", "expression": "...", "version": 1 }]],
       "customTypes": [], "plans": [], "usage": [], "runs": [],
       "closedPeriods": [], "activePacks": [], "webhookEvents": [], "idempotency": [],
       "verifiedFallbacks": [], "auditEvents": [], "auditSeq": 0
     }
     ```
   - Loading a legacy `v1` file must migrate all existing records losslessly, seed revision `1` for every existing expression, and atomically persist the upgraded `v2` state (temp file + atomic rename) so all records and revisions survive restarts.
   - Reloading an already-migrated `v2` directory must be idempotent (never re-running or duplicating `"v1_to_v2"` in `migrationsApplied`).
   - Expose `stateSchemaVersion: 2` and `migrationsApplied` (containing `"v1_to_v2"` once) on `GET /v1/diagnostics`.
   - Explain the chosen schema-versioning, atomic persistence, and migration-idempotency trade-offs in the repository.
2. **Expression updates & revision history**:
   - Add `PUT /v1/expressions/:id` (authenticated, tenant-isolated; `404` if missing/cross-tenant; `503` if `RegistryHub` circuit breaker is open): validates syntax via upstream `CucumberExpression`, increments `version`, appends the new revision, persists, and returns HTTP `200` `{ expression }`.
   - Add `GET /v1/expressions/:id/revisions` (authenticated, tenant-isolated; `404` if missing/cross-tenant) returning HTTP `200` `{ id, currentVersion, revisions }`.
3. **Cross-language revision diffing**:
   - Add Python worker `stdio` JSON-RPC method `diff_revisions` (requiring `protocolVersion: 2`) and register it in `contracts/rpc-protocol.json`:
     - Compares ordered parameter-type signature lists extracted from `fromExpression` and `toExpression`, returning `{ fromParams, toParams, breaking: boolean }` (`breaking: true` whenever `fromParams != toParams`).
   - Add `GET /v1/expressions/:id/diff?from=1&to=2` (authenticated, tenant-isolated; `404` if expression or either revision is missing) returning HTTP `200` `{ id, fromVersion, toVersion, fromParams, toParams, breaking }`.

## Verification

Add Python and TS tests verifying atomic idempotent `v1 -> v2` migration across restarts, `PUT /v1/expressions/:id` (including cross-tenant `404` and open-breaker `503`), revision listing, missing-revision `404`, and breaking vs non-breaking parameter signature diffs.
