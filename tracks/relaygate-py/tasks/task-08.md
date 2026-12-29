# Idempotency Keys, Concurrent Write Safety, and JSON Snapshot Durability

Make RelayGate safe under concurrent requests, idempotent on retried completions, and durable across restarts when `data_dir` is provided.

## Requirements

- **Request idempotency**:
  - Support optional `Idempotency-Key` header on `POST /v1/chat/completions`.
  - Repeating the same `(projectId, method, path, Idempotency-Key)` returns the exact cached status and response body without creating duplicate request log entries or making duplicate upstream LLM calls.
  - Idempotency keys are strictly isolated by `(projectId, method, path, Idempotency-Key)`.
- **Concurrency safety**:
  - Ensure concurrent multi-threaded requests to a shared `RelayGateApp` instance never lose updates, produce duplicate IDs, or corrupt persisted state.
- **JSON snapshot persistence**:
  - When `data_dir` is passed to `create_app(data_dir=...)`, atomically persist durable state to `<data_dir>/relaygate_state.json` so partial or corrupted files cannot occur on writes.
  - Use the following documented snapshot schema so operational tooling and upcoming storage migrations can read `<data_dir>/relaygate_state.json` reliably:
    - `models`: mapping `"<projectId>::<modelId>"` to model objects
    - `routes`: mapping `"<projectId>::<routeId>"` to routing profile objects
    - `requests`: list of request execution log objects
    - `idempotency`: mapping `"<projectId>::<method>::<path>::<key>"` to cached `{ status, headers, body }` responses
    - `seq`: integer monotonic counter holding the last-assigned sequence number
  - Creating a fresh `create_app(data_dir=same_dir)` reloads all persisted state intact.
