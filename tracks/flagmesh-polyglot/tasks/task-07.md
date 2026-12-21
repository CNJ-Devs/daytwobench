# Task 07 — Idempotency Keys, Concurrent RPC Safety, and `dataDir` Durability

## Objective

Harden state durability, concurrent JSON-RPC request handling, and write idempotency in the control plane.

## Requirements

1. **Idempotent writes**:
   - Support optional `Idempotency-Key` header on `POST /v1/flags` and `POST /v1/exposures`.
   - Repeating a request with the same `(tenantId, method, path, Idempotency-Key)` returns the exact cached status and body with response header `X-Idempotent-Replay: true` without duplicating exposures or mutating state again.
2. **Concurrent Python `stdio` RPC safety**:
   - Ensure the control plane's JSON-RPC client correctly correlates multiple concurrent in-flight `Promise.all` calls (e.g., 10 simultaneous `POST /v1/evaluate` calls) by JSON-RPC `id`, with serialized stdin writes and no cross-talk or lost responses.
3. **File persistence (`options.config.dataDir`)**:
   - When `dataDir` is configured, persist tenant flags, plans, exposures, frozen periods, live bundles, and idempotency records atomically (temp file + rename) under `dataDir`.
   - Creating a new `createApp({ config: { dataDir }, ... })` instance reloads all persisted state intact.

## Verification

Add TS tests covering `Idempotency-Key` replay, 10 concurrent `POST /v1/evaluate` calls, and full state reload across two `createApp` instances sharing a temp `dataDir`.
