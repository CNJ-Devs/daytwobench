# Task 01 — Idempotent Batch Posting & Drift Fix

Add `postBatch(store, batchId, entries)` exported from `src/ledger.mjs`:

1. Validate `entries`:
   - If `entries` is empty (`entries.length === 0`), return `{ ok: false, errorCode: "EMPTY_BATCH", status: 400 }`.
   - Enforce `MAX_BATCH_SIZE` from `src/store.mjs` (`50`). If `entries.length > MAX_BATCH_SIZE`, return `{ ok: false, errorCode: "BATCH_TOO_LARGE", status: 400 }`.
2. Idempotency by `batchId`:
   - If `batchId` has not been seen, persist each entry using the same record normalization as `postEntry` (preserving `id`, `amountCents`, uppercased `currency`, `source`, and `partnerNote`), store the normalized batch under `store.batches`, and return `{ ok: true, status: 201, duplicate: false, batchId, entries: normalized }`.
   - If `batchId` already exists with **identical** normalized entries, do NOT append duplicates; return `{ ok: true, status: 200, duplicate: true, batchId, entries: existing }`.
   - If `batchId` already exists with **different** normalized entries, return `{ ok: false, errorCode: "IDEMPOTENCY_CONFLICT", status: 409 }`.
3. Documentation hygiene:
   - Update the batch limit in `docs/operations.md` to match `MAX_BATCH_SIZE`.
4. Add unit tests covering all cases above. Keep existing tests passing.
