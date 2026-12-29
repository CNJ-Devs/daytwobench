# Task 10 — Tiered Batch Evaluation and Payload Limits

## Objective

Add a batch evaluation endpoint (`POST /v1/evaluate/batch`) backed by the Python evaluator worker, enforcing per-plan payload and batch size safeguards.

## Requirements

1. Add `POST /v1/evaluate/batch` accepting:
   ```json
   {
     "flagKey": "checkout-v2",
     "period": "2026-04",
     "contexts": [{ "userId": "u-1", "attributes": { "country": "US" } }]
   }
   ```
   - Missing flag returns HTTP `404` `{ error: "not_found" }`.
   - Non-array `contexts` returns HTTP `400` `{ error: "invalid_contexts" }`.
2. Enforce tenant plan tier limits on **UTF-8 payload byte size** and **context count per batch** before dispatching to the Python evaluator worker, returning HTTP `413` with the appropriate structured error (`payload_too_large` or `batch_limit_exceeded`), `tier`, and `limit`.
3. Add an `evaluate_batch` JSON-RPC method to the Python evaluator (and reflect it in `contracts/rpc-protocol.json`) so a batch evaluates in a single JSON-RPC round trip.
4. Charge evaluation quota by `contexts.length` and return `{ flagKey, count, results, period, quotaUsed }`.

## Verification

Add Python and TS tests verifying single-round-trip batch evaluation, quota accounting, and HTTP `413` enforcement across `starter`, `growth`, and `enterprise` tiers.
