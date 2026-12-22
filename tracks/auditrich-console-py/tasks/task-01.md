# Gateway Trust Boundary, Workspace Isolation, and Seed Doc Drift Fixes

Harden AuditRich's workspace resolution middleware and reconcile stale statements in the docs we are touching.

## Requirements

- **Gateway trust boundary**:
  - Enforce the gateway trust boundary so `X-Forwarded-Workspace` is trusted **only** when `env["GATEWAY_SECRET"]` is configured (non-empty) and matches `X-Gateway-Secret` verbatim.
  - Whenever `X-Forwarded-Workspace` is present with a missing, mismatched, or unconfigured `GATEWAY_SECRET`, reject the request with `403` and `{"errorCode": "UNTRUSTED_GATEWAY"}`.
  - Remove any obsolete gateway-secret `TODO` comments once resolved.
- **Workspace isolation**:
  - Keep `X-Workspace-Id` required (`400 MISSING_WORKSPACE`) when `X-Forwarded-Workspace` is absent.
  - Fix `GET /audit/v1/sinks/northwind/summary` so it never leaks another workspace's entries.
- **Documentation drift cleanup**:
  - Fix `docs/rendering-policy.md` so it accurately reflects the real default enterprise console width cap (`80` columns, not `132`).
  - Fix `docs/operations.md` so it accurately documents `/healthz` (not `/_internal/alive`) on port `8080`.
- Keep all upstream Rich compatibility tests passing.
