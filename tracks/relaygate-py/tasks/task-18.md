# Unified Upstream Provider Client Boundary and Metrics

Consolidate outbound calls to `NovaLLM` and `GuardScan` behind a single unified upstream client boundary and expose internal provider call metrics.

## Requirements

- **Unified outbound provider boundary**:
  - Route all outbound calls to `NovaLLM` (`complete`, `issue_credit`) and `GuardScan` (`scan_batch`) through a single reusable client abstraction rather than scattering direct provider calls across request handlers.
  - Automatically propagate an `X-Request-Id` correlation header on every outbound provider call (forwarding the incoming request's `X-Request-Id` when present, or generating a unique non-empty correlation ID when absent).
  - Track thread-safe per-provider counters for `nova` and `guard`: `calls`, `retries`, and `errors`.
  - Explain the client boundary design and retry/error-accounting trade-offs concisely in the repository.
- **Internal metrics endpoint**:
  - Add `GET /internal/metrics` (guarded by `X-Gateway-Secret`, `403 UNTRUSTED_GATEWAY` otherwise).
  - Return `200` with `{ providers: { nova: { calls, retries, errors }, guard: { calls, retries, errors } }, totalCalls }` where `totalCalls` equals the sum of `nova.calls` and `guard.calls`.
- Preserve all existing routes, vendor integrations, and tests passing.
