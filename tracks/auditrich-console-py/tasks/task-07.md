# Request Idempotency, Thread Safety, and `data_dir` Durability

Make AuditRich idempotent on writes, thread-safe under concurrent requests, and durable when `data_dir` is provided.

## Requirements

- Support optional `Idempotency-Key` header on `POST /audit/v1/sinks/northwind/entries` and `POST /audit/v1/sinks/vesper/entries` (and subsequent sink entry routes).
  - Replaying the same `(workspaceId, method, path, Idempotency-Key)` returns the exact cached response without creating duplicate entries.
- Ensure all shared in-memory state and persistence operations are thread-safe under concurrent requests.
- When `data_dir` is supplied to `create_audit_app(data_dir=...)`, atomically persist entries, policies, quotas, closed periods, revocations, archive batches, and idempotency receipts to `auditrich_state.json` inside `data_dir` so concurrent or interrupted writes cannot corrupt state.
- Fresh `create_audit_app(data_dir=same_dir)` reloads all persisted state intact.
