# Vault Outage Circuit Breaker and Degraded Mode

Add circuit-breaker resilience around `VaultPolicy` token introspection so read traffic remains observable during upstream outages without weakening security for writes or revoked tokens.

## Requirements

- Track consecutive non-retryable `5xx` responses from `vault.introspect(...)`.
- Open the circuit breaker after the configured failure threshold and apply differentiated degraded-mode behavior for mutating requests versus read-only `GET` requests.
- Cache recently verified active bearer tokens in memory (timestamped via `now` passed to `create_audit_app`) to support degraded-mode read handling per standing policy.
- Never allow webhook-revoked subjects to succeed during degraded mode (`401 TOKEN_REVOKED`).
- Probe `VaultPolicy` on uncached/expired `GET` tokens and reset the breaker to closed as soon as `VaultPolicy` returns a healthy response.
