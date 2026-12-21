# Task 18 — Custom Parameter-Type Deprecation and Safe Deletion Lifecycle

## Objective

Enable teams to deprecate custom parameter types gracefully and safely delete unused types without breaking active step definitions.

## Requirements

1. **Deprecate custom parameter type (`engine.deprecateParameterType`)**:
   - Add `engine.deprecateParameterType({ name, replacement?, sunsetRelease? })`:
     - Unknown type returns `{ ok: false, error: { code: "NOT_FOUND", name } }`.
     - Mark the custom parameter type `deprecated: true` (preserving `replacement` and `sunsetRelease` when provided), persist to `dataDir` if configured, and return `{ ok: true, parameterType }`.
     - Enforce standing deprecation policy on:
       - New `engine.registerStep` calls and `engine.updateStep` calls referencing a deprecated parameter type.
       - Existing steps matching via `engine.matchParity` and `engine.resolveStep` (attaching sorted deduplicated `deprecatedTypes` on matches using deprecated custom types).
2. **Delete custom parameter type (`engine.deleteParameterType`)**:
   - Add `engine.deleteParameterType({ name })`:
     - Unknown type returns `{ ok: false, error: { code: "NOT_FOUND", name } }`.
     - Enforce standing dependency-safe deletion policy before removing the type, persisting, and returning `{ ok: true, deleted: true, name }`.

## Verification

Add TS tests covering deprecation metadata persistence across `dataDir` restarts, blocking new/updated steps referencing deprecated types, continuing matches on existing steps with `deprecatedTypes`, safe deletion of unused types, and fail-closed rejection when deleting referenced types per product policy.
