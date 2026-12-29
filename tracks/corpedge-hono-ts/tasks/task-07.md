# Request Idempotency, Concurrency Safety, and dataDir Durability

Harden CorpEdge write paths against retries, concurrent duplicates, and process restarts.

## Requirements

- **Idempotency-Key support** on `POST /corp/v1/partners/:slug/dispatch` and `POST /corp/v1/tenants/policies`:
  - Scope keys by `(tenantId, method, path, key)`.
  - Identical retry returns the stored status and body with header `X-Idempotent-Replay: true` without duplicating dispatches or state mutations.
  - Same key with a different request payload returns `409` with `{ errorCode: "IDEMPOTENCY_CONFLICT" }`.
  - Concurrent in-flight calls with the same key and payload execute the underlying write once.
- **Durable state (`dataDir`)**:
  - When `createCorpApp({ dataDir })` is called with a `dataDir`, persist dispatches, tenant policies, quotas, closed periods, revocation versions, ledger settlements, and idempotency records inside `dataDir` (creating the directory if absent).
  - Re-creating `createCorpApp({ dataDir })` restores state cleanly.
  - In-memory mode (no `dataDir`) continues performing zero disk writes.
