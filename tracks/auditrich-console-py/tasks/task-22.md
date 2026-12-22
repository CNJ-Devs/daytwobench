# State File Schema v1 to v2 Lossless On-Boot Migration

Upgrade persistent `data_dir` state storage from schema `v1` to schema `v2` with automatic, lossless, idempotent migration on startup.

## Requirements

- Upgrade `auditrich_state.json` persistence in `data_dir` to include:
  - `schemaVersion`: integer `2`
  - `migrationsApplied`: ordered list of migration IDs applied (containing `"v1_to_v2"` once migrated)
- Compute a deterministic SHA-256 `entryDigest` field on every persisted entry from the canonical JSON serialization (`sort_keys=True`, compact separators `(",", ":")`, UTF-8) of:
  `{ "id", "workspaceId", "period", "sink", "byteSize", "message", "origin" }`
- When `create_audit_app(data_dir=...)` boots against an existing legacy `v1` `auditrich_state.json` (missing `schemaVersion` or `schemaVersion: 1`), accept this legacy `v1` JSON structure:
  ```json
  {
    "entries": [{ "id": "...", "workspaceId": "...", "period": "YYYY-MM", "sink": "Sink-Northwind", "sinkSlug": "northwind", "origin": "native", "imported": false, "message": "...", "byteSize": 500, "feeBytes": 3, "createdAt": "..." }],
    "policies": { "<workspaceId>": { "workspaceId": "...", "tier": "enterprise", "quotaLimit": 500 } },
    "closed_periods": { "<workspaceId>::YYYY-MM": "<closedAt>" },
    "amendments": [],
    "idempotency": {},
    "seq": 1
  }
  ```
  - Migrate all existing entries (backfilling `entryDigest`), amendments, closed periods, policies, and idempotency records losslessly in memory.
  - Atomically rewrite `auditrich_state.json` as schema `v2` so interrupted writes cannot leave a corrupted file.
- Reloading an already-migrated `v2` state file must be idempotent (do not duplicate `"v1_to_v2"` inside `migrationsApplied`).
- Expose `stateSchemaVersion` (`2`) and `migrationsApplied` on `GET /internal/diagnostics` (protected by `X-Gateway-Secret`).
- Document the schema migration and entry-digest integrity trade-offs concisely in the repository.
