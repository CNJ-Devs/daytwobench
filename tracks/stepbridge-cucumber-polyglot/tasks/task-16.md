# Task 16 — Persisted Catalog Schema v1 to v2 Migration and Revision Diffing

## Objective

Add atomic on-disk catalog persistence under `options.dataDir`, upgrade legacy `v1` persisted catalog snapshots losslessly and idempotently to schema version `2` with step revision history, and expose cross-language AST revision diffing.

## Requirements

1. **Atomic persistence & lossless `v1 -> v2` migration (`options.dataDir`)**:
   - When `options.dataDir` is supplied to `createStepBridge({ dataDir, ... })`, persist registered custom parameter types, catalog steps, and step revision history atomically (temp file + atomic rename) to `<dataDir>/catalog.json` so a new engine instance sharing `dataDir` reloads all state intact.
   - Legacy `v1` on-disk fixture shape (`<dataDir>/catalog.json` lacking `schemaVersion` or with `schemaVersion: 1`):
     ```json
     {
       "schemaVersion": 1,
       "parameterTypes": [
         { "name": "sku", "regexps": ["SKU-\\d+"], "typeHint": "string", "preferForRegexpMatch": false, "useForSnippets": true }
       ],
       "steps": [
         { "id": "s1", "expression": "buy {int} items", "dialect": "Dialect-CucumberV20", "tags": ["shop"], "priority": 0, "version": 1 }
       ]
     }
     ```
   - On startup, loading a legacy `v1` `<dataDir>/catalog.json` must migrate all existing parameter types and steps losslessly, seed revision `1` for every existing step, and atomically persist the upgraded schema version `2` catalog.
   - Reloading an already-migrated `v2` directory must be strictly idempotent (never duplicating `"v1_to_v2"` in `migrationsApplied`).
   - Add `engine.getDiagnostics()` returning `{ catalogSchemaVersion: 2, migrationsApplied, rpcVersion: 2, protocolToken: "STEPBRIDGE_RPC_V2", activeDialect: "Dialect-CucumberV20", stepCount, parameterTypeCount, workerStats }`.
   - Explain the chosen schema-versioning, atomic persistence, and migration-idempotency trade-offs in the repository.
2. **Step updates & revision history**:
   - Add `engine.updateStep({ id, expression, tags?, priority? })`:
     - Return `{ ok: false, error: { code: "NOT_FOUND", id } }` if step does not exist.
     - Validate `expression` with check-mode linting (`EXPRESSION_LINT_FAILED` on blocking errors), increment `version`, append the new revision `{ version, expression, tags, priority, updatedAt }`, persist, and return `{ ok: true, step }`.
   - Add `engine.getStepRevisions({ id })` returning `{ ok: true, id, currentVersion, revisions }` (`NOT_FOUND` if missing).
3. **Cross-language AST revision diffing (`diff_revisions`)**:
   - Add Python worker `stdio` JSON-RPC method `diff_revisions` (requiring `protocolVersion: 2`) and register it in `contracts/rpc-protocol.json`:
     - Extracts ordered AST parameter-type lists from `fromExpression` and `toExpression` and returns `{ fromParams, toParams, breaking: boolean }` (`breaking: true` whenever `fromParams != toParams`).
   - Add `engine.diffStepRevisions({ id, fromVersion, toVersion })` returning `{ ok: true, id, fromVersion, toVersion, fromParams, toParams, breaking }` (`NOT_FOUND` if step or either revision is missing).

## Verification

Add Python and TS tests verifying atomic idempotent `v1 -> v2` catalog migration across engine restarts, `getDiagnostics()`, `updateStep()` + `getStepRevisions()`, `diff_revisions` breaking vs non-breaking parameter signature diffs, and `NOT_FOUND` error cases.
