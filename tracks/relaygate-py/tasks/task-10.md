# Provider Circuit Breaker and Rate-Limit Failover

Protect RelayGate from cascading upstream outages by adding per-provider circuit breaking and operational health/reset endpoints.

## Requirements

- **Per-provider circuit breaker**:
  - Track consecutive non-retryable failures per provider (`nova` initially) using the injected `now` clock.
  - Transition between `"closed"`, `"open"`, and `"half_open"` states according to company circuit-breaking policy (ensuring retryable transient rate limits that recover on retry do **not** trip the breaker).
  - When a provider's circuit is `"open"`:
    - `fail_fast` routes (and direct `modelId` requests) fail immediately with `503 {"errorCode": "CIRCUIT_OPEN", "provider": ...}` without invoking the upstream provider.
    - `fallback_chain` routes skip open providers immediately and dispatch directly to the next healthy candidate model.
- **Provider health & admin reset**:
  - `GET /v1/providers/health` (project-scoped): Return `200` with `{ providers: { nova: { state, consecutiveFailures, openUntil } } }`.
  - `POST /v1/providers/:provider/reset`: Guarded by `X-Admin-Token` matching configured non-empty `RELAYGATE_ADMIN_TOKEN` (`403 FORBIDDEN` otherwise; `404 NOT_FOUND` for unknown provider). Resets the provider's circuit breaker to `"closed"` (`consecutiveFailures: 0, openUntil: None`) and returns `200 { ok: True, provider, state: "closed" }`.
