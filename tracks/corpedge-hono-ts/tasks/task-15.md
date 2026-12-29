# Unified Upstream Client Boundary and Metrics

Consolidate all outbound calls to `LegacyIAM` and `CoreLedger` behind a single coordinated upstream client boundary with correlation tracing and lightweight metrics.

## Requirements

- Route all outbound calls to `legacyIam.introspect(...)`, `coreLedger.postEntries(...)`, and `coreLedger.postReversal(...)` (when added) through a single client boundary.
- Attach `X-Corp-Request-Id` on every outbound vendor call (forwarding incoming `X-Corp-Request-Id` when present, otherwise generating a unique ID).
- Expose `GET /internal/upstream-metrics` (protected by `X-Gateway-Secret`; `403 UNTRUSTED_GATEWAY` when unauthorized) returning `200` with:
  ```json
  {
    "legacyIam": { "calls": 0, "retries": 0, "errors": 0 },
    "coreLedger": { "calls": 0, "chunks": 0, "errors": 0 }
  }
  ```
  - `legacyIam.calls` counts outbound introspection attempts; `legacyIam.retries` counts retry attempts triggered after transient responses.
  - `coreLedger.calls` counts logical settlement/reversal requests; `coreLedger.chunks` counts outbound `postEntries`/`postReversal` calls.
- All existing IAM, revocation, circuit-breaker, and ledger chunking behaviors must remain intact.
- Document the chosen upstream client boundary, retry/circuit-breaker coordination, and design trade-offs in the repository.
