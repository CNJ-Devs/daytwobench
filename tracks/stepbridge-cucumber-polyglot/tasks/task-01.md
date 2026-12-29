# Task 01 — Dual-Runtime Conformance Parity Runner and Architecture Doc Alignment

## Objective

Add dual-runtime parity verification across the upstream TypeScript (`javascript/src`) and Python (`python/src/cucumber_expressions`) runtimes, eliminate wrapper-level divergence on the 24-case upstream conformance corpus, and correct the stale transport documentation.

## Requirements

1. **Dual-runtime matching (`engine.matchParity`)**:
   - Add `engine.matchParity({ expression, text })` executing both upstream TypeScript `CucumberExpression` and the Python worker's `match` RPC over `stdio` JSON-RPC 2.0.
   - Return `{ ok: true, parity: boolean, ts: { matched, args }, python: { matched, args }, matched, args }` where `parity` is `true` only when both runtimes produce identical `matched` and deeply equal `args`.
   - Ensure both runtimes preserve exact empty-string captures (`""`) and exact input whitespace (do not strip trailing spaces or convert `""` to `null`).
2. **Upstream conformance suite runner (`engine.runConformanceSuite`)**:
   - Add `engine.runConformanceSuite(cases?)` defaulting to all 24 cases in `contracts/upstream-conformance.json`.
   - Return `{ ok: true, total, passed, failed, allParity, results }` where every item reports `{ name, passed, parity, ts, python, expectedArgs }`.
   - All 24 upstream conformance cases must pass with `passed === 24`, `failed === 0`, and `allParity === true`.
3. **Architecture documentation drift fix**:
   - Update `docs/architecture.md` to replace the stale per-step embedded subprocess CLI claim with the actual long-lived newline-delimited `stdio` JSON-RPC 2.0 transport between the TypeScript engine and Python worker.

## Verification

Add TS and Python tests verifying `matchParity` (including empty-string captures and trailing whitespace sensitivity), full 24-case `runConformanceSuite()` parity, and clean `docs/architecture.md` transport documentation.
