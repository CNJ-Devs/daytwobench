# Task 06 — `TraceVault` Batch Trace Ingestion Integration

## Objective

Integrate the control plane with the locked `TraceVault` mock service (`options.traceVault`) to reliably ship tenant execution traces without data loss or duplicate-batch collisions.

## Requirements

1. **Flush endpoint** (`POST /v1/traces/flush`):
   - Authenticated; accepts `{ period, idempotencyPrefix? }`.
   - Return HTTP `503` `{ error: "trace_vault_unconfigured" }` if `options.traceVault` is not configured.
   - Select only the authenticated tenant's unshipped runs for `period`, format each trace record to satisfy `TraceVault`'s payload validation, and deliver all selected runs in safe batch sizes so every trace is accepted with zero silent truncation.
   - Assign each outgoing batch an `X-Trace-Key` derived safely from `idempotencyPrefix` so distinct batches never collide under `TraceVault`'s key deduplication, even when callers supply long shared prefixes.
   - Mark delivered runs as shipped so subsequent flushes for the same tenant and period skip already-shipped runs (an empty pending set returns HTTP `200` with `batches: 0, totalSent: 0, acceptedCount: 0, batchIds: []`).
   - Return HTTP `200` with `{ period, batches, totalSent, acceptedCount, batchIds }`.
2. **Deferred scope note**:
   - Real-time Kafka streaming export is **deferred** and out of scope for this task.

## Verification

Add TS tests using `createTraceVaultMock()` verifying unconfigured `503` handling, large-backlog multi-batch delivery with zero silent truncation, collision-free deduplication under long shared prefixes, subsequent-flush skip behavior, and tenant/period isolation.
