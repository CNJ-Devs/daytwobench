# Task 05 — Cross-Language Error Normalization and Syntax Diagnostics

## Objective

Standardize expression compilation and matching error codes identically across TypeScript and Python runtimes so invalid syntax and undefined parameter types never produce runtime-specific divergence or destabilize the worker.

## Requirements

1. **Dual-runtime compilation verifier (`engine.compileExpression`)**:
   - Add `engine.compileExpression({ expression })` compiling `expression` in both TypeScript and Python (using the registered custom parameter types).
   - On success, return `{ ok: true, expression, sourceRegex: { ts, python }, parameterTypes: string[], parity: true }`.
   - On failure, normalize errors identically across both runtimes into `{ ok: false, error: { code, expression, parameterType?, tsMessage, pyMessage, errorParity: boolean } }`:
     - Syntax errors (unclosed `{`, nested optionals `((...))`, invalid escaping, alternating parameter/optional syntax errors) -> `code: "SYNTAX_ERROR"`.
     - Undefined parameter type `{missing}` -> `code: "UNDEFINED_PARAMETER_TYPE"`, `parameterType: "missing"`.
2. **Normalized errors in `engine.matchParity`**:
   - Ensure `engine.matchParity({ expression, text })` returns the same normalized `SYNTAX_ERROR` and `UNDEFINED_PARAMETER_TYPE` error codes with `errorParity: true` when given invalid expressions.
   - Verify the Python `stdio` JSON-RPC worker stays alive and serves subsequent valid `match` requests cleanly after syntax and undefined-type errors.

## Verification

Add TS and Python tests covering `compileExpression` valid compilation, `SYNTAX_ERROR` parity (unclosed `{`, nested optionals), `UNDEFINED_PARAMETER_TYPE` parity with extracted `parameterType`, and post-error worker continuity.
