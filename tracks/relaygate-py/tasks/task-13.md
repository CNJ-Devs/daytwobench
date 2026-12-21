# Onboard VertexRelay Provider Adapter and Cross-Provider Failover

Onboard `VertexRelay` (`mock_services/vertex_relay.py`, `providers["vertex"]`, defaulting to `create_vertex_mock()`) as a second upstream inference provider supporting completions, streaming, cross-provider failover, and cross-provider shadow mirroring. Do not modify `mock_services/vertex_relay.py`.

## Requirements

- **Model catalog & protocol translation**:
  - Update `POST /v1/models` to accept `provider: "vertex"` in addition to `"nova"`.
  - Translate RelayGate completion and streaming requests cleanly to `VertexRelay`'s wire format (`X-Vertex-Api: v2`, speaker/turn normalization, structured JSON/tool-call specs, and forwarding optional `promptTokens`, `cachedPromptTokens`, and `completionTokens` when present) and normalize responses back to RelayGate's standard response format (`providerUsed: "vertex"`, token usage, cost accounting, prompt-cache discounts, and SSE chunks).
  - Handle transient retryable overload rejections via bounded retry while counting non-retryable outages toward `vertex`'s independent circuit breaker.
- **Cross-provider routing, failover & shadow mirroring**:
  - `fallback_chain` routes must fail over seamlessly between `nova` and `vertex` models (including skipping a provider whose circuit breaker is open, or failing over when a provider emits schema-invalid output).
  - Shadow mirroring must support mirroring a `nova` primary to a `vertex` shadow (and vice versa).
- **Health & telemetry**:
  - Include `vertex` in `GET /v1/providers/health`, `POST /v1/providers/vertex/reset`, and `GET /ops/metrics` (`providers.vertex: { calls, retries, errors, circuitRejections }`, included in `totalCalls`).
- Keep all existing `nova` routes and tests passing.
