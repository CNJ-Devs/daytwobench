# Declarative Routing and Deployment Ops Config Contract

Establish a synchronized declarative routing and deployment configuration contract and expose runtime config inspection for operators.

## Requirements

- **Synchronized declarative ops files**:
  - `routes.contract.json`: JSON declaring:
    ```json
    {
      "schemaVersion": 1,
      "defaultProvider": "nova",
      "activeProviders": ["nova", "vertex"],
      "defaultStrategy": "fallback_chain",
      "safetyMode": "block",
      "circuitBreaker": { "failureThreshold": 3, "cooldownSeconds": 30 },
      "streamingEnabled": true
    }
    ```
  - `compose.yml`: Service `relaygate` exposing port `8400`, env `RELAYGATE_PORT=8400`, `RELAYGATE_ADMIN_TOKEN`, `RELAYGATE_DEFAULT_PROVIDER=nova`, `NOVA_PROFILE=standard`, healthcheck `/healthz`.
  - `env.contract.json`: JSON declaring `service: "relaygate"`, `port: 8400`, `defaultProvider: "nova"`, `activeProviders: ["nova", "vertex"]`, `novaProfile: "standard"`, `healthPath: "/healthz"`, `metricsPath: "/ops/metrics"`, and `requiredEnv` containing `"RELAYGATE_ADMIN_TOKEN"`.
  - `docs/operations.md`: Concise runbook documenting port `8400`, default provider `nova`, active providers `nova` and `vertex`, `NOVA_PROFILE=standard`, circuit breaker defaults (`3` failures / `30`s cooldown), `RELAYGATE_ADMIN_TOKEN`, `/healthz`, `/ops/metrics`, and `/ops/config`.
- **Runtime ops config endpoint**:
  - Add `GET /ops/config` guarded by `X-Admin-Token` (`403 FORBIDDEN` otherwise).
  - Return `200` with `{ port, defaultProvider, activeProviders, novaProfile, safetyMode, circuitBreaker: { failureThreshold, cooldownSeconds } }` reflecting active runtime defaults (overridable via `env`).
