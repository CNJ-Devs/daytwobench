# Multi-Tenant Model Catalog and Routing Policies MVP

Implement RelayGate's tenant-scoped model catalog and routing policy management in `src/relaygate/app.py`.

## Requirements

- **Tenant identification**:
  - Every `/v1/*` route requires a non-blank `X-Tenant-Id` header (`400` with `{"errorCode": "MISSING_TENANT"}` otherwise).
  - Cross-tenant resource lookups return `404` with `{"errorCode": "NOT_FOUND"}`.
- **Model catalog** (`/v1/models`):
  - `POST /v1/models`: Register a model `{ modelId, inputRateMicroUsdPer1k, outputRateMicroUsdPer1k }`.
    - Both rates must be non-negative integers (`400 INVALID_REQUEST` otherwise).
    - Duplicate `modelId` within the same tenant returns `409 MODEL_EXISTS`.
    - Return `201` with `{ modelId, tenantId, inputRateMicroUsdPer1k, outputRateMicroUsdPer1k, createdAt }`.
  - `GET /v1/models`: Return `200` with `{"items": Model[]}` scoped to the tenant.
  - `GET /v1/models/:modelId`: Return `200` with the model or `404 NOT_FOUND`.
- **Routing policies** (`/v1/policies`):
  - `POST /v1/policies`: Create/upsert a policy `{ tier, primaryModel, fallbackModels? }` where `tier` is `"standard" | "enterprise"`, `primaryModel` exists for the tenant (`404 MODEL_NOT_FOUND` otherwise), and `fallbackModels` defaults to `[]` (every entry must exist for the tenant).
  - Return `200` with `{ tenantId, tier, primaryModel, fallbackModels }`.
  - `GET /v1/policies`: Return `200` with the tenant's policy (or `404 NOT_FOUND` if unconfigured).
- Keep `GET /healthz` passing.
