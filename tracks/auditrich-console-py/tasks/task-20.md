# Consolidated Archive and Sink Fee Report

Expose a consolidated period reporting endpoint aggregating native entries, imported entries, sink fees, and post-close amendments.

## Requirements

- Add `GET /audit/v1/reports/archive?period=YYYY-MM` (authenticated & workspace-scoped).
  - Validate `period` (`400 INVALID_PERIOD`).
  - Return `200` with:
    ```json
    {
      "period": "YYYY-MM",
      "entryCount": 0,
      "nativeEntryCount": 0,
      "importedEntryCount": 0,
      "totalBytes": 0,
      "amendedBytes": 0,
      "netBytes": 0,
      "totalFeeBytes": 0,
      "bySink": {}
    }
    ```
    where `bySink[sink]` holds `{ entryCount, totalBytes, totalFeeBytes }`, and `netBytes = totalBytes - amendedBytes`.
