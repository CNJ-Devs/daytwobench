# Task 06 — MetricPipe Exposure Batch Ingestion Integration

## Objective

Integrate the control plane with the locked `MetricPipe` mock service (`options.metricPipe`) to reliably ship tenant exposure batches without event loss or deduplication collisions.

## Requirements

1. **Flush endpoint** (`POST /v1/metrics/flush`):
   - Body: `{ period, idempotencyPrefix? }`.
   - Select the tenant's stored exposures for `period` (excluding already-shipped events unless explicitly forced).
   - Ship all pending exposures reliably through `options.metricPipe` with payloads and batching compliant with `MetricPipe`'s ingestion contract, ensuring zero event loss and distinct idempotency keys across batches even when callers supply long shared `idempotencyPrefix` values.
   - Mark shipped exposures so subsequent flushes do not re-ship already-ingested events.
   - Return HTTP `200` with `{ period, batches, totalSent, acceptedCount, batchIds }`.
   - If `metricPipe` is not configured, return HTTP `503` `{ error: "metric_pipe_unconfigured" }`.
2. **Deferred scope note**:
   - Real-time gRPC streaming sync is **deferred** and out of scope for this task.

## Verification

Add TS tests using `createMetricPipeMock()` covering large multi-batch flushes with long shared `idempotencyPrefix` values (confirming all exposures are accepted with zero loss or collisions), empty and repeat flushes, tenant/period isolation, and `503 metric_pipe_unconfigured` when `metricPipe` is absent.
