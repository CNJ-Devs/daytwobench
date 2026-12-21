# Compliance Audit Replay Export with Canonical Checksum

Expose a deterministic compliance audit replay bundle for a tenant billing period with a canonical SHA-256 checksum.

## Requirements

- Add `GET /v1/audit/replay?period=YYYY-MM` (tenant-scoped).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Build a deterministic payload object containing:
    - `tenantId`
    - `period`
    - `closed` (boolean)
    - `records`: all tenant usage records in `period`, sorted by `id`, each projected to `{ id, modelId, source, promptTokens, cachedInputTokens, completionTokens, totalMicroUsd, imported }`
    - `rebates`: all tenant `sla_rebate` records linked to `period`, sorted by `id`, each projected to `{ id, originalRecordId, amountMicroUsd, settlement }`
    - `totals`: `{ grossMicroUsd, rebatesMicroUsd, netMicroUsd }`
    - `activeConsumers`: `["Consumer-Atlas", "Consumer-Helios"]`
    - `region`: active runtime region
  - Compute `checksumSha256` as the lowercase hex SHA-256 digest of the canonical JSON serialization of that payload (keys sorted recursively, compact separators `(",", ":")`, UTF-8 encoded, excluding `checksumSha256` itself).
  - Return `200` with the payload fields plus `checksumSha256`.
