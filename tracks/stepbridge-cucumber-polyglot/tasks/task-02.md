# Task 02 — Cross-Language Custom Parameter Type Registry and Regex Validation

## Objective

Add a custom parameter-type registry synchronized across both the TypeScript engine and the Python `stdio` JSON-RPC worker so domain types like `{uuid}`, `{semver}`, and `{money}` match identically in both languages.

## Requirements

1. **Registration & listing API**:
   - Add `engine.registerParameterType({ name, regexps, typeHint?, preferForRegexpMatch?, useForSnippets?, overwrite? })`:
     - Accept `regexps` as either a single non-empty regex string or a non-empty `string[]` of regex strings.
     - Validate `name` matches `/^[a-zA-Z][a-zA-Z0-9_-]*$/` and every pattern compiles as a valid regular expression; reject invalid inputs with `{ ok: false, error: { code: "INVALID_PARAMETER_TYPE", message } }`.
     - Reject duplicate custom type names with `{ ok: false, error: { code: "DUPLICATE_PARAMETER_TYPE", name, message } }` unless `overwrite: true` is passed.
     - Return `{ ok: true, parameterType: { name, regexps, typeHint, preferForRegexpMatch, useForSnippets } }` (defaulting `typeHint: "string"`, `preferForRegexpMatch: false`, `useForSnippets: true`).
   - Add `engine.listParameterTypes()` returning `{ ok: true, parameterTypes }` sorted lexicographically by `name`.
2. **Cross-language execution**:
   - Update `engine.matchExpression` and `engine.matchParity` to include all registered custom parameter types in both the TypeScript `ParameterTypeRegistry` and outbound Python worker `match` RPC calls (`customTypes` param).
   - Update the Python worker `match` handler to accept optional `customTypes` and register each custom type on the upstream Python `ParameterTypeRegistry` before compiling and matching.
   - Keep all 24 cases in `contracts/upstream-conformance.json` passing with `allParity === true`.

## Verification

Add TS and Python tests verifying custom `{uuid}` and `{semver}` registration, invalid name/regex rejection (`INVALID_PARAMETER_TYPE`), duplicate rejection (`DUPLICATE_PARAMETER_TYPE`) vs `overwrite: true`, matching and non-matching parity in both runtimes, and full upstream conformance parity.
