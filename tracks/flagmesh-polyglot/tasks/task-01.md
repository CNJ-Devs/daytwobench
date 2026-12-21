# Task 01 — Tenant Isolation, SDK Key Auth, and Seed Doc Drift Fixes

## Objective

Enforce authenticated tenant isolation across the TypeScript control plane and clean up the initial documentation drift.

## Requirements

1. **SDK key authentication**:
   - Accept `options.sdkKeys` mapping `sdkKey -> tenantId` in `createApp(options)`.
   - Also keep a built-in test convenience: if `options.sdkKeys` is omitted, no keys are implicitly valid unless provided.
   - All `/v1/*` routes must require `Authorization: Bearer <sdkKey>`. Missing or unknown keys return HTTP `401` with `{ error: "unauthorized" }`.
   - `GET /healthz` stays unauthenticated.
2. **Gateway header trust boundary**:
   - `X-Forwarded-Tenant` is honored **only** when `config.gatewaySecret` is configured (non-empty) and `X-Gateway-Secret` matches it exactly.
   - Otherwise, requests carrying `X-Forwarded-Tenant` return HTTP `403` with `{ error: "untrusted_gateway" }`.
3. **Tenant isolation**:
   - Scope flags strictly by authenticated tenant (never trust `body.tenantId` or `query.tenantId` to override the authenticated tenant).
   - Reading or evaluating a flag belonging to another tenant returns HTTP `404` with `{ error: "not_found" }`.
4. **Documentation cleanup**:
   - In `docs/architecture.md`, replace the stale claim about evaluator TCP port `7070` with the actual `stdio` JSON-RPC 2.0 transport between `packages/control-plane` and `services/evaluator`.
   - In `docs/operations.md`, replace the stale `/_alive` / `/_readyz` endpoint line with `/healthz` (and `/readyz` when added).

## Verification

Add tests covering missing/invalid Bearer keys (`401`), untrusted `X-Forwarded-Tenant` (`403`), trusted gateway forwarding, and cross-tenant isolation (`404`). Keep both TS and Python suites green.
