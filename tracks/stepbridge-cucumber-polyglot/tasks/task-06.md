# Task 06 — Step Definition Catalog and Deterministic Ambiguity Resolution

## Objective

Add an indexed step-definition catalog with deterministic cross-language step resolution and fail-closed ambiguity handling.

## Requirements

1. **Catalog CRUD**:
   - Add `engine.registerStep({ id, expression, tags?, priority?, dialect? })`:
     - Validate non-empty `id` and `expression` (`INVALID_STEP`).
     - Default `dialect` to `"Dialect-CucumberV20"`, `tags` to `[]`, and `priority` to `0`. (While `LegacyRegexDialectV1` remains active, also accept `dialect: "LegacyRegexDialectV1"`.)
     - Compile/validate `"Dialect-CucumberV20"` expressions at registration time (returning normalized errors on invalid syntax or undefined types).
     - Return `{ ok: true, step: { id, expression, dialect, tags, priority, version: 1 } }`.
   - Add `engine.getStep({ id })` returning `{ ok: true, step }` or `{ ok: false, error: { code: "NOT_FOUND", id } }`.
   - Add `engine.listSteps({ tag? } = {})` returning `{ ok: true, steps }` sorted lexicographically by `id` (optionally filtered by `tag`).
2. **Deterministic step resolution (`engine.resolveStep`)**:
   - Add `engine.resolveStep({ text })` matching `text` against all registered catalog steps across both TypeScript and Python runtimes.
   - Return `{ ok: true, status: "matched" | "unmatched" | "ambiguous", match, candidates, shadowedCandidates? }` applying standing priority, specificity, and tie-breaking policy when multiple catalog steps match the same text.

## Verification

Add TS tests covering step registration/listing/tag filtering, unmatched resolution, single-match cross-language parity, priority and literal-specificity tie-breaking, and fail-closed ambiguity detection per product policy.
