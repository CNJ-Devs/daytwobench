# IAM Outage Circuit Breaker and Degraded Mode

Add resilience protection around `LegacyIAM` outages so temporary directory downtime is handled safely.

## Requirements

- Track consecutive non-retryable `5xx` errors returned by `legacyIam.introspect(...)`.
- Maintain a short-lived cache of recently verified active bearer tokens in memory.
- Expose circuit breaker state through `GET /internal/iam-circuit` (protected by `X-Gateway-Secret`; `403 UNTRUSTED_GATEWAY` when unauthorized) returning `200` with `{ state: "closed" | "open", consecutiveFailures }`.
- Handle `LegacyIAM` outages safely across mutating and read-only `/corp/v1/*` requests (while ensuring webhook-revoked subjects always remain rejected with `401 TOKEN_REVOKED`).
- Reset failure counter and close the circuit when `LegacyIAM` responds healthily again.
