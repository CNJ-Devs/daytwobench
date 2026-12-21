# ReportArchive Chunked Artifact Uploads and Signed Manifest Verification

Integrate AuditRich with the locked `ReportArchive` double in `mock_services/report_archive.py` (injected via `services["archive"]`, defaulting to `create_report_archive_mock()`). Do not modify `mock_services/report_archive.py`.

## Requirements

- **Upload compiled artifacts**: Add `engine.archive_artifacts(collection: str, artifacts: list[Mapping[str, Any]], archive_key: Optional[str] = None, period: str = "2026-03") -> dict`:
  - Validate non-empty `collection` (`ReportError("INVALID_COLLECTION", ...)`), valid `YYYY-MM` `period` (`ReportError("INVALID_PERIOD", ...)`), and list `artifacts` (`ReportError("INVALID_REQUEST", ...)`).
  - If `artifacts` is empty, return `{"collection": collection, "period": period, "bundleCount": 0, "archivedIds": [], "totalBytes": 0, "bundles": []}`.
  - Each artifact carries `{"id": str, "exporter"?: str, "sha256"?: str, "byteLength": int}` (validate non-empty `id` and non-negative integer `byteLength` -> `INVALID_REQUEST`).
  - Submit artifacts via `archive.upload_bundle(...)` ensuring **every** artifact is accepted without truncation regardless of list size, distinct uploads carrying long shared-prefix `archive_key` values never collide, and payload fields satisfy archive contract requirements.
  - On non-recoverable upstream errors (`status >= 400`), raise `ReportError("ARCHIVE_UPLOAD_FAILED", ...)`.
  - Record uploaded bundle records in memory (each including `bundleId`, `collection`, `period`, `accepted_count`, `truncated`, and `byteLength` summing the chunk's artifact byte lengths) and return `{"collection": collection, "period": period, "bundleCount": int, "archivedIds": list[str], "totalBytes": int, "bundles": list[dict]}`.
- **List archived bundles**: Add `engine.list_archived_bundles(collection: str, period: Optional[str] = None) -> list[dict]` returning bundle records scoped strictly to `collection` (and optional `period`).
- **Signed manifest callback verification**: Add `engine.verify_archive_callback(headers: Mapping[str, Any], body: Mapping[str, Any], raw_manifest: Optional[str] = None) -> dict`:
  - Verify `X-Archive-Signature` using `archive.sign_manifest(...)` over the exact `raw_manifest` string (falling back to serialized `body` only when `raw_manifest` is absent); raise `ReportError("INVALID_SIGNATURE", ...)` if missing or invalid.
  - Deduplicate repeated `(collection, bundleId, revision)` deliveries (`{"accepted": True, "duplicate": True, "ignored": False}`).
  - Enforce monotonic `revision` per `(collection, bundleId)`: ignore stale lower revisions (`{"accepted": True, "duplicate": False, "ignored": True}`), accept higher revisions (`{"accepted": True, "duplicate": False, "ignored": False}`).
