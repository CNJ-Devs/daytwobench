# Task 23 — Staging-to-Prod Environment Promotion with TS/Python Dry-Run Parity

## Objective

Add a cross-language verified promotion pipeline from `staging` to `prod` backed by a shared deterministic bucketing contract.

## Requirements

1. Add shared contract `contracts/bucketing-spec.json`:
   ```json
   {
     "schemaVersion": 1,
     "hashAlgorithm": "sha256",
     "modulus": 10000,
     "keyFormat": "{flagKey}:{salt}:{userId}"
   }
   ```
2. Add `POST /v1/environments/promote` (authenticated, tenant-isolated) accepting:
   ```json
   {
     "fromEnv": "staging",
     "toEnv": "prod",
     "sampleContexts": [{ "userId": "u-1", "attributes": { "country": "US" } }],
     "flagKeys": ["checkout-v2"]
   }
   ```
   - Require `fromEnv === "staging"` and `toEnv === "prod"`, otherwise return HTTP `400` `{ error: "invalid_promotion_path" }`.
   - Require non-empty `sampleContexts` array, otherwise return HTTP `400` `{ error: "invalid_contexts" }`.
   - Require an existing verified published bundle snapshot in `fromEnv`, otherwise return HTTP `409` `{ error: "source_env_unpublished" }`.
   - Evaluate target active flags (defaulting to all non-archived tenant flags if `flagKeys` omitted) across `sampleContexts` via Python evaluator `evaluate_batch` and independently compute each bucket in TypeScript from `contracts/bucketing-spec.json`.
   - If any TS vs Python bucket diverges, fail closed with HTTP `500` `{ error: "parity_mismatch" }`.
   - Map evaluator RPC crash/unavailable errors during dry-run evaluation to HTTP `503` (`evaluator_restarting` / `evaluator_unavailable`).
   - Publish the promoted bundle to `EdgeCDN` with `X-Edge-Env: prod` (handling retryable `429`, soft-rejects, and circuit breaker state) and record the new `prod` snapshot.
   - Return HTTP `200` `{ promoted: true, fromEnv, toEnv, revision, evaluatedContexts, parityVerified: true }`.

## Verification

Add Python and TS tests verifying shared contract bucketing parity, invalid path (`400`), unpublished source rejection (`409`), and successful `staging` to `prod` promotion.
