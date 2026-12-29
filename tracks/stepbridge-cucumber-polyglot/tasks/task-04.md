# Task 04 — Parameter-Type Conflict Detection and Regex Priority Policy

## Objective

Guard custom parameter-type registrations against built-in shadowing and conflicting preferential regexes, and expose a deterministic conflict analyzer.

## Requirements

1. **Built-in shadowing and preferential conflict enforcement**:
   - Extend `engine.registerParameterType({ ..., allowShadow?: boolean })` to enforce standing policy for:
     - Custom parameter types whose names shadow core built-in Cucumber Expressions parameter types (`int`, `float`, `word`, `string`).
     - Custom parameter types whose regex patterns collide with already-registered custom types, taking `preferForRegexpMatch` priority into account.
2. **Conflict analyzer (`engine.analyzeTypeConflicts`)**:
   - Add `engine.analyzeTypeConflicts()` returning `{ ok: true, shadowedBuiltins: string[], overlaps: Array<{ typeA, typeB, pattern, severity }> }` sorted deterministically (shadowed built-ins lexicographically; overlaps by `(typeA, typeB, pattern)`).
   - Ensure non-conflicting registrations continue matching cleanly across both TypeScript and Python runtimes.

## Verification

Add TS tests covering built-in shadow handling (with and without `allowShadow`), preferential vs non-preferential regex overlap behavior according to product policy, deterministic `analyzeTypeConflicts()` output, and continued matching parity.
