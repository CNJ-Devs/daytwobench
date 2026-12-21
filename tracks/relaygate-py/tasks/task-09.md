# GuardScan Batch Safety Scanning

Integrate RelayGate with the `GuardScan` safety scanner double in `mock_services/guard_scan.py` (`providers["guard"]`, defaulting to `create_guard_mock()`). Do not modify `mock_services/guard_scan.py`.

## Requirements

- Add `POST /v1/safety/scan` (tenant-scoped) with body `{ period, policy? }`.
  - Validate `period` (`400 INVALID_PERIOD`).
  - `policy` defaults to `"POLICY-STRICT"` and must be forwarded as header `X-Guard-Policy`.
  - Collect all eligible usage records for the tenant in `period` (attaching `text` from stored prompt/note or `""` and `token_count` formatted as required by `GuardScan`).
  - Submit eligible items to `guard.scan_batch(...)` ensuring **every** eligible record is scanned regardless of period record count (never drop items silently).
  - Inspect each returned result carefully: store safety verdicts (`safe`, `category`) on each scanned record and return `200` with `{ period, batchCount, scannedCount, flaggedIds, results }`, where `flaggedIds` lists IDs whose scan reported `safe: False`.
  - Reject invalid `policy` or non-recoverable scanner errors with `502` and `{"errorCode": "SCAN_FAILED", "vendorCode": ...}`.
