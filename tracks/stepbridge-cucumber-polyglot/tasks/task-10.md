# Task 10 — `PolicyFeed` Conformance Telemetry Export Integration

## Objective

Integrate the engine with the locked `PolicyFeed` external double (`options.policyFeed`) to reliably publish conformance evaluation results without silent drops or duplicate-batch collisions.

## Requirements

1. **Telemetry export (`engine.publishConformanceReport`)**:
   - Add `engine.publishConformanceReport({ runId, reportKeyPrefix?, results })`:
     - Return `{ ok: false, error: { code: "POLICY_FEED_UNCONFIGURED", message } }` when `options.policyFeed` is not provided.
     - Reject missing `runId` or non-array `results` with `{ ok: false, error: { code: "INVALID_REPORT", message } }`.
     - Format every outgoing record to satisfy `PolicyFeed`'s schema validation and deliver all unshipped records for `runId` in safe batch sizes so zero records are silently dropped.
     - Derive a unique `X-Report-Key` per outgoing batch so distinct batches never collide under `PolicyFeed`'s deduplication semantics, even when callers supply long shared `reportKeyPrefix` values.
     - Track published record IDs per `runId` so calling `publishConformanceReport` again for already-published records skips them cleanly (returning `{ ok: true, runId, batches: 0, totalSent: 0, acceptedCount: 0, batchIds: [] }`).
     - Return `{ ok: true, runId, batches, totalSent, acceptedCount, batchIds }`.

## Verification

Add TS tests using `createPolicyFeedMock()` verifying unconfigured handling, invalid input rejection, multi-batch publishing of large result sets with zero silent drops, collision-free deduplication under long shared prefixes, valid field formatting, and repeat-call skip behavior.
