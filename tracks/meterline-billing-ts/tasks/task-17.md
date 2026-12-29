# Unified External Client Boundary and Vendor Metrics

Consolidate Meterline's outbound calls to `PayVault` and `TaxBridge` behind a unified external client boundary with correlation tracing and lightweight call metrics.

## Requirements

- Route all outbound calls to `payVault` (`charge`, `refund`) and `taxBridge` (`submitFiling`) through a unified external client boundary.
- Attach a unique `X-Request-Id` correlation header on every outbound vendor call (forwarding incoming `X-Request-Id` when present, otherwise generating one).
- Expose `GET /internal/vendor-metrics` (protected by `X-Gateway-Secret`; `403 UNTRUSTED_GATEWAY` when unauthorized) returning `200` with:
  ```json
  {
    "payvault": { "calls": 0, "retries": 0, "errors": 0 },
    "taxbridge": { "calls": 0, "chunks": 0, "errors": 0 }
  }
  ```
  - `payvault.calls` counts total outbound `charge`/`refund` attempts to `PayVault`; `payvault.retries` counts retry attempts triggered after transient errors.
  - `taxbridge.calls` counts logical filing requests processed; `taxbridge.chunks` counts total outbound `submitFiling` calls sent to `TaxBridge`.
  - `errors` counts non-recoverable vendor errors encountered.
- All existing payment, webhook, and tax filing behaviors must remain completely unchanged.
- Explain the chosen client boundary design and trade-offs (such as retry/chunking isolation, correlation ID handling, and vendor metrics accounting) in the repository.
