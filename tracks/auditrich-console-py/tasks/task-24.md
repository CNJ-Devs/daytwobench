# Compliance Audit Snapshot Export with Canonical Checksum

Expose a deterministic compliance audit snapshot bundle for a workspace billing period with a canonical SHA-256 checksum.

## Requirements

- Add `GET /audit/v1/audit/snapshot?period=YYYY-MM` (authenticated & workspace-scoped).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Build a deterministic payload object containing:
    - `workspaceId`
    - `period`
    - `closed` (boolean)
    - `entries`: all workspace entries in `period`, sorted by `id`, each projected to `{ id, sink, origin, byteSize, feeBytes, imported }`
    - `amendments`: all workspace amendments linked to `period`, sorted by `id`, each projected to `{ id, originalEntryId, byteSize }`
    - `totals`: `{ totalBytes, amendedBytes, netBytes, totalFeeBytes }`
    - `activeSinks`: `["Sink-Northwind", "Sink-Solstice"]`
    - `region`: active runtime region
  - Compute `checksumSha256` as the lowercase hex SHA-256 digest of the canonical JSON serialization of that payload (keys sorted recursively, compact separators `(",", ":")`, UTF-8 encoded, excluding `checksumSha256` itself).
  - Return `200` with the payload fields plus `checksumSha256`.
