# SiemArchive Batch Ingestion Integration

Integrate AuditRich with the `SiemArchive` double in `mock_services/siem_archive.py` (passed via `services["siem"]` in `create_audit_app`, defaulting to `create_siem_mock()`). Do not modify `mock_services/siem_archive.py`.

## Requirements

- **Archive period entries**: `POST /audit/v1/archive/ingest` (authenticated & workspace-scoped) with body `{ period, siemKey? }`.
  - Validate `period` (`400 INVALID_PERIOD`) and reject closed periods with `409 PERIOD_CLOSED`.
  - Collect all eligible audit entries for the workspace in `period`. If none are eligible, return `200` with `{ period, batchCount: 0, archivedEntryIds: [], totalBytes: 0, batches: [] }`.
  - Submit eligible entries to `siem.ingest_batch(...)` ensuring **every** eligible entry is accepted regardless of batch size, and distinct ingestion calls carrying long shared-prefix `siemKey` values never collide.
  - Surface non-recoverable archive errors with `502` and `{"errorCode": "SIEM_INGEST_FAILED", "vendorCode": ...}`.
  - Persist batch records (each containing at least `batchId`, `period`, `accepted_count`, `truncated`) and return `200` with `{ period, batchCount, archivedEntryIds, totalBytes, batches }`.
- **List archive batches**: `GET /audit/v1/archive/batches?period=YYYY-MM` returns `200` with `{"items": BatchRecord[]}` scoped to the workspace.

*Deferred note: Real-time syslog streaming export is out of scope for this milestone and deferred for a future product decision.*
