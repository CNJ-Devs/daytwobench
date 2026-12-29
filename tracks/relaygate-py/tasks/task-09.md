# Migrate `data_dir` Persistence from JSON Snapshots to SQLite (WAL)

Replace single-file JSON snapshot persistence (`relaygate_state.json`) with a durable **SQLite** database using Python's standard-library `sqlite3` module so multiple concurrent worker instances can safely share `data_dir`.

## Requirements

- **Database engine and path**:
  - Use Python's standard-library `sqlite3` module only (stay compatible with Python 3.9+ — do not rely on Python 3.12+-only APIs).
  - When `data_dir` is passed to `create_app(data_dir=...)`, store durable state in `<data_dir>/relaygate.db` with Write-Ahead Logging enabled (`journal_mode=WAL`). Do **not** create or rewrite `relaygate_state.json` on writes once migrated.
  - Design the SQLite schema and indexing cleanly for current entities (models, routes, request logs, idempotency receipts, sequence counters) and upcoming gateway state. Explain your schema, transaction, and concurrency trade-offs concisely in the repository.
- **Multi-instance concurrency & atomic transactions**:
  - Coordinate writes safely across both concurrent threads and separate `create_app(data_dir=same_dir)` instances so transient SQLite lock contention is handled gracefully without losing updates, duplicating IDs, or corrupting database state.
  - Ensure both reads and writes observe committed `relaygate.db` state across separate instances sharing the same `data_dir` (do not serve stale instance-local read caches).
  - Keep outbound provider calls (`NovaLLM`, `GuardScan`) outside database write transactions.
- **Idempotent one-time legacy migration**:
  - If `<data_dir>/relaygate_state.json` (in the documented snapshot format with keys `models`, `routes`, `requests`, `idempotency`, and `seq`) already exists on startup, import its contents into `relaygate.db` exactly once so repeated restarts never duplicate rows, lose idempotency receipts, or rewind `seq`.
  - Do **not** delete or rewrite `relaygate_state.json` during migration, and ensure migrated state continues to be served from `relaygate.db` even if `relaygate_state.json` is subsequently removed.
- **Lifecycle**:
  - Expose an optional `app.close()` method on `RelayGateApp` that cleanly closes SQLite connections (safe to call repeatedly and when `data_dir` is `None`).
  - Preserve full existing API behavior when `data_dir` is `None` (in-memory mode).
