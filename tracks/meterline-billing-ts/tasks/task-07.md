# Request Idempotency, Concurrency Safety, and dataDir Durability

Harden Meterline write endpoints against client retries, concurrent duplicate calls, and process restarts.

## Requirements

- **Idempotency-Key support** on `POST /v1/plans`, `POST /v1/subscriptions`, and `POST /v1/invoices/generate`:
  - When callers supply an `Idempotency-Key` header, scope it by `(tenantId, method, path, key)`.
  - First execution stores the response body and status code.
  - Identical retry (same canonical payload) returns the stored status and body with response header `X-Idempotent-Replay: true` without duplicating records.
  - Retry with the same key but a different request payload returns `409` with `{ errorCode: "IDEMPOTENCY_CONFLICT" }`.
  - Concurrent in-flight calls with the same key and payload execute the underlying write only once and return matching results.
- **Durable persistence (`dataDir`)**:
  - When `createApp({ dataDir })` is called with a `dataDir` path, persist service state to disk inside `dataDir` (create directory if absent).
  - Creating a new `createApp({ dataDir })` instance pointing at the same directory must restore plans, subscriptions, invoices, closed periods, payment/webhook records, and idempotency records cleanly.
  - In-memory operation (when `dataDir` is omitted) must continue working with no disk writes.
