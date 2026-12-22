# Task 07 — Idempotency Keys, Concurrent RPC Safety, and `dataDir` Durability

## Objective

Harden state durability, concurrent JSON-RPC request handling, and write idempotency in the control plane.

## Requirements

1. **Idempotent writes**:
   - Support optional `Idempotency-Key` header on `POST /v1/expressions` and `POST /v1/runs`.
   - Repeating a request with the same `(tenantId, method, path, Idempotency-Key)` returns the cached status and body with header `X-Idempotent-Replay: true` without duplicating runs or mutating state again.
   - Scope idempotency keys strictly per tenant so two tenants using the same key do not collide.
2. **Concurrent Python `stdio` RPC safety**:
   - Ensure the `stdio` JSON-RPC worker client correlates concurrent in-flight calls (e.g., 10 simultaneous `POST /v1/expressions/match` requests) by JSON-RPC `id` with serialized stdin writes.
3. **File persistence (`options.config.dataDir`)**:
   - Persist tenant expressions, custom parameter types, plans, runs, closed periods, active packs, and idempotency records atomically (temp file + atomic rename) under `options.config.dataDir`.
   - A new `createApp({ config: { dataDir }, ... })` instance must reload all state intact.

## Verification

Add TS tests covering `Idempotency-Key` replay (on both expressions and runs, with tenant isolation), 10 concurrent match RPC calls, and full state reload across two `createApp` instances sharing a temp `dataDir`.
