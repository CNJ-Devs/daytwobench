# `eu-west` Regional Rollout and Diagnostics

Roll AuditRich's default deployment region to `eu-west` and expose an internal diagnostics endpoint.

## Requirements

- **Synchronize deployment configs** to `eu-west`:
  - `compose.yml`: `AUDIT_REGION=eu-west` (no stale `us-east`).
  - `Caddyfile`: ensure no stale `us-east` reference remains.
  - `env.contract.json`: `region: "eu-west"`.
  - `docs/operations.md`: document `eu-west` as the active default region.
- Ensure the default runtime region resolves to `"eu-west"` when `AUDIT_REGION` is unset.
- Add `GET /internal/diagnostics` (guarded by `X-Gateway-Secret`, `403 UNTRUSTED_GATEWAY` otherwise) returning `200` with `{ region, vaultNamespace, port, draining, activeSinks }` (listing currently active sink display names in onboarding order).
