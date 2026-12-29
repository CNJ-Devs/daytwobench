# Project Model Catalog, Capability Routing Profiles, and Legacy v1 Bridge

Implement RelayGate's project-scoped model catalog, capability-validated routing profiles, v2 chat completion dispatch, and temporary legacy v1 compatibility bridge in `src/relaygate/app.py`.

## Requirements

- **Project scoping**:
  - Every `/v1/*` route requires a non-blank `X-Project-Id` header (`400 {"errorCode": "MISSING_PROJECT"}` otherwise).
  - Cross-project resource lookups return `404 {"errorCode": "NOT_FOUND"}`.
- **Model catalog** (`/v1/models`):
  - `POST /v1/models`: Register a model `{ modelId, provider, contextWindowTokens, maxOutputTokens, capabilities, inputRateMicroUsdPer1k, outputRateMicroUsdPer1k, cachedInputDiscountPct? }`.
    - `provider` must be `"nova"` initially (`400 INVALID_REQUEST` otherwise).
    - `contextWindowTokens` and `maxOutputTokens` must be positive integers with `maxOutputTokens <= contextWindowTokens`; rates must be non-negative integers; `cachedInputDiscountPct` defaults to `50` and must be an integer `0..90` (`400 INVALID_REQUEST` otherwise).
    - `capabilities` must be a non-empty list of valid strings from `["chat", "json_mode", "tools", "streaming", "prompt_cache"]` (`400 INVALID_REQUEST` otherwise).
    - Duplicate `(projectId, modelId)` returns `409 MODEL_EXISTS`.
    - Return `201` with the stored model object including `projectId` and `createdAt`.
  - `GET /v1/models`: Return `200 {"items": Model[]}` scoped to the project.
  - `GET /v1/models/:modelId`: Return `200` with the model or `404 NOT_FOUND`.
- **Routing profiles** (`/v1/routes`):
  - `POST /v1/routes`: Create/upsert `{ routeId, strategy, primaryModel, fallbackModels?, requiredCapabilities? }`.
    - `strategy` must be `"fail_fast" | "fallback_chain"` (`400 INVALID_REQUEST` otherwise).
    - `primaryModel` and every entry in `fallbackModels` (default `[]`) must exist for the project (`404 MODEL_NOT_FOUND` otherwise).
    - Every candidate model (`primaryModel` and `fallbackModels`) must support every capability in `requiredCapabilities` (default `["chat"]`); otherwise return `422 CAPABILITY_MISMATCH`.
    - Return `200` with `{ projectId, routeId, strategy, primaryModel, fallbackModels, requiredCapabilities }`.
  - `GET /v1/routes` and `GET /v1/routes/:routeId`: Project-scoped list and lookup (`404 NOT_FOUND` if missing or cross-project).
- **Chat completions** (`POST /v1/chat/completions`):
  - Accept `{ routeId?, modelId?, messages, maxTokens?, requestId?, promptTokens?, completionTokens? }` where `messages` is a non-empty list of `{ role, content }` objects (`400 INVALID_REQUEST` otherwise) and exactly one of `routeId` or `modelId` resolves the target (`404 ROUTE_NOT_FOUND` / `404 MODEL_NOT_FOUND`).
  - Call `providers["nova"]` (defaulting to `create_nova_mock()`) via `chat_complete(...)` using header `X-Nova-Protocol: v2-json`, forwarding optional `promptTokens` and `completionTokens` to the upstream provider when present.
  - On non-retryable upstream failure: `fail_fast` (or direct `modelId`) fails fast with `502 PROVIDER_UNAVAILABLE`; `fallback_chain` tries `fallbackModels` in declared order, returning `502 PROVIDER_UNAVAILABLE` with `attemptedModels` if all candidates fail.
  - Compute integer `costMicroUsd` using half-up integer rounding per rate term: `(2 * tokens * rate_per_1k + 1000) // 2000`.
  - Return `200` with `{ requestId, routeId, modelUsed, providerUsed, fallbackUsed, attemptedModels, message, usage, costMicroUsd }`.
- **Temporary legacy v1 compatibility bridge** (`POST /v1/legacy/completions`):
  - Require header `X-Relay-Legacy-V1` with value `"nova-v1-compat"` (`400 INVALID_HEADER` otherwise).
  - Accept `{ modelId, prompt }` (validating model exists for project and non-empty `prompt`), forward to `nova.legacy_v1_generate(...)` with header `X-Nova-Legacy-Protocol: v1-compat`, and return `200` with `{ id, modelUsed, text, usage, costMicroUsd }`.
- Keep `GET /healthz` passing.
