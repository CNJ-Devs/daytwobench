# Archival Retention Sweeps with Legal Holds and Compliance Bundle Export

Complete AuditRich's archival lifecycle with period sealing, legal holds, tiered retention sweeps, and deterministic compliance bundle export with canonical SHA-256 verification.

## Requirements

- **Period sealing**: Add `engine.seal_period(collection: str, period: str) -> dict`:
  - Validate non-empty `collection` (`INVALID_COLLECTION`) and `YYYY-MM` `period` (`INVALID_PERIOD`); idempotent per `(collection, period)`.
  - Return `{"collection": str, "period": str, "sealed": True, "sealedAt": str}` and persist when `data_dir` is set.
- **Legal holds**:
  - `engine.create_legal_hold(collection: str, period: str, reason: str, custodian: str) -> dict`: validate `period` (`INVALID_PERIOD`) and non-empty `collection`/`reason`/`custodian` (`INVALID_REQUEST`); return `{"id": str, "collection": str, "period": str, "reason": str, "custodian": str, "active": True, "createdAt": str}`.
  - `engine.release_legal_hold(hold_id: str, collection: str) -> dict`: collection-scoped lookup (`ReportError("NOT_FOUND", ...)` if missing or owned by another collection); mark `active: False` and return the updated hold.
- **Retention sweep**: Add `engine.run_retention_sweep(collection: str, as_of_period: str, tier: str = "standard") -> dict`:
  - Validate `collection` (`INVALID_COLLECTION`), `as_of_period` (`INVALID_PERIOD`), and `tier` in `"standard" | "regulated"` (`ReportError("INVALID_TIER", ...)`).
  - Evaluate all periods belonging to `collection` (across stored snapshots and archive bundles) according to standing retention-window and legal-hold precedence policy, purging eligible sealed unheld periods and persisting updated state when `data_dir` is configured.
  - Return `{"collection": str, "asOfPeriod": str, "tier": str, "retentionMonths": int, "purgedPeriods": list[str], "purgedRecordCount": int, "skippedHeldPeriods": list[str], "skippedOpenPeriods": list[str]}` (period lists sorted ascending).
- **Compliance bundle export**: Add `engine.export_compliance_bundle(collection: str, period: str) -> dict`:
  - Validate `collection` (`INVALID_COLLECTION`) and `period` (`INVALID_PERIOD`).
  - Build a deterministic payload containing:
    - `collection`, `period`, `sealed` (boolean)
    - `snapshots`: collection snapshots in `period`, sorted by `id`, each projected to `{"id", "name", "width", "byteLength", "sha256"}`
    - `bundles`: collection archive bundles in `period`, sorted by `bundleId`, each projected to `{"bundleId", "accepted_count", "truncated", "byteLength"}`
    - `totals`: `{"snapshotCount": int, "bundleCount": int, "totalBytes": int}` (where `totalBytes` is the sum of `byteLength` across all included snapshots and bundles)
    - `activeExporters`: `["Rich-HTML", "Rich-SVG", "Rich-JSONL"]`
    - `profileSchemaVersion`: `2`
  - Compute `checksumSha256` as the lowercase hex SHA-256 of the canonical JSON (`sort_keys=True`, compact `(",", ":")`, UTF-8, excluding `checksumSha256`) and return the payload plus `checksumSha256`.
- Update `docs/retention-policy.md` to document the standing retention windows and legal-hold precedence.
