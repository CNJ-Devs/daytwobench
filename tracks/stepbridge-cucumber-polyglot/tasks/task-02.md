# Task 02 — Cross-Language Custom Parameter Types and Upstream Parity

## Objective

Add tenant-scoped custom parameter types registered identically in both the TypeScript control plane and the Python evaluation worker.

## Requirements

1. **Control plane endpoint**:
   - `POST /v1/parameter-types` with `{ name, regexp }` (authenticated) registers a custom parameter type for the tenant and returns HTTP `201` with `{ parameterType: { name, regexp } }`.
   - Reject missing/invalid `name` or invalid `regexp` with HTTP `400` `{ error: "invalid_parameter_type" }`.
   - Scope registered custom parameter types strictly by tenant; never leak one tenant's custom types into another tenant's expression creation or matching.
   - When creating expressions (`POST /v1/expressions`) or matching (`POST /v1/expressions/match`), include the tenant's registered custom parameter types (passing `customTypes: [{ name, regexp }]` to the Python worker over `stdio` JSON-RPC).
2. **Python worker JSON-RPC contract**:
   - Accept optional `customTypes: [{ "name": string, "regexp": string }]` on `match` RPC requests and register each custom parameter type with the upstream Python `cucumber_expressions` parser (returning the matched string value) before compiling and matching the expression.
   - Non-matching inputs must return `{ matched: false, args: [] }`.
   - Keep all 24 verified cases in `contracts/upstream-conformance.json` passing on both TS and Python.

## Verification

Add Python and TS tests verifying invalid parameter-type rejection (`400`), tenant-isolated custom `{color}` parameter matching and non-matching over `stdio` JSON-RPC, and full upstream conformance parity.
