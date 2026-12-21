# Task 13 — Port Migration 8080 to 9320, Readiness Probe, and Drain Mode

## Objective

Migrate the StepBridge control-plane production HTTP port from `8080` to `9320`, add a readiness probe checking the Python worker, and support graceful drain mode.

## Requirements

1. **Port migration (`8080 -> 9320`)**:
   - Update the default control-plane HTTP port (exposed via `app.getConfig().port` and env override `STEPBRIDGE_PORT`) from `8080` to `9320`.
   - Update `ops/Caddyfile` to listen on `:9320` and proxy to `stepbridge:9320`.
   - Update `docs/operations.md` and `docs/architecture.md` to reference port `9320` (no active reference to legacy `8080`).
2. **Readiness probe (`GET /readyz`)**:
   - Unauthenticated endpoint.
   - Calls Python worker `stdio` JSON-RPC `ping` and checks `!config.draining`.
   - Returns HTTP `200` `{ ready: true, port: config.port, region: config.region, rpcVersion }` when healthy and not draining.
   - Returns HTTP `503` `{ ready: false, reason: "draining" }` when draining (or `reason: "worker_unavailable"` on worker ping failure).
3. **Drain mode**:
   - Add `POST /v1/admin/drain` (authenticated) accepting `{ draining: boolean }` to toggle drain state at runtime and return HTTP `200` `{ draining }`.
   - Keep `GET /healthz` returning `200` during drain mode.

## Verification

Add TS tests covering default port `9320`, `ops/Caddyfile` routing to `stepbridge:9320`, unauthenticated `/v1/admin/drain` rejection (`401`), `GET /readyz` returning `200` then `503` during drain mode and recovering to `200` when drain is disabled, `worker_unavailable` (`503`), and `GET /healthz` staying `200`.
