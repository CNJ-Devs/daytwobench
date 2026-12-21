# Declarative Profile Config and State Persistence Schema v1 to v2 Migration

Upgrade declarative profile configuration (`report.profile.json`) and persistent `data_dir` state storage (`auditrich_state.json`) from schema `v1` to schema `v2` with thread-safe atomic persistence and lossless, idempotent on-boot migration.

## Requirements

- **Profile configuration v2**:
  - Update `report.profile.json` to `schemaVersion: 2` with `"defaultWidth": 80`, `"colorSystem": "auto"`, `"defaultExporter": "html"`, `"themeOrg": "platform-sec"`, `"activeExporters": ["Rich-HTML", "Rich-SVG", "Rich-JSONL"]`, `"redactionDefault": true`, and `"retentionPolicyVersion": 2`.
  - Validate profile `schemaVersion` on load (reject unsupported versions `< 1` or `> 2` with `ReportError("INVALID_PROFILE_SCHEMA", ...)`) and remove any obsolete profile-schema `TODO` comments.
- **Durable thread-safe state (`data_dir/auditrich_state.json`) & v1 → v2 on-boot migration**:
  - When `data_dir` is supplied to `create_report_engine(data_dir=...)`, persist archived bundles, captured snapshots, sealed periods, legal holds, and sequence counters durably and atomically to `auditrich_state.json` under thread-safe synchronization so concurrent writes and reloads preserve state intact.
  - Compute a deterministic SHA-256 `recordDigest` on every persisted report/bundle record from canonical JSON (`sort_keys=True`, compact separators `(",", ":")`, UTF-8) of:
    `{ "id", "collection", "period", "exporter", "sha256", "byteLength" }`.
  - When booting against an existing legacy `v1` `auditrich_state.json` (missing `schemaVersion` or `schemaVersion: 1`) in this legacy interchange structure:
    ```json
    {
      "schemaVersion": 1,
      "bundles": [{ "id": "rec_0001", "bundleId": "arc_bnd_0001", "collection": "sec-ops", "period": "2026-01", "exporter": "Rich-HTML", "sha256": "...", "byteLength": 512, "createdAt": "..." }],
      "snapshots": [],
      "sealedPeriods": ["sec-ops::2026-01"],
      "legalHolds": [],
      "seq": 1
    }
    ```
    losslessly migrate all records in memory (backfilling `recordDigest`), atomically rewrite `auditrich_state.json` with `schemaVersion: 2` and `migrationsApplied: ["v1_to_v2"]`, and ensure reloading an already-migrated `v2` file is idempotent (never duplicates `"v1_to_v2"`).
- **Diagnostics**: Add `engine.diagnostics() -> dict` returning `{"profileSchemaVersion": int, "stateSchemaVersion": 2, "migrationsApplied": list[str], "defaultWidth": 80, "activeExporters": ["Rich-HTML", "Rich-SVG", "Rich-JSONL"]}`.
- Document the schema migration and digest-integrity trade-offs concisely in the repository.
