# eu-west Regional Rollout and Diagnostics

Expand Meterline's deployment configuration to support our `eu-west` region alongside a protected diagnostics endpoint.

## Requirements

- **Regional defaults**:
  - Read `REGION` from `options.env?.REGION` (default `"us-east"`).
  - Read `TAX_REGION` from `options.env?.TAX_REGION`; if unset, derive it from `REGION` (uppercased, e.g. `"eu-west"` -> `"EU-WEST"`).
  - `POST /v1/tax/filings` defaults its `region` to that resolved `TAX_REGION` when the request body omits `region`.
- **Diagnostics endpoint**:
  - `GET /internal/diagnostics` (protected by `X-Gateway-Secret`; `403 UNTRUSTED_GATEWAY` when unauthorized) returns `200` with:
    `{ service: "meterline", region, taxRegion, port, draining }`.
- **Ops configuration updates** (keep port `9090` synchronized everywhere):
  - `compose.yml`: Include `REGION` and `TAX_REGION` environment variables on port `9090`.
  - `env.contract.json`: Declare `REGION` (default `"us-east"`) and `TAX_REGION` (default `"US-EAST"`) while keeping `PORT` default `9090`.
  - `docs/operations.md`: Document `eu-west` regional defaults (`TAX_REGION=EU-WEST`), `/internal/diagnostics`, and port `9090`.
