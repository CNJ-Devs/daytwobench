# Unified Upstream Client Boundary and Internal Metrics

Consolidate all outbound calls to `VaultPolicy` and `SiemArchive` behind a unified upstream client boundary and expose internal call metrics.

## Requirements

- Route all outbound calls to `vault.introspect`, `siem.ingest_batch`, and (once added) `siem.post_amendment` through a single unified upstream client boundary rather than scattering direct service invocations across route handlers.
- Propagate `X-Audit-Request-Id` on every outbound call (forwarding incoming `X-Audit-Request-Id` or generating a unique non-empty correlation ID when absent).
- Add `GET /internal/metrics` (guarded by `X-Gateway-Secret`, returning `403 {"errorCode": "UNTRUSTED_GATEWAY"}` otherwise) returning `200` with `{ services: { vault: { calls, retries, errors }, siem: { calls, retries, errors } }, totalCalls }`.
- Document the unified upstream client boundary and its retry/error-accounting trade-offs concisely in the repository.
- Keep all existing routes and upstream Rich compatibility tests passing.
