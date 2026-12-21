# Task 17 — Cross-Step Parameter-Type Dependency Graph and Impact Analysis

## Objective

Build a deterministic cross-step parameter-type dependency graph backed by dual-runtime AST parameter extraction so teams can inspect which step definitions rely on any custom parameter type before modifying or deprecating it.

## Requirements

1. **Per-type impact analysis (`engine.getParameterTypeImpact`)**:
   - Add `engine.getParameterTypeImpact({ name })`:
     - Return `{ ok: false, error: { code: "NOT_FOUND", name } }` if `name` is not a registered custom parameter type.
     - Extract parameter references from every catalog step using the upstream AST parser (verifying parity with Python `lint_expression`) and return:
       ```json
       {
         "ok": true,
         "name": "sku",
         "deprecated": false,
         "referencingSteps": ["step-a", "step-b"],
         "referenceCount": 2,
         "byTag": {
           "checkout": ["step-a"]
         }
       }
       ```
     - `referencingSteps` must be sorted lexicographically; `referenceCount` counts total placeholder occurrences across all referencing steps (including repeated occurrences of `{name}` in the same step); `byTag` maps each tag present on referencing steps (sorted keys) to sorted step IDs.
2. **Full catalog dependency graph (`engine.getDependencyGraph`)**:
   - Add `engine.getDependencyGraph()` returning `{ ok: true, nodes: { types: string[], steps: string[] }, edges: Array<{ stepId, parameterType, positions: number[] }> }` where `nodes.steps` lists all catalog step IDs sorted lexicographically, `nodes.types` lists only parameter types referenced by at least one edge (both built-in and custom, excluding unreferenced custom types) sorted lexicographically, and `edges` (covering all parameter placeholders, built-in and custom) are sorted lexicographically by `(stepId, parameterType)` with 0-based `positions` in ascending order.

## Verification

Add TS tests covering `getParameterTypeImpact` (multi-occurrence `referenceCount`, `byTag` grouping, unknown type `NOT_FOUND`) and deterministic `getDependencyGraph` node/edge ordering across catalog updates.
