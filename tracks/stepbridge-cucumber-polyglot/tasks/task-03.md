# Task 03 — Cross-Language Transformer Coercion and Conformance Doc Alignment

## Objective

Support deterministic cross-language value coercion via `typeHint` transformers on custom parameter types in both TypeScript and Python, and fix the stale coercion claim in `docs/conformance-guide.md`.

## Requirements

1. **Typed cross-language transformers (`typeHint`)**:
   - Support `typeHint` values `"string"` (default), `"integer"`, `"decimal"`, `"boolean"`, and `"money"` in both TypeScript and Python runtimes:
     - `"string"`: raw matched string.
     - `"integer"`: base-10 integer (`number` in TS, `int` in Python; reject non-integers or overflows).
     - `"decimal"`: finite floating-point number (`number` in TS, `float` in Python; reject `NaN`/`Infinity`).
     - `"boolean"`: case-insensitive `"true"` -> `true`, `"false"` -> `false` (reject other strings).
     - `"money"`: parses `"<ISO3> <AMOUNT>"` (e.g., `"USD 19.95"`, `"EUR 100"`, `"GBP 0.05"` where currency is 3 uppercase ASCII letters and amount has at most 2 decimal places) into exact integer minor units `{ currency: "USD", amountMinor: 1995 }` identically in TS and Python (avoiding floating-point rounding bugs like `19.95 * 100`).
   - Reject unknown `typeHint` values at registration time with `{ ok: false, error: { code: "INVALID_TYPE_HINT", typeHint, message } }`.
2. **Coercion failure isolation**:
   - When a custom parameter-type regex matches text that fails transformer coercion (for example, `typeHint: "integer"` with regex `[a-z0-9]+` matching `"abc"`), return `{ ok: false, error: { code: "TRANSFORM_ERROR", parameterType, message } }` cleanly in both `matchExpression` and `matchParity` without crashing or terminating the Python worker.
3. **Conformance documentation drift fix**:
   - Update `docs/conformance-guide.md` to remove the stale claim that custom parameter type coercion always returns raw unparsed strings, documenting the supported typed coercions instead.

## Verification

Add TS and Python tests verifying exact cross-language parity for `"integer"`, `"decimal"`, `"boolean"`, and `"money"` (including exact minor-unit conversion for `"USD 19.99"` and `"EUR 100"`), invalid `typeHint` rejection, `TRANSFORM_ERROR` recovery without worker crash, and updated `docs/conformance-guide.md`.
