# Tenant Policies, Quotas, and Period Close

Implement a per-tenant policy and billing-period quota system with period close enforcement.

## Requirements

- **Tenant policies** (`/corp/v1/tenants/policies`, authenticated & tenant-scoped):
  - `POST /corp/v1/tenants/policies`: Upsert policy `{ tier, quotaLimit }` where `tier` is `"standard" | "enterprise"` and `quotaLimit` is a positive integer (`400 INVALID_REQUEST` otherwise). Return `200` with `{ tenantId, tier, quotaLimit }`.
  - `GET /corp/v1/tenants/policies`: Return `200` with `{ tenantId, tier, quotaLimit }` (defaulting to `{ tier: "standard", quotaLimit: 120 }` when unconfigured).
- **Period close**: `POST /corp/v1/periods/:period/close`
  - Validate `YYYY-MM` (`400 INVALID_PERIOD` otherwise); idempotent per `(tenantId, period)`.
  - Return `200` with `{ period, status: "closed", closedAt }`.
- **Quotas**:
  - `GET /corp/v1/quotas?period=YYYY-MM`: Return `200` with `{ tenantId, period, tier, used, limit, remaining }`.
  - `POST /corp/v1/quotas/consume`: Body `{ period, units? }` (`period` must be `YYYY-MM` and `units` defaults to `1`, positive integer; `400 INVALID_REQUEST` otherwise).
    - Reject closed periods with `409 PERIOD_CLOSED`.
    - Reject consumption that would exceed `limit` with `409 QUOTA_EXCEEDED` without partially incrementing `used`.
    - Return `200` with `{ tenantId, period, used, limit, remaining }`.
- Clean up any resolved quota-policy `TODO` comments once implemented.
