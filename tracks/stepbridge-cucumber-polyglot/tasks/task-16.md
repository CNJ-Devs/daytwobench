# Task 16 — `eu-west` Regional Rollout, Config, and Diagnostics

## Objective

Configure regional rollout defaults and diagnostics reporting for `eu-west`.

## Requirements

1. **Regional configuration defaults & validation**:
   - Set default `region` to `"eu-west"` and default `registryEnv` to `"eu-west"` (exposed via `app.getConfig()`).
   - Validate `region` against `["us-east", "eu-west", "ap-south"]` (throw a descriptive `Error` when `createApp` receives an unknown region).
2. Update `ops/Caddyfile` to include header `X-StepBridge-Region eu-west` (keeping `:9320` and `stepbridge:9320`).
3. Update `docs/operations.md` default region to `eu-west`.
4. Ensure `GET /healthz`, `GET /readyz`, and `GET /v1/diagnostics` all report active `region` and `registryEnv`.

## Verification

Add TS tests covering default `eu-west` config, acceptance of `us-east` and `ap-south`, invalid region rejection, `ops/Caddyfile` containing `X-StepBridge-Region eu-west`, `docs/operations.md` updated to `eu-west`, and `/healthz`, `/readyz`, and `/v1/diagnostics` reporting active `region` and `registryEnv`.
