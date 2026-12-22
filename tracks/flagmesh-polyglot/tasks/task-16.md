# Task 16 — `eu-west` Regional Rollout, Config, and Diagnostics

## Objective

Configure regional rollout defaults and diagnostics reporting for the `eu-west` production region.

## Requirements

1. Update default regional configuration and validation (reflected in `app.getConfig()`):
   - Set default `region` to `"eu-west"` and default `edgeEnv` to `"eu-west"`.
   - Validate `region` against allowed regions `["us-east", "eu-west", "ap-south"]` (throw descriptive Error for unknown region).
2. Update `ops/Caddyfile` to include header `X-FlagMesh-Region eu-west` (keeping `:9210` and `flagmesh:9210`).
3. Update `docs/operations.md` default region to `eu-west`.
4. Ensure `GET /healthz`, `GET /readyz`, and `GET /v1/diagnostics` all report the active `region` and `edgeEnv`.

## Verification

Add TS tests covering default `eu-west` config, invalid region rejection, `ops/Caddyfile` containing `eu-west`, and diagnostics output matching configured region and `edgeEnv`.
