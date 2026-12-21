# Task 08 — Concurrent `stdio` JSON-RPC Batch Matching and Worker Recovery

## Objective

Add single-round-trip batch matching over `stdio` JSON-RPC, harden the IPC client for concurrent in-flight calls, and add clean worker recovery and diagnostics.

## Requirements

1. **Python worker batch RPC (`match_batch`)**:
   - Add `match_batch` to the Python worker and register it in `contracts/rpc-protocol.json`.
   - Accept `{ items: Array<{ expression, text }>, customTypes? }` (and optionally `{ expression, texts, customTypes? }`) and evaluate all items in a single JSON-RPC round-trip, returning `{ results: Array<{ matched, args }> }`.
2. **Concurrent IPC safety & worker recovery**:
   - Serialize stdin writes and correlate concurrent `Promise.all` RPC calls strictly by JSON-RPC `id` so 12+ simultaneous calls resolve accurately without interleaved JSON lines.
   - If the Python worker exits unexpectedly while the engine is still open, automatically respawn a clean worker on the next call and increment a restart counter.
   - Add `engine.getWorkerStats()` returning `{ rpcVersion, totalCalls, restarts, alive }`.
3. **Catalog batch matching (`engine.matchCatalogBatch`)**:
   - Add `engine.matchCatalogBatch({ texts })` (rejecting non-array `texts` with `{ ok: false, error: { code: "INVALID_TEXTS" } }`).
   - Evaluate all texts against the catalog using a single Python `match_batch` round-trip per call (when matching candidates exist), returning `{ ok: true, count, rpcCallsDelta, results }` where each item matches `resolveStep` semantics.

## Verification

Add Python and TS tests verifying `match_batch`, 12 concurrent `Promise.all` `matchParity` calls, `matchCatalogBatch` single-round-trip batching, `INVALID_TEXTS` rejection, and `getWorkerStats()` call counting and worker respawn recovery.
