# Task 14 — `RegistryHub` Circuit Breaker and Local TS Fallback Mode

## Objective

Add fault resilience when `RegistryHub` syncing experiences outages or when the Python worker is temporarily unavailable.

## Requirements

1. **`RegistryHub` circuit breaker**:
   - Track consecutive outbound `RegistryHub` sync failures (`status >= 500` or exhausted `429` retries). Reset the failure counter on any verified `synced: true` success.
   - Add authenticated `GET /v1/diagnostics` exposing circuit state under `circuitBreaker: { state: "closed" | "open", consecutiveFailures }`.
   - Provide `POST /v1/admin/circuit/reset` (authenticated) to manually close the breaker and reset `consecutiveFailures` to `0`.
   - Handle `POST /v1/packs/sync` and expression mutations (`POST /v1/expressions`) while the breaker is `open` according to product resilience policy.
2. **Local TS fallback during worker outage**:
   - Support an injectable `options.forceWorkerDown?: () => boolean` hook for offline resilience testing.
   - Track expressions verified for fallback compatibility (`fallbackArgs` supplied or previously matched cleanly).
   - Handle `POST /v1/expressions/match` during worker outage according to product resilience policy.

## Verification

Add TS tests verifying circuit breaker trip and manual reset, mutating/sync route protection while open, and worker outage handling according to product resilience policy.
