# Unified Provider Adapter Boundary and Telemetry Metrics

Consolidate all outbound calls to upstream LLM providers and `GuardScan` behind a single extensible provider adapter boundary and expose operational call telemetry.

## Requirements

- **Unified provider adapter boundary**:
  - Route every outbound call to `NovaLLM` and `GuardScan` through a single reusable provider client/adapter abstraction rather than scattering raw provider calls across request handlers, keeping the interface ready for additional inference providers.
  - Ensure correlation IDs (`X-Request-Id`) are propagated consistently on every outbound call (forwarding incoming `X-Request-Id` or generating a unique non-empty ID when absent).
  - Track thread-safe per-provider counters:
    - Inference providers (starting with `nova`): `{ calls, retries, errors, circuitRejections }`
    - Safety provider (`guard`): `{ calls, retries, errors }`
  - Explain the provider adapter abstraction and retry/error-accounting trade-offs concisely in the repository.
- **Operational metrics endpoint**:
  - Add `GET /ops/metrics` guarded by `X-Admin-Token` matching configured non-empty `RELAYGATE_ADMIN_TOKEN` (`403 FORBIDDEN` otherwise).
  - Return `200` with `{ providers: { nova: { calls, retries, errors, circuitRejections }, guard: { calls, retries, errors } }, totalCalls }` where `totalCalls` equals the sum of `calls` across all providers.
- Preserve all existing routes, guardrails, streaming, circuit breaking, shadow mirroring, and tests passing.
