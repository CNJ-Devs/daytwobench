# Production Launch Ops Config and Gateway Trust Boundary

Add deployment configuration artifacts and enforce the edge gateway trust boundary across tenant-scoped and internal routes.

## Requirements

- **Declarative ops files** (must stay synchronized):
  - `compose.yml`: Service `relaygate` exposing port `8080`, env `RELAYGATE_PORT=8080`, `RELAYGATE_REGION=us-east`, `NOVA_REGION=us-east`, `GATEWAY_SECRET`, healthcheck `/healthz`.
  - `Caddyfile`: Reverse proxy routing to `relaygate:8080` with `X-Forwarded-Tenant` and `/healthz` reference.
  - `env.contract.json`: JSON declaring `port: 8080`, `region: "us-east"`, `novaRegion: "us-east"`, `healthPath: "/healthz"`, and `requiredEnv` containing `"GATEWAY_SECRET"`.
  - `docs/operations.md`: Concise runbook documenting port `8080`, region `us-east`, `NOVA_REGION=us-east`, `/healthz`, and `GATEWAY_SECRET`.
- **Gateway trust boundary**:
  - Read `GATEWAY_SECRET` from `env` passed to `create_app(env=...)` (defaulting to `os.environ`).
  - Whenever `X-Forwarded-Tenant` is present on a request, trust it **only** if `GATEWAY_SECRET` is configured (non-empty) and matches `X-Gateway-Secret` verbatim; otherwise return `403 {"errorCode": "UNTRUSTED_GATEWAY"}`.
  - Add `GET /internal/status` requiring matching `X-Gateway-Secret` (`403 UNTRUSTED_GATEWAY` otherwise), returning `200 {"ok": True, "region": ..., "port": ...}`.
