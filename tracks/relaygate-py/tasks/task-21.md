# `eu-west` Regional Rollout and Diagnostics

Shift RelayGate's default deployment region to `eu-west` across code and all deployment configs, and add an internal diagnostics endpoint.

## Requirements

- **Synchronize all 4 ops files** to `eu-west`:
  - `compose.yml`: `RELAYGATE_REGION=eu-west`, `NOVA_REGION=eu-west`.
  - `Caddyfile`: update any region tag/comment to `eu-west`.
  - `env.contract.json`: `region: "eu-west"`, `novaRegion: "eu-west"`.
  - `docs/operations.md`: document `eu-west` and `NOVA_REGION=eu-west` (removing stale `us-east` default claims).
- **Default region & diagnostics**:
  - Default `RELAYGATE_REGION` and `NOVA_REGION` to `"eu-west"` when unset in `env`.
  - Add `GET /internal/diagnostics` (guarded by `X-Gateway-Secret`, `403 UNTRUSTED_GATEWAY` otherwise) returning `200` with `{ region, novaRegion, port, draining, activeConsumers }` where `activeConsumers` is `["Consumer-Atlas", "Consumer-Helios"]`.
