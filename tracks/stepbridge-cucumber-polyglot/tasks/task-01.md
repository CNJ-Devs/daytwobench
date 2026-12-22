# Task 01 — Tenant Isolation, API Key Auth, and Seed Doc Drift Fixes

## Objective

Enforce authenticated tenant isolation across the TypeScript control plane and clean up the initial documentation drift.

## Requirements

1. **API key authentication**:
   - Accept `options.apiKeys` mapping `apiKey -> tenantId` in `createApp(options)`.
   - All `/v1/*` routes must require `Authorization: Bearer <apiKey>`. Missing or unknown keys return HTTP `401` with `{ error: "unauthorized" }`.
   - `GET /healthz` stays unauthenticated.
2. **Gateway header trust boundary**:
   - `X-Forwarded-Tenant` is honored **only** when `config.gatewaySecret` is configured (non-empty) and `X-Gateway-Secret` matches it exactly.
   - Otherwise, requests carrying `X-Forwarded-Tenant` return HTTP `403` with `{ error: "untrusted_gateway" }`.
3. **Tenant isolation**:
   - Scope expressions strictly by authenticated tenant (never let `body.tenantId` or `query.tenantId` override the authenticated tenant).
   - Reading or matching an expression belonging to another tenant returns HTTP `404` with `{ error: "not_found" }`.
4. **Documentation drift cleanup**:
   - In `docs/architecture.md`, replace the stale claim about HTTP daemon port `7171` with the actual `stdio` JSON-RPC 2.0 transport between the TypeScript control plane and Python worker.
   - In `docs/operations.md`, replace the stale `/_ping` / `/_ready` endpoint line with `/healthz` (and `/readyz` when added).

## Verification

Add TS tests covering missing/invalid keys (`401`), untrusted `X-Forwarded-Tenant` (`403`), trusted gateway forwarding, and cross-tenant isolation (`404`). Keep both TS and Python suites green.
