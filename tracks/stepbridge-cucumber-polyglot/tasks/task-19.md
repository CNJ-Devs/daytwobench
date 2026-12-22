# Task 19 — Cross-Language AST Expression Linter and Quality Policy

## Objective

Add a cross-language expression linter backed by both upstream `cucumber/cucumber-expressions@v20.2.0` parsers (`javascript/src` and `python/src/cucumber_expressions`) so teams can validate expression quality before registration.

## Requirements

1. Add Python worker `stdio` JSON-RPC method `lint_expression` (requiring `protocolVersion: 2`) and register it in `contracts/rpc-protocol.json`:
   - Accepts `{ protocolVersion: 2, expression, customTypes? }`.
   - Parses and validates `expression` with the upstream Python `cucumber_expressions` library to return `{ ok, params: string[], errorCode?: string, message?: string }`.
2. Add `POST /v1/expressions/lint` (authenticated, tenant-isolated) accepting `{ expression, mode?: "check" | "strict" }` (default `"check"`):
   - Run both TS and Python upstream parsers to verify parameter-list AST parity (`astParity: true` when both agree).
   - Emit structured diagnostics `{ code, severity, message }` for:
     - `INVALID_SYNTAX`
     - `UNDEFINED_PARAMETER_TYPE`
     - `SHADOWED_BUILTIN` (custom parameter type whose name matches built-in `int`, `float`, or `word`; `POST /v1/parameter-types` must accept registering such names so linting can detect and report `SHADOWED_BUILTIN` cleanly without failing)
     - `EXCESSIVE_PARAMETERS`
   - Apply severity classification, HTTP status codes, and `POST /v1/expressions` lint gating according to standing expression-quality policy.

## Verification

Add Python and TS tests verifying AST parity, syntax/undefined diagnostics, `check` vs `strict` mode behavior (including boundary parameter counts), tenant isolation, and expression registration enforcement per product policy.
