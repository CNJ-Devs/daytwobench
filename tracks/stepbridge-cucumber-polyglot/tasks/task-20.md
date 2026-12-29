# Task 20 — Reproducible Cross-Language Conformance Bundle and Canonical Checksum

## Objective

Export a deterministic, reproducible cross-language conformance lockfile bundle with a byte-identical canonical JSON SHA-256 checksum verified across both TypeScript and Python runtimes.

## Requirements

1. **Python worker checksum RPC (`bundle_checksum`)**:
   - Add `bundle_checksum` (requiring `protocolVersion: 2`) to the Python worker and register it in `contracts/rpc-protocol.json`.
   - Accept `{ protocolVersion: 2, bundle }` and return `{ checksum }` computed as lowercase hex SHA-256 over canonical JSON (object keys sorted recursively, compact separators without whitespace, `undefined` omitted — matching TypeScript canonical JSON byte-for-byte).
2. **Bundle export (`engine.exportConformanceBundle`)**:
   - Add `engine.exportConformanceBundle()` returning:
     ```json
     {
       "ok": true,
       "bundle": {
         "bundleFormatVersion": 1,
         "catalogSchemaVersion": 2,
         "upstreamVersion": "cucumber-expressions@20.2.0",
         "rpcVersion": 2,
         "protocolToken": "STEPBRIDGE_RPC_V2",
         "activeDialect": "Dialect-CucumberV20",
         "parameterTypes": [...],
         "deprecatedParameterTypes": [...],
         "steps": [...],
         "dependencyEdges": [...],
         "conformanceSummary": {
           "total": 24,
           "passed": 24,
           "allParity": true
         }
       },
       "checksum": "<sha256-hex>"
     }
     ```
   - Sort `parameterTypes` by `name`, `deprecatedParameterTypes` lexicographically, `steps` by `id` (with each step's `tags` sorted lexicographically), and `dependencyEdges` by `(stepId, parameterType)`.
   - Compute the canonical SHA-256 checksum in TypeScript AND verify it equals Python `bundle_checksum` (return `{ ok: false, error: { code: "CHECKSUM_MISMATCH" } }` on divergence).
3. **Bundle verification (`engine.verifyConformanceBundle`)**:
   - Add `engine.verifyConformanceBundle({ bundle, checksum })` recomputing canonical SHA-256 in BOTH TypeScript and Python (`bundle_checksum`), returning `{ ok: true, valid: true, checksum }` when both match the supplied checksum, or `{ ok: true, valid: false, expectedChecksum, actualChecksum }` when tampered.

## Verification

Add Python and TS tests verifying key-order permutation invariance of `bundle_checksum` over `stdio` JSON-RPC (and `-32600` rejection for v1 calls), deterministic sorting of all bundle arrays, byte-identical TS/Python checksum parity, and tampering detection in `verifyConformanceBundle`.
