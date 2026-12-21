# Task 24 — Deterministic Compliance Snapshot Export with Canonical Checksum

## Objective

Add a deterministic compliance snapshot export endpoint with a cross-language verified canonical SHA-256 checksum.

## Requirements

1. Add `GET /v1/snapshots/:period` (authenticated, tenant-isolated) returning:
   ```json
   {
     "snapshot": {
       "schemaVersion": 1,
       "stateSchemaVersion": 2,
       "tenantId": "<tenantId>",
       "period": "<period>",
       "region": "<region>",
       "rpcVersion": 2,
       "closed": true,
       "activeConnectors": ["Connector-Allure", "Connector-Jira"],
       "expressions": [...],
       "deprecatedParameterTypes": ["<name>"],
       "runs": [...],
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
   - Sort `expressions` by `id`, `deprecatedParameterTypes` (array of deprecated custom parameter-type name strings) lexicographically, `runs` by `(origin, id, expressionId)`, and `activeConnectors` lexicographically.
   - Apply recursive secret redaction to the snapshot payload.
   - Compute `checksum` as lowercase hex SHA-256 of canonical JSON (keys sorted recursively, no whitespace, `undefined` omitted).
2. Expose Python worker `stdio` JSON-RPC method `snapshot_checksum` (requiring `protocolVersion: 2`) and register it in `contracts/rpc-protocol.json`, accepting `{ protocolVersion: 2, snapshot }` and returning `{ checksum }` computed as the lowercase hex SHA-256 of canonical JSON.
3. Verify TS checksum matches Python `snapshot_checksum` (return HTTP `500` `{ error: "checksum_mismatch" }` on divergence).

## Verification

Add TS and Python tests verifying identical SHA-256 checksums across key-order permutations over `stdio` JSON-RPC (and rejecting v1 calls with `-32600`), secret redaction, tenant isolation, deterministic sorting of expressions/runs/deprecated types/connectors, `activeConnectors === ["Connector-Allure", "Connector-Jira"]`, `stateSchemaVersion === 2`, and accurate `partnerFees` and `quota` sections.
