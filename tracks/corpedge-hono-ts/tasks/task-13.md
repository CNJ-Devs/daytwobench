# Port Migration 8080 to 9095, Readiness Probe, and Drain Mode

Migrate CorpEdge's default listener port from `8080` to `9095` and add readiness draining controls.

## Requirements

- **Port migration (`8080` -> `9095`)**:
  - Update the default listener port so `GET /healthz` reports `9095` when `env.PORT` is unset (still honoring `env.PORT`).
  - Update all four ops artifacts (`compose.yml`, `Caddyfile`, `env.contract.json`, `docs/operations.md`) to target `9095`, ensuring machine configs (`compose.yml`, `Caddyfile`, `env.contract.json`) contain no remaining references to `8080`.
- **Readiness probe & drain mode**:
  - `GET /readyz` (public, no auth required): returns `200 { status: "ready", draining: false }` normally, or `503 { status: "draining", draining: true }` when draining.
  - `POST /internal/drain` (requires `X-Gateway-Secret`; `403 UNTRUSTED_GATEWAY` when unauthorized): accepts optional `{ draining?: boolean }` (default `true`) and returns `200 { draining }`.
  - Document `/readyz` and `/internal/drain` in `docs/operations.md`.
