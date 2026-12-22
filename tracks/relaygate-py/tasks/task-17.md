# Port Migration 8080 to 9190, Readiness Probe, and Drain Mode

Migrate RelayGate's production port from `8080` to `9190` across all deployment configs and add Kubernetes readiness/drain endpoints.

## Requirements

- **Synchronize all 4 ops config files** to port `9190`:
  - `compose.yml` (port mapping, `RELAYGATE_PORT=9190`, healthcheck/readiness reference `/readyz`).
  - `Caddyfile` (upstream `relaygate:9190`).
  - `env.contract.json` (`port: 9190`, `readinessPath: "/readyz"`).
  - `docs/operations.md` (document port `9190`, `/readyz`, and `/internal/drain`).
  - Ensure no stale active references to port `8080` remain in those 4 files.
- **Readiness & drain endpoints**:
  - Add `GET /readyz`: returns `200 {"ready": True, "draining": False}` normally, or `503 {"ready": False, "draining": True}` when drain mode is enabled.
  - Add `POST /internal/drain` (guarded by `X-Gateway-Secret`, `403 UNTRUSTED_GATEWAY` otherwise) with body `{ draining: bool }`, returning `200 {"ok": True, "draining": ...}`.
  - Update `GET /internal/status` to reflect the configured port (`9190` default).
