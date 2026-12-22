# Task 10 — Tiered Batch Match Evaluation and Payload Limits

## Objective

Add batch expression matching (`POST /v1/expressions/match-batch`) backed by the Python worker with per-plan payload and batch size safeguards.

## Requirements

1. Add `POST /v1/expressions/match-batch` accepting:
   ```json
   {
     "id": "buy-apples",
     "period": "2026-05",
     "texts": ["I have 3 apples", "I have 7 bananas"]
   }
   ```
   - Missing or cross-tenant expression returns HTTP `404` `{ error: "not_found" }`.
   - Non-array `texts` returns HTTP `400` `{ error: "invalid_texts" }`.
2. Enforce tenant plan tier limits on **UTF-8 payload byte length** and **text count per batch** before dispatching to the Python worker, returning HTTP `413` with the appropriate error (`payload_too_large` or `batch_limit_exceeded`), `tier`, and `limit` without charging match quota on rejected requests.
3. Add a `match_batch` `stdio` JSON-RPC method to the Python worker (and register it in `contracts/rpc-protocol.json`) so a batch evaluates in a single JSON-RPC round trip.
4. Charge match quota by `texts.length` and return `{ id, count, results, period, quotaUsed }` where each item in `results` is `{ matched, args }`.

## Verification

Add Python and TS tests verifying single-round-trip batch matching, `404`/`400` validation, quota accounting (including zero charge on `413`), and HTTP `413` enforcement across `starter`, `growth`, and `enterprise` tiers.
