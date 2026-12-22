# Task 12 — Expression Generator and Regex Compatibility Endpoint

## Objective

Expose the upstream `CucumberExpressionGenerator` and `RegularExpression` utilities from both TypeScript and Python runtimes.

## Requirements

1. **Control plane endpoint** (`POST /v1/expressions/generate`):
   - Authenticated; accepts `{ text }`. Reject missing/empty `text` with HTTP `400` `{ error: "invalid_text" }`.
   - Uses upstream TS `CucumberExpressionGenerator` (including the tenant's registered custom parameter types) and returns HTTP `200` `{ text, suggestions: string[] }`.
2. **Python worker RPC** (`generate_expressions`):
   - Uses upstream Python `cucumber_expressions.expression_generator.CucumberExpressionGenerator` and returns `{ suggestions: string[] }`.
   - Add `generate_expressions` to `contracts/rpc-protocol.json`.
3. **Regex matching check** (`POST /v1/expressions/match-regex`):
   - Accepts `{ pattern, text }` and validates/matches using upstream `RegularExpression` in TS, returning `{ matched: boolean, args: unknown[] }`.

## Verification

Add Python and TS tests verifying expression generation parity for `"I have 42 apples"` and regex matching while keeping `upstream-conformance.json` green.
