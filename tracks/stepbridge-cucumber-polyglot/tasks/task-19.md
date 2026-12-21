# Task 19 — Feature-Step Coverage Matrix and Orphaned-Step Audit

## Objective

Add a dual-runtime feature-step coverage matrix auditor that evaluates a corpus of feature-file step lines against the catalog, detects unmatched, ambiguous, orphaned, and deprecated usages, and enforces standing coverage-gate policy.

## Requirements

1. **Coverage matrix audit (`engine.auditCoverage`)**:
   - Add `engine.auditCoverage({ featureSteps, strictGate?, failOnOrphans? })` where `featureSteps` is `Array<{ file: string, line: number, text: string }>` (reject non-array `featureSteps` with `{ ok: false, error: { code: "INVALID_FEATURE_STEPS" } }`).
   - Evaluate every feature step against the catalog in both TypeScript and Python runtimes (verifying parity; fail with `{ ok: false, error: { code: "RUNTIME_PARITY_MISMATCH" } }` if runtimes disagree).
   - Classify each entry into `{ file, line, text, status: "matched" | "unmatched" | "ambiguous", stepId?, args?, candidates?, deprecatedTypes? }`.
   - Identify:
     - `orphanedSteps`: sorted catalog step IDs matched by zero feature steps.
     - `deprecatedUsages`: entries matching steps that reference one or more deprecated custom parameter types (preserving input order).
   - Return:
     ```json
     {
       "ok": true,
       "passed": true,
       "totalFeatureSteps": 3,
       "matchedCount": 3,
       "unmatchedCount": 0,
       "ambiguousCount": 0,
       "catalogStepCount": 4,
       "exercisedCatalogSteps": 3,
       "orphanedSteps": ["unused-step"],
       "deprecatedUsages": [],
       "parity": true,
       "entries": [...]
     }
     ```
   - Compute `passed` according to standing coverage-gate policy for `strictGate` and `failOnOrphans`.

## Verification

Add TS tests covering matched/unmatched/ambiguous classification, `orphanedSteps` detection, `deprecatedUsages` tracking, `strictGate` with and without `failOnOrphans` per product policy, and `INVALID_FEATURE_STEPS` rejection.
