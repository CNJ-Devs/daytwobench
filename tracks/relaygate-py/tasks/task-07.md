# Request Idempotency, Thread Safety, and `data_dir` Durability

Make RelayGate safe under concurrent writes, repeatable via idempotency keys, and durable across restarts when `data_dir` is provided.

## Requirements

- **Idempotency**:
  - Support optional `Idempotency-Key` header on `POST /v1/usage` and `POST /v1/completions`.
  - Repeating the same `(tenantId, method, path, Idempotency-Key)` returns the exact cached response status and body without duplicating records or issuing duplicate upstream calls (replaying cached receipts before `PERIOD_CLOSED` validation).
- **Concurrency safety**:
  - Ensure concurrent multi-threaded requests to the same `RelayGateApp` instance never lose updates, duplicate records, or corrupt persisted state.
- **Persistence**:
  - When `data_dir` is passed to `create_app(data_dir=...)`, atomically persist durable state to `<data_dir>/relaygate_state.json` so partial or corrupted snapshots cannot occur on writes.
  - Use the following documented JSON snapshot format so operational tooling and future storage migrations can read `<data_dir>/relaygate_state.json` reliably:
    - `models`: mapping `"<tenant>::<modelId>"` to model objects
    - `policies`: mapping `"<tenant>"` to policy objects
    - `usage`: list of usage record objects
    - `closed_periods`: mapping `"<tenant>::<period>"` to ISO-8601 `closedAt` strings
    - `seen_webhooks`: mapping `"<eventId>"` to booleans
    - `completion_seq`: mapping `"<completionId>"` to integer sequences
    - `idempotency`: mapping `"<tenant>::<method>::<path>::<key>"` to cached `{ status, headers, body }` responses
    - `seq`: integer monotonic counter holding the last-assigned sequence number
  - Creating a fresh `create_app(data_dir=same_dir)` reloads all persisted state intact.
