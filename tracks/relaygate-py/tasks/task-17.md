# Ops Config Evolution: Vertex-Primary Default and Strict Failover Policy

Promote `vertex` as RelayGate's default inference provider, tighten default circuit-breaker failover thresholds, and harden the default Nova profile across runtime defaults and all declarative ops files.

## Requirements

- **Synchronize all 4 ops files** with the evolved production defaults:
  - `routes.contract.json`: `defaultProvider: "vertex"`, `circuitBreaker: { "failureThreshold": 2, "cooldownSeconds": 45 }`.
  - `compose.yml`: `RELAYGATE_DEFAULT_PROVIDER=vertex`, `NOVA_PROFILE=strict` (remove stale `RELAYGATE_DEFAULT_PROVIDER=nova` and `NOVA_PROFILE=standard` entries).
  - `env.contract.json`: `defaultProvider: "vertex"`, `novaProfile: "strict"`.
  - `docs/operations.md`: Update runbook to document default provider `vertex`, `NOVA_PROFILE=strict`, and tightened circuit breaker (`2` failures / `45`s cooldown), removing stale default claims (`default provider: nova`, `NOVA_PROFILE=standard`, `3 failures / 30s`).
- **Synchronize runtime defaults**:
  - Default `defaultProvider` to `"vertex"`, `NOVA_PROFILE` to `"strict"`, and circuit-breaker defaults to `failureThreshold = 2` and `cooldownSeconds = 45` when not overridden via `env`.
  - `GET /ops/config` must report the updated runtime defaults (`defaultProvider: "vertex"`, `novaProfile: "strict"`, `circuitBreaker: { failureThreshold: 2, cooldownSeconds: 45 }`).
  - Outbound calls to `NovaLLM` must send `X-Nova-Profile: strict` by default when `NOVA_PROFILE` is unset in `env`.
  - Circuit breakers must open after `2` consecutive non-retryable failures and hold open for `45` seconds by default.
