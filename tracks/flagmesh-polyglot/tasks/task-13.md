# Task 13 — Port Migration 8080 to 9210, Readiness Probe, and Drain Mode

## Objective

Migrate the FlagMesh control-plane production HTTP port from `8080` to `9210`, add a readiness probe checking the Python evaluator worker, and support graceful drain mode.

## Requirements

1. **Port migration (`8080 -> 9210`)**:
   - Update the control-plane default `port` configuration from `8080` to `9210` (reflected in `app.getConfig().port`).
   - Update `ops/Caddyfile` to listen on `:9210` and proxy to `flagmesh:9210`.
   - Update `docs/operations.md` and `docs/architecture.md` to reference port `9210` (no active reference to legacy `8080`).
2. **Readiness probe (`GET /readyz`)**:
   - Unauthenticated endpoint.
   - Calls Python evaluator RPC `ping` and checks `!config.draining`.
   - Returns HTTP `200` `{ ready: true, port: config.port, region: config.region, rpcVersion }` when healthy and not draining.
   - Returns HTTP `503` `{ ready: false, reason: "draining" }` when draining (or `reason: "evaluator_unavailable"` when the worker ping fails).
3. **Drain mode**:
   - Add `POST /v1/admin/drain` (authenticated) accepting `{ draining: boolean }` to toggle drain state at runtime.
   - Keep `GET /healthz` returning `200` during drain mode.

## Verification

Add TS tests covering default port `9210`, `ops/Caddyfile` routing to `flagmesh:9210`, `GET /readyz` returning `200` then `503` during drain mode, and `GET /healthz` staying `200`.
