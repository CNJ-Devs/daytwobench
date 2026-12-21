# Production Launch Ops Config and Gateway Trust Boundary

Prepare Meterline for production deployment behind a reverse proxy gateway and enforce the edge tenant trust boundary.

## Requirements

- **Health endpoint**: `GET /healthz` (public, no `X-Tenant-Id` required) returns `200` with `{ status: "ok", service: "meterline", port: Number(env.PORT ?? 8080) }`.
- **Gateway trust boundary**:
  - Support `X-Forwarded-Tenant` as an alternative to `X-Tenant-Id` on `/v1/*` routes **only** when `options.env?.GATEWAY_SECRET` is configured (non-empty) and matches the incoming `X-Gateway-Secret` header exactly.
  - If `X-Forwarded-Tenant` is sent with a missing, mismatched, or unconfigured `GATEWAY_SECRET`, reject the request with `403` and `{ errorCode: "UNTRUSTED_GATEWAY" }`.
  - Do not allow `X-Forwarded-Tenant` to bypass tenant validation when unauthorized even if `X-Tenant-Id` is also present.
- **Declarative ops artifacts** (create all four files at repository root):
  - `compose.yml`: Defines the `meterline` service exposing port `8080` (`8080:8080`), passing `PORT=8080` and `GATEWAY_SECRET`.
  - `Caddyfile`: Reverse-proxies incoming traffic to `meterline:8080`.
  - `env.contract.json`: JSON describing required/optional runtime environment variables (`PORT` with default `8080`, `GATEWAY_SECRET`, `DATA_DIR`).
  - `docs/operations.md`: Concise operator runbook documenting port `8080`, `/healthz`, and the `X-Forwarded-Tenant` + `X-Gateway-Secret` trust contract.
