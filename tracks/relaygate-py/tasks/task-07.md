# Request Execution Log API and Correlation ID Propagation

Record structured per-project execution traces for gateway requests and propagate correlation IDs consistently across all responses and outbound provider calls.

## Requirements

- **Correlation IDs (`X-Request-Id`)**:
  - Forward an incoming `X-Request-Id` header on every outbound call to `NovaLLM` and `GuardScan`, or generate a unique non-empty correlation ID when the caller omits `X-Request-Id`.
  - Echo the active correlation ID in the `X-Request-Id` response header on every API response.
- **Request execution log**:
  - Record every `POST /v1/chat/completions`, `POST /v1/chat/stream`, and blocked inline safety rejection in a project-scoped request log capturing `{ requestId, projectId, correlationId, routeId, modelUsed, providerUsed, status, attemptedModels, fallbackUsed, overflowFallbackUsed, schemaValidated, safety, usage, costMicroUsd, cacheSavingsMicroUsd, createdAt }`, where `status` is one of `"completed" | "cancelled" | "blocked" | "failed"`.
  - `GET /v1/requests` (project-scoped, optional query filters `routeId`, `modelId`, `status`): Return `200 {"items": RequestLog[]}` containing only the requesting project's records.
  - `GET /v1/requests/:requestId` (project-scoped): Return `200` with the matching request log or `404 NOT_FOUND` for unknown or cross-project IDs.
