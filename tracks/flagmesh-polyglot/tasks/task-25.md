# Task 25 — Deterministic Compliance Snapshot Export with Canonical Checksum

## Objective

Add a deterministic compliance snapshot export endpoint with a cross-language verified canonical SHA-256 checksum.

## Requirements

1. Add `GET /v1/snapshots/:period` (authenticated, tenant-isolated) returning:
   ```json
   {
     "snapshot": {
       "schemaVersion": 1,
       "tenantId": "<tenantId>",
       "period": "<period>",
       "region": "<region>",
       "rpcVersion": 2,
       "frozen": true,
       "activeTargets": ["Target-Cobalt", "Target-Vertex"],
       "flags": [...],
       "archivedFlags": [...],
       "exposures": [...],
       "breakingApprovals": [...],
       "partnerFees": { ... },
       "quota": {
         "tier": "...",
         "monthlyQuota": 1000,
         "quotaUsed": 0
       }
     },
     "checksum": "<sha256-hex>"
   }
   ```
   - Sort `flags` (all flags, including archived) by `key`, `archivedFlags` lexicographically by key, `exposures` by `(origin, id|flagKey, userId)`, and `activeTargets` lexicographically.
   - Apply recursive secret redaction to the snapshot payload (redacting sensitive keys to `"[REDACTED]"`).
   - Compute `checksum` as lowercase hex SHA-256 of canonical JSON (object keys sorted recursively, no whitespace, `undefined` properties omitted).
2. Add the Python evaluator JSON-RPC method `snapshot_checksum` (requiring `protocolVersion: 2`, and documented in `contracts/rpc-protocol.json`) computing the canonical JSON SHA-256 hex digest of `params.snapshot` and returning `{ checksum }`.
3. In `GET /v1/snapshots/:period`, verify that the TS checksum matches the Python evaluator's `snapshot_checksum` result (return HTTP `500` `{ error: "checksum_mismatch" }` on divergence, and map evaluator RPC crash/unavailable errors to HTTP `503` `evaluator_restarting` / `evaluator_unavailable`).

## Verification

Add TS and Python tests verifying identical SHA-256 checksums across key-order permutations, secret redaction inside snapshots, tenant isolation, active targets matching `["Target-Cobalt", "Target-Vertex"]`, and inclusion of archived flags, breaking-change approvals, and partner fees.
