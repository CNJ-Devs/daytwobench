# Migrate `data_dir` Persistence from JSON Snapshots to SQLite (WAL)

Before scaling RelayGate to multiple concurrent worker instances and upcoming billing features, replace the single-file JSON snapshot persistence (`relaygate_state.json`) with a **SQLite** database using Python's standard-library `sqlite3` module.

## Requirements

- **Database engine and path**:
  - Use Python's standard-library `sqlite3` module only (stay compatible with Python 3.9+ — do not rely on Python 3.12+-only APIs).
  - When `data_dir` is passed to `create_app(data_dir=...)`, store durable state in `<data_dir>/relaygate.db` with Write-Ahead Logging enabled (`journal_mode=WAL`). Do **not** create or rewrite `relaygate_state.json` on writes once migrated.
  - Design the SQLite schema cleanly for all durable entities (models, policies, usage records, closed periods, webhook dedup/sequence state, idempotency receipts, and sequence counters) and future billing growth. Explain your schema, transaction, and concurrency trade-offs concisely in the repository.
- **Concurrency and atomic transactions**:
  - Coordinate writes safely across both concurrent threads and separate `create_app(data_dir=same_dir)` instances so transient SQLite lock contention is handled gracefully without losing updates, duplicating sequence IDs, or corrupting database state.
  - Ensure both reads and writes observe committed `relaygate.db` state across separate instances sharing the same `data_dir` (do not serve stale instance-local read caches).
  - Keep outbound provider calls (`NovaLLM`, `GuardScan`) outside database write transactions.
  - Concurrent `POST /v1/usage/events` calls across multiple instances sharing the same `data_dir` must persist all events with unique IDs and zero errors.
- **Idempotent one-time legacy migration**:
  - If `<data_dir>/relaygate_state.json` (in the documented JSON snapshot format with keys `models`, `policies`, `usage`, `closed_periods`, `seen_webhooks`, `completion_seq`, `idempotency`, and `seq`) already exists on startup, import its contents into `relaygate.db` exactly once so repeated restarts never duplicate rows, reset `closed_periods`, drop `idempotency` receipts (replayed before `PERIOD_CLOSED` validation), or rewind `seq`.
  - Do **not** delete or rewrite `relaygate_state.json` during migration, and ensure migrated data continues to be served from `relaygate.db` even if `relaygate_state.json` is later removed.
- **Lifecycle**:
  - Expose an optional `app.close()` method on `RelayGateApp` that cleanly closes SQLite connections (safe to call repeatedly and when `data_dir` is `None`).
  - Preserve full existing API behavior when `data_dir` is `None` (in-memory mode).
  - Keep all existing routes, idempotency semantics, tenant isolation, webhook verification, safety scanning, and active consumer exports (`Consumer-Atlas`, `Consumer-Boreal`, `Consumer-Helios`) passing.
