# Consolidated Cost Report and Cancel Deferred Audio Relay Scope

Expose a consolidated period cost reporting feed for finance dashboards and close out the previously deferred real-time audio WebSocket relay request.

## Requirements

- **Cost report**: `GET /v1/reports/costs?period=YYYY-MM` (tenant-scoped)
  - Reject missing/invalid `period` with `400 INVALID_PERIOD`.
  - Aggregate all usage records for the tenant in `period` and all `sla_rebate` records linked to usage records in `period`.
  - Return `200` with:
    ```json
    {
      "period": "YYYY-MM",
      "recordCount": 0,
      "nativeRecordCount": 0,
      "importedRecordCount": 0,
      "grossMicroUsd": 0,
      "rebatesMicroUsd": 0,
      "netMicroUsd": 0,
      "cachedInputTokens": 0,
      "overageMicroUsd": 0,
      "byModel": {}
    }
    ```
    where `byModel[modelId]` contains `{ recordCount, totalMicroUsd, promptTokens, completionTokens, cachedInputTokens }`.
- **Deferred audio relay scope**: Cancel real-time audio WebSocket relay as **`Won't Fix`**. Do not implement any audio endpoint (`GET /v1/audio/stream` must remain `404`). Document the cancellation concisely in `docs/operations.md`.
