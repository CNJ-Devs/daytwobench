# Multi-Tenant Plans and Subscriptions MVP

Build the initial Meterline service entrypoint (`src/app.ts`) exporting `createApp(options)` with multi-tenant plan and subscription management.

## Requirements

- All `/v1/*` routes in this task require the `X-Tenant-Id` request header (case-insensitive). Missing or blank tenant headers return `400` with `{ errorCode: "MISSING_TENANT" }`.
- Data is strictly isolated per tenant. Looking up or updating another tenant's plan or subscription returns `404` with `{ errorCode: "NOT_FOUND" }`.
- **Plans**
  - `POST /v1/plans`: Create a billing plan for the tenant. Request body: `{ code, name, monthlyPriceCents, currency?, tier?, unitPriceCents? }`.
    - `currency` defaults to `"USD"` (uppercase).
    - `tier` defaults to `"starter"` (`"starter" | "enterprise"`).
    - `unitPriceCents` defaults to `0` (non-negative integer).
    - `monthlyPriceCents` must be a non-negative integer (`400 INVALID_REQUEST` otherwise).
    - Duplicate `code` within the same tenant returns `409 PLAN_EXISTS`.
    - Returns `201` with the created plan record including `id`, `tenantId`, `code`, `name`, `monthlyPriceCents`, `currency`, `tier`, and `unitPriceCents`.
  - `GET /v1/plans`: Returns `200` with `{ items: Plan[] }` scoped to the tenant.
- **Subscriptions**
  - `POST /v1/subscriptions`: Request body `{ customerId, planCode, startedAt?, status? }`.
    - Unknown `planCode` for the tenant returns `404 NOT_FOUND`.
    - `status` defaults to `"active"` (`"active" | "canceled"`).
    - `startedAt` defaults to current timestamp from `options.now?.()`.
    - Returns `201` with `{ id, tenantId, customerId, planCode, planId, status, startedAt, canceledAt }`.
  - `GET /v1/subscriptions/:id`: Returns `200` with the subscription, or `404 NOT_FOUND`.
  - `PATCH /v1/subscriptions/:id`: Supports updating `{ status }` (`"active"` or `"canceled"`). Setting `"canceled"` records `canceledAt`. Returns `200` with the updated subscription.

Keep the service strictly in-process with zero external runtime dependencies.
