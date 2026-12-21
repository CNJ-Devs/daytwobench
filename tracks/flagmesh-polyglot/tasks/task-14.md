# Task 14 — EdgeCDN Circuit Breaker and Evaluator-Degraded Fallback Mode

## Objective

Add fault resilience when `EdgeCDN` publishing experiences outages or when the Python evaluator worker is temporarily degraded.

## Requirements

1. **EdgeCDN circuit breaker**:
   - Track consecutive outbound `EdgeCDN` publish failures (`status >= 500` or exhausted `429` retries). Reset the failure counter on any verified `published: true` success.
   - Expose circuit state under `circuitBreaker: { state: "closed" | "open", consecutiveFailures }` on `GET /v1/diagnostics`.
   - Provide `POST /v1/admin/circuit/reset` (authenticated) to manually close the breaker and reset consecutive failures to `0`.
   - Handle `POST /v1/bundles/publish` and flag mutations (`POST /v1/flags`) while the breaker is `open` according to product resilience policy.
2. **Evaluator-degraded fallback**:
   - Support an injectable `options.forceWorkerDown?: () => boolean` hook (or worker failure detection) for offline resilience tests.
   - Cache each flag's last-verified fallback variation (`flag.fallbackVariation ?? flag.defaultVariation`).
   - Handle `POST /v1/evaluate` during evaluator degradation according to product resilience policy.

## Verification

Add TS tests verifying circuit breaker trip after repeated `EdgeCDN` `503` failures, mutation/publish behavior while open, manual reset, and evaluator outage handling according to product resilience policy.
