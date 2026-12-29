# Task 12 — Cross-Language AST Expression Linter and Quality Policy

## Objective

Add a cross-language AST expression linter backed by both upstream `cucumber/cucumber-expressions@v20.2.0` AST parsers (`javascript/src` and `python/src/cucumber_expressions`) and enforce standing expression-quality rules during step registration.

## Requirements

1. **Python worker AST lint RPC (`lint_expression`)**:
   - Add `lint_expression` (requiring `protocolVersion: 2`) to the Python worker and register it in `contracts/rpc-protocol.json`.
   - Accept `{ protocolVersion: 2, expression, customTypes? }`, walk the real upstream Python `CucumberExpressionParser` AST, and validate compilation to return `{ ok, params: string[], diagnostics: Array<{ code, message }> }`.
2. **Dual-runtime linter (`engine.lintExpression`)**:
   - Add `engine.lintExpression({ expression, mode?: "check" | "strict" })` (defaulting `mode` to `"check"`).
   - Run both TypeScript and Python upstream AST parsers, verifying identical extracted parameter lists (`astParity: true` when both agree).
   - Detect and emit structured diagnostics `{ code, severity, message }` for:
     - `SYNTAX_ERROR`
     - `UNDEFINED_PARAMETER_TYPE`
     - `DUPLICATE_ALTERNATION` (repeated identical branch within a single alternation, e.g., `"eat apple/orange/apple"`)
     - `REDUNDANT_OPTIONAL` (whitespace-only optional such as `"have ( ) apples"` or identical adjacent optionals such as `"have (s)(s)"`)
     - `EXCESSIVE_PARAMETERS` (exceeding standing per-step parameter threshold)
     - `SHADOWED_BUILTIN` (referencing a built-in parameter type that has an active shadowed custom registration)
   - Return `{ ok: true, valid, params, errors, warnings, astParity }` (where `valid === (errors.length === 0)`), applying standing severity classification for `"check"` vs `"strict"` mode and enforcing check-mode gating inside `engine.registerStep` (returning `{ ok: false, error: { code: "EXPRESSION_LINT_FAILED", errors, warnings } }` on blocking errors).

## Verification

Add Python and TS tests verifying `lint_expression` AST parity, every diagnostic code (`SYNTAX_ERROR`, `UNDEFINED_PARAMETER_TYPE`, `DUPLICATE_ALTERNATION`, `REDUNDANT_OPTIONAL`, `EXCESSIVE_PARAMETERS`, `SHADOWED_BUILTIN`), `check` vs `strict` mode thresholds, and `registerStep` check-mode gating per product policy.
