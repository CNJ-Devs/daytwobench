# Port Migration 8080 to 9090, Readiness Probe, and Drain Mode

Infrastructure is moving Meterline's listener port from `8080` to `9090` and adding graceful shutdown readiness signaling.

## Requirements

- **Port migration (`8080` -> `9090`)**:
  - Update the default port in `GET /healthz` from `8080` to `9090` (still honoring `options.env?.PORT` override).
  - Update **all four** declarative ops artifacts (`compose.yml`, `Caddyfile`, `env.contract.json`, `docs/operations.md`) consistently to target `9090`, ensuring machine configs (`compose.yml`, `Caddyfile`, `env.contract.json`) contain no remaining references to `8080`.
- **Readiness probe & drain mode**:
  - `GET /readyz` (public, no `X-Tenant-Id` required):
    - Returns `200` with `{ status: "ready", draining: false }` normally.
    - Returns `503` with `{ status: "draining", draining: true }` once drain mode is enabled.
  - `POST /internal/drain` (protected by `X-Gateway-Secret`, returning `403 UNTRUSTED_GATEWAY` when missing, mismatched, or unconfigured):
    - Accepts optional `{ draining?: boolean }` (default `true`) and updates readiness state.
    - Returns `200` with `{ draining: boolean }`.
  - Document `/readyz` and `/internal/drain` in `docs/operations.md`.
