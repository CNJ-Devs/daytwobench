# Gateway Trust Boundary, Tenant Isolation, and Seed Doc Drift Fixes

Harden CorpEdge's tenant resolution middleware and reconcile stale statements in the docs we are touching.

## Requirements

- **Gateway trust boundary**:
  - Ensure `X-Forwarded-Corp-Tenant` is trusted **only** when `env.GATEWAY_SECRET` is configured (non-empty) and matches `X-Gateway-Secret` verbatim.
  - Whenever `X-Forwarded-Corp-Tenant` is present with a missing, mismatched, or unconfigured `GATEWAY_SECRET`, reject the request with `403` and `{ errorCode: "UNTRUSTED_GATEWAY" }`.
  - Clean up any resolved gateway-trust `TODO` comments once implemented.
- **Tenant isolation**:
  - Keep `X-Corp-Tenant` required (`400 MISSING_TENANT`) when `X-Forwarded-Corp-Tenant` is absent.
  - Ensure partner summary responses never leak another tenant's dispatches.
- **Documentation drift cleanup**:
  - Fix `docs/architecture.md` so it accurately reflects the real default tenant rate quota (`120` requests per minute, not `600`).
  - Fix `docs/operations.md` so it accurately documents `/healthz` (not `/_internal/ping`) on port `8080`.
- Keep all upstream Hono compatibility tests passing.
