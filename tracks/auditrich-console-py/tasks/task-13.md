# Port Migration 8080 to 9195, Readiness Probe, and Drain Mode

Migrate AuditRich's runtime port from `8080` to `9195` across all deployment configs and add readiness and drain endpoints.

## Requirements

- **Synchronize all 4 ops files** to port `9195`:
  - `compose.yml`: port mapping, `AUDIT_PORT=9195`, healthcheck `/readyz` (no stale `8080`).
  - `Caddyfile`: upstream `auditrich:9195` (no stale `8080`).
  - `env.contract.json`: `port: 9195`, `readinessPath: "/readyz"`.
  - `docs/operations.md`: document port `9195`, `/readyz`, and `/internal/drain` (keep `/healthz` documented).
- Ensure the default runtime port resolves to `9195` when `AUDIT_PORT` is unset.
- Add `GET /readyz` (unauthenticated): returns `200 {"ready": True, "draining": False}` normally, `503 {"ready": False, "draining": True}` when draining.
- Add `POST /internal/drain` (guarded by `X-Gateway-Secret`, `403 UNTRUSTED_GATEWAY` otherwise) with body `{ draining: bool }`, returning `200 {"ok": True, "draining": ...}`.
